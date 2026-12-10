"""Reply sync safety: per-mailbox claims, failure backoff, and the limits of one sync call (IMAP, Hostinger)."""

import imaplib
from datetime import timedelta

from sqlalchemy import select

from app.models import EmailAccount
from app.models.base import utcnow
from app.services import inbound
from tests.conftest import login, make_user
from tests.test_smtp import connect, server  # noqa: F401 - fixture

FIRST_SYNC = {"processed": 0}


def imap_logins(srv):
    return sum(1 for kind, *_ in srv.logins if kind == "imap")


def acct(db, mid):
    db.expire_all()
    return db.scalar(select(EmailAccount).where(EmailAccount.id == mid))


def test_backoff_doubles_from_15_minutes_up_to_4_hours():
    assert [inbound.backoff_for(n) for n in (1, 2, 3)] == [timedelta(minutes=15), timedelta(minutes=30), timedelta(hours=1)]
    assert inbound.backoff_for(10) == timedelta(hours=4)


def test_rejected_login_parks_the_mailbox_and_never_retries(client, server, db):  # noqa: F811
    mid = connect(client).json()["id"]
    server.password = "changed-on-hostinger"
    logins = imap_logins(server)
    assert "error" in inbound.sync_mailbox(mid)
    assert acct(db, mid).status == "auth_error"
    for _ in range(3):  # the engine and an open inbox keep asking: no more sign-in attempts
        assert inbound.sync_many(min_interval=None) == {"synced": 0, "processed": 0, "errors": 0, "remaining": 0}
        assert inbound.sync_mailbox(mid) == {"processed": 0, "skipped": True}
    assert imap_logins(server) == logins


def test_connection_failure_backs_off_then_recovers(client, server, db, monkeypatch):  # noqa: F811
    mid = connect(client).json()["id"]
    real = imaplib.IMAP4_SSL

    def down(*a, **kw):
        raise ConnectionRefusedError("imap down")

    monkeypatch.setattr(imaplib, "IMAP4_SSL", down)
    assert "ConnectionRefusedError" in inbound.sync_mailbox(mid)["error"]
    a = acct(db, mid)
    assert a.sync_failures == 1 and a.status == "connected" and a.sync_started_at is None
    assert timedelta(minutes=14) < a.sync_retry_at - utcnow() <= timedelta(minutes=15)
    assert inbound.sync_many(min_interval=None)["synced"] == 0  # backing off: not even an attempt
    assert inbound.sync_mailbox(mid) == {"processed": 0, "skipped": True}

    db.execute(EmailAccount.__table__.update().values(sync_retry_at=utcnow() - timedelta(seconds=1)))
    db.commit()
    assert "error" in inbound.sync_mailbox(mid)
    assert timedelta(minutes=29) < acct(db, mid).sync_retry_at - utcnow() <= timedelta(minutes=30)  # doubled

    monkeypatch.setattr(imaplib, "IMAP4_SSL", real)
    db.execute(EmailAccount.__table__.update().values(sync_retry_at=utcnow() - timedelta(seconds=1)))
    db.commit()
    assert inbound.sync_mailbox(mid) == FIRST_SYNC
    a = acct(db, mid)
    assert a.sync_failures == 0 and a.sync_retry_at is None and a.last_error is None


def test_resume_or_reconnect_clears_the_backoff(client, server, db):  # noqa: F811
    mid = connect(client).json()["id"]
    db.execute(EmailAccount.__table__.update().values(sync_failures=3, sync_retry_at=utcnow() + timedelta(hours=1)))
    db.commit()
    client.post(f"/api/email-accounts/{mid}/pause")
    assert client.post(f"/api/email-accounts/{mid}/resume").status_code == 200
    a = acct(db, mid)
    assert a.sync_failures == 0 and a.sync_retry_at is None


