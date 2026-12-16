"""Following up on engaged prospects: instant alerts, automatic follow-up tasks and the Today list."""

import copy
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.core.config import get_settings
from app.models import Contact, CrmActivity, CrmTask, Notification, SentMessage
from app.models.base import utcnow
from app.services import reminders, sending
from tests.test_opportunities import FakeSMTP
from tests.test_sending import make_contacts, outbox, setup_campaign, setup_mailbox  # noqa: F401
from tests.test_site_tracking import SAMPLE, post, secret, website  # noqa: F401


@pytest.fixture
def mail(client, monkeypatch):
    """Alert emails go to a fake SMTP server; the address is the one in Settings → Notifications."""
    import app.services.notify_email as ne

    FakeSMTP.sent = []
    monkeypatch.setattr(ne.smtplib, "SMTP", FakeSMTP)
    s = get_settings()
    monkeypatch.setattr(s, "notify_smtp_host", "smtp.example.com")
    monkeypatch.setattr(s, "notify_smtp_from", "alerts@trace.studio")
    assert client.put("/api/settings/notifications", json={"notification_email": "me@tracestudio.dev"}).status_code == 200
    return FakeSMTP.sent


def visit(rid, *events, ago=timedelta(0), vid="v-1", sid="s-1"):
    """A website batch happening now (or ``ago``), unlike the fixed dates of the spec's sample."""
    at = (utcnow() - ago).isoformat().replace("+00:00", "Z")
    p = copy.deepcopy(SAMPLE)
    p["received_at"] = utcnow().isoformat().replace("+00:00", "Z")
    p["visitor"].update(rid=rid, vid=vid, sid=sid)
    p["events"] = [{"type": t, "at": at, "site": "Demo video page", "page": "/demo", "data": d} for t, d in events]
    return p


def today(client, **params):
    r = client.get("/api/today", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def test_a_callback_emails_right_away_plans_a_call_and_tops_today(client, db, website, secret, mail):  # noqa: F811
    quiet, hot = make_contacts(client, "quiet@one.com", "hot@two.com")
    callback = visit(hot, ("callback_request", {"agency": "Desert Bail Bonds"}))
    r = post(website, callback)
    assert r.status_code == 200, r.text

    # emailed during the website's own request, not at the next engine pass
    [msg] = mail
    assert msg["To"] == "me@tracestudio.dev" and msg["Subject"] == "Call back requested: Lead1"
    assert "/opportunities?open=" in msg.get_content() and "/today" in msg.get_content()
    [task] = db.scalars(select(CrmTask)).all()
    assert task.title == "Call Lead1: asked for a call back" and task.task_type == "Call"
    assert task.created_by_id is None and utcnow() < task.due_at <= utcnow() + timedelta(hours=2)

    # more steps in the same visit ring the bell (and email) but don't pile up tasks
    post(website, visit(hot, ("video_complete", {"watched_seconds": 120})))
    assert len(db.scalars(select(CrmTask)).all()) == 1
    assert db.scalar(select(Notification.title).where(Notification.kind == "engagement")) == "Lead1: Watched the video"
    assert len(mail) == 2
    # a retried batch adds nothing
    post(website, callback)
    assert len(mail) == 2 and len(db.scalars(select(CrmTask)).all()) == 1

    d = today(client)
    [item] = d["items"]
    assert item["contact_id"] == hot and item["top"] == "callback" and item["phone"] == "7015552368"
    assert [r["kind"] for r in item["reasons"]] == ["callback", "video_watched", "task_today"]
    assert item["task"]["title"] == "Call Lead1: asked for a call back"
    assert d["counts"] == {"callbacks": 1}


def test_old_steps_only_show_on_today(client, db, website, secret, mail):  # noqa: F811
    [cid] = make_contacts(client, "late@one.com")
    post(website, visit(cid, ("video_complete", {"watched_seconds": 120}), ago=timedelta(days=3)))
    assert mail == [] and db.scalars(select(CrmTask)).all() == []
    assert db.scalars(select(Notification).where(Notification.kind == "engagement")).all() == []
    [item] = today(client)["items"]
    assert item["top"] == "video_watched" and item["task"] is None


def test_alert_emails_can_be_turned_off_the_bell_still_rings(client, db, website, secret, mail):  # noqa: F811
    client.put("/api/settings/notifications", json={"notification_email": "me@tracestudio.dev",
                                                    "notify_on_hot_engagement": False})
    [cid] = make_contacts(client, "a@one.com")
    post(website, visit(cid, ("video_complete", {"watched_seconds": 120})))
    assert mail == []
    assert db.scalar(select(Notification.email_status).where(Notification.kind == "engagement")) == "none"
    assert db.scalar(select(CrmTask.title)) == "Call Lead0: watched the video"


def test_no_answer_plans_the_next_try_and_clears_today(client, db, website, secret, mail):  # noqa: F811
    [cid] = make_contacts(client, "hot@two.com")
    post(website, visit(cid, ("callback_request", {})))
    assert today(client)["items"]

    r = client.post(f"/api/today/{cid}/outcome", json={"outcome": "no_answer", "note": "rang twice"})
    assert r.status_code == 200, r.text
    assert r.json()["completed_tasks"] == 1
    db.expire_all()
    first, nxt = db.scalars(select(CrmTask).order_by(CrmTask.created_at)).all()
    assert first.completed_at is not None
    assert nxt.title == "Try Lead0 again" and nxt.completed_at is None and nxt.due_at > utcnow() + timedelta(days=1)
    assert today(client)["items"] == []  # handled, and the next try isn't due today
    assert db.scalar(select(CrmActivity.summary).where(CrmActivity.type == "follow_up")) == "Called: no answer: rang twice"

    assert client.post(f"/api/today/{cid}/outcome", json={"outcome": "booked"}).status_code == 200
    db.expire_all()
    assert db.get(Contact, cid).lead_status == "meeting_scheduled"
    assert client.post(f"/api/today/{cid}/outcome", json={"outcome": "snooze"}).status_code == 422  # needs days
    assert client.post(f"/api/today/{cid}/outcome", json={"outcome": "nope"}).status_code == 422


def test_a_reply_alerts_plans_an_answer_and_answering_clears_it(client, db, outbox, compliance, mail):  # noqa: F811
    mid = setup_mailbox(client, db)
    [cid] = make_contacts(client, "owner@acmebail.com")
    setup_campaign(client, mid, [cid])
    sending.send_due()
    sent = db.scalar(select(SentMessage))
    r = client.post(f"/api/email-accounts/{mid}/sandbox/simulate",
                    json={"sent_message_id": str(sent.id), "body": "Sounds good, tell me more."})
    assert r.status_code == 200, r.text
    reminders.deliver_emails()  # the engine pass (or the Inbox's sync) sends it

    assert [m["Subject"] for m in mail] == ["Lead0 replied"]
    [task] = db.scalars(select(CrmTask)).all()
    assert task.title == "Email Lead0: answer their reply" and task.task_type == "Email"
    [item] = today(client)["items"]
    assert item["top"] == "reply" and item["conversation_id"]

    r = client.post(f"/api/inbox/{item['conversation_id']}/reply", json={"body": "Here's more."})
    assert r.status_code == 200, r.text
    db.expire_all()
    assert db.get(CrmTask, task.id).completed_at is not None
    assert today(client)["items"] == []


def test_a_no_by_email_is_not_a_follow_up(client, db, outbox, compliance, mail):  # noqa: F811
    mid = setup_mailbox(client, db)
    [cid] = make_contacts(client, "owner@acmebail.com")
    setup_campaign(client, mid, [cid])
    sending.send_due()
    sent = db.scalar(select(SentMessage))
    client.post(f"/api/email-accounts/{mid}/sandbox/simulate",
                json={"sent_message_id": str(sent.id), "body": "Not interested, please stop."})
    reminders.deliver_emails()
    assert mail == [] and db.scalars(select(CrmTask)).all() == []
    assert today(client)["items"] == []


def test_open_opportunity_without_a_next_step_is_listed_last(client, db):
    r = client.post("/api/opportunities", json={"email": "ann@acme.com", "first_name": "Ann", "company_name": "Acme"})
    assert r.status_code == 201, r.text
    [item] = today(client)["items"]
    assert item["top"] == "no_next_step" and item["on_board"]
    assert today(client)["counts"] == {"no_next_step": 1}