def test_a_live_claim_blocks_a_second_run_and_a_crashed_one_expires(client, server, db):  # noqa: F811
    mid = connect(client).json()["id"]
    db.execute(EmailAccount.__table__.update().values(sync_started_at=utcnow() - timedelta(seconds=30)))
    db.commit()
    logins = imap_logins(server)
    assert inbound.sync_mailbox(mid) == {"processed": 0, "skipped": True}
    assert imap_logins(server) == logins
    # a run that died without finishing leaves its claim behind; past the TTL the mailbox syncs again
    db.execute(EmailAccount.__table__.update().values(sync_started_at=utcnow() - inbound.SYNC_CLAIM_TTL - timedelta(seconds=1)))
    db.commit()
    assert inbound.sync_mailbox(mid) == FIRST_SYNC
    assert acct(db, mid).sync_started_at is None


def test_crash_while_processing_releases_the_claim_and_backs_off(client, server, db, monkeypatch):  # noqa: F811
    mid = connect(client).json()["id"]
    inbound.sync_mailbox(mid)  # first sync records the cursor
    server.inbox[2] = b"From: x@y.com\r\nSubject: hi\r\n\r\nhello"
    monkeypatch.setattr(inbound, "process", lambda *a, **kw: 1 / 0)
    r = inbound.sync_mailbox(mid)
    a = acct(db, mid)
    assert "division" in r["error"] and a.sync_started_at is None and a.sync_failures == 1
    assert a.sync_cursor == "77:1"  # cursor did not move: the message is retried after the backoff


def test_min_interval_skips_a_mailbox_that_just_synced(client, server, db):  # noqa: F811
    mid = connect(client).json()["id"]
    assert inbound.sync_mailbox(mid) == FIRST_SYNC
    logins = imap_logins(server)
    assert inbound.sync_mailbox(mid, min_interval=timedelta(seconds=45)) == {"processed": 0, "skipped": True}
    assert inbound.sync_many(min_interval=timedelta(seconds=45))["synced"] == 0
    assert imap_logins(server) == logins


def test_sync_many_caps_the_mailboxes_per_call_and_staggers_logins(client, server, db, monkeypatch):  # noqa: F811
    connect(client)
    connect(client, email="sales@tracestudio.dev")
    sleeps = []
    monkeypatch.setattr(inbound.time, "sleep", sleeps.append)
    assert inbound.sync_many(min_interval=None, max_mailboxes=1) == {"synced": 1, "processed": 0, "errors": 0,
                                                                     "remaining": 1}
    assert sleeps == []
    assert inbound.sync_many(min_interval=None)["synced"] == 2
    assert sleeps == [inbound.STAGGER_SECONDS]  # one pause between the two sign-ins


def test_inbox_sync_endpoint_throttles_across_tabs(client, server, db):  # noqa: F811
    mid = connect(client).json()["id"]
    inbound.sync_mailbox(mid)
    logins = imap_logins(server)
    r = client.post("/api/inbox/sync")  # synced a moment ago: a second tab costs no login
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["synced"] == 0 and body["last_synced_at"] and body["backing_off"] == 0 and body["needs_reconnect"] == 0
    assert imap_logins(server) == logins

    db.execute(EmailAccount.__table__.update().values(last_synced_at=utcnow() - timedelta(seconds=20)))
    db.commit()
    assert client.post("/api/inbox/sync").json()["synced"] == 0  # 20 s ago: still within the automatic interval
    assert client.post("/api/inbox/sync", params={"force": True}).json()["synced"] == 1  # "Sync now"
    assert imap_logins(server) == logins + 1


def test_inbox_sync_endpoint_reports_backoff_and_needs_sign_in(client, server, app):  # noqa: F811
    from fastapi.testclient import TestClient

    connect(client)
    server.password = "changed"
    assert client.post("/api/inbox/sync").json()["needs_reconnect"] == 1
    assert TestClient(app).post("/api/inbox/sync").status_code == 401
    make_user(email="viewer@trace.studio", role="viewer")
    assert login(app, "viewer@trace.studio").post("/api/inbox/sync").status_code == 403
