"""Cross-campaign cooldown: a prospect on two overlapping lists never gets two cold emails close together."""

from datetime import timedelta

from sqlalchemy import func, select, update

from app.models import CampaignContact, Contact, ScheduledMessage, SentMessage
from app.models.base import utcnow
from app.services import sending
from app.services.scheduling import add_delay, business_days_ago
from tests.test_sending import make_contacts, outbox, setup_campaign, setup_mailbox  # noqa: F401 (fixture)

ONE_STEP = [{"subject": "Hi {{first_name}}", "body": "Hi {{first_name}}, are you taking new clients?"}]
# a different email: the same one is never sent twice (see test_same_email_is_never_sent_twice)
OTHER_STEP = [{"subject": "Quick one, {{first_name}}", "body": "Hi {{first_name}}, who answers your phone at 2 AM?"}]


def _sent_to(db, email: str) -> int:
    return db.scalar(select(func.count()).select_from(SentMessage).where(SentMessage.to_email == email))


def test_second_campaign_waits_out_the_cooldown(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    shared, only_a, only_b = make_contacts(client, "shared@acmebail.com", "a@acmebail.com", "b@acmebail.com")
    setup_campaign(client, mid, [shared, only_a], steps=ONE_STEP, name="List one")
    assert sending.send_due() == {"sent": 2}

    b = setup_campaign(client, mid, [shared, only_b], steps=OTHER_STEP, name="List two")
    assert sending.send_due() == {"sent": 1, "deferred": 1}
    db.expire_all()
    assert _sent_to(db, "shared@acmebail.com") == 1 and _sent_to(db, "b@acmebail.com") == 1
    waiting = db.scalar(select(ScheduledMessage).where(ScheduledMessage.campaign_id == b,
                                                       ScheduledMessage.status == "queued"))
    assert waiting.last_error.startswith("cooldown: emailed by “List one” on ")
    first = db.scalar(select(SentMessage.sent_at).where(SentMessage.to_email == "shared@acmebail.com"))
    # three business days later (the campaign's time zone, here UTC): a Friday email waits until Wednesday
    assert waiting.due_at == add_delay(first, 3, business_days=True, tz_name="UTC", sending_days={0, 1, 2, 3, 4})
    assert 3 <= (waiting.due_at - first).days <= 5
    cc = db.get(CampaignContact, waiting.campaign_contact_id)
    assert cc.status == "active" and cc.next_send_at == waiting.due_at  # delayed, not dropped

    # once the cooldown has passed, the email goes out
    db.execute(update(SentMessage).values(sent_at=SentMessage.sent_at - timedelta(days=6)))
    db.execute(update(ScheduledMessage).where(ScheduledMessage.id == waiting.id).values(due_at=utcnow()))
    db.commit()
    assert sending.send_due() == {"sent": 1}
    db.expire_all()
    assert _sent_to(db, "shared@acmebail.com") == 2


def test_two_campaigns_starting_together_send_one_email(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    [shared] = make_contacts(client, "shared@acmebail.com")
    setup_campaign(client, mid, [shared], steps=ONE_STEP, name="List one")
    setup_campaign(client, mid, [shared], steps=OTHER_STEP, name="List two")
    assert sending.send_due() == {"sent": 1, "deferred": 1}
    db.expire_all()
    assert _sent_to(db, "shared@acmebail.com") == 1


def test_cooldown_off_allows_both(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    [shared] = make_contacts(client, "shared@acmebail.com")
    setup_campaign(client, mid, [shared], steps=ONE_STEP, name="List one", cross_campaign_cooldown_days=0)
    setup_campaign(client, mid, [shared], steps=OTHER_STEP, name="List two", cross_campaign_cooldown_days=0)
    assert sending.send_due() == {"sent": 2}


def test_own_follow_ups_are_not_held_back(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    [lead] = make_contacts(client, "owner@acmebail.com")
    steps = ONE_STEP + [{"delay_days": 2, "subject": "", "body": "Following up.", "reply_in_thread": True}]
    cid = setup_campaign(client, mid, [lead], steps=steps)
    assert sending.send_due() == {"sent": 1}
    db.execute(update(CampaignContact).where(CampaignContact.campaign_id == cid)
               .values(next_send_at=utcnow() - timedelta(minutes=1)))
    db.commit()
    assert sending.send_due() == {"sent": 1}


def test_send_dialog_and_enroll_preview_show_the_overlap(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    emailed, running, fresh = make_contacts(client, "emailed@acmebail.com", "running@acmebail.com", "new@acmebail.com")
    setup_campaign(client, mid, [emailed], steps=ONE_STEP, name="List one")
    assert sending.send_due() == {"sent": 1}
    # "running" is waiting in another active campaign that hasn't reached them yet
    other = setup_campaign(client, mid, [running], steps=ONE_STEP, name="Later list")
    db.execute(update(CampaignContact).where(CampaignContact.campaign_id == other)
               .values(next_send_at=utcnow() + timedelta(days=1)))
    db.commit()

    cid = setup_campaign(client, mid, [emailed, running, fresh], steps=OTHER_STEP, name="List two", start=False)
    s = client.get(f"/api/campaigns/{cid}/recipients-summary").json()
    assert s["eligible"] == 3 and s["recently_contacted"] == 1 and s["in_other_campaigns"] == 1
    assert s["cooldown_days"] == 3

    draft = client.post("/api/campaigns", json={"name": "Draft", "mailbox_ids": [mid]}).json()["id"]
    client.put(f"/api/campaigns/{draft}/steps", json={"steps": OTHER_STEP})
    r = client.post(f"/api/campaigns/{draft}/contacts", json={"contact_ids": [emailed, running, fresh], "dry_run": True})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["summary"]["ready"] == 3
    assert body["summary"]["recently_contacted"] == 1 and body["summary"]["in_other_campaign"] == 1
    notes = {row["email"]: row["cooldown"] for row in body["leads"]}
    assert notes["new@acmebail.com"] is None
    assert notes["emailed@acmebail.com"]["kind"] == "recently_contacted"
    assert notes["emailed@acmebail.com"]["message"].startswith("Emailed by “List one” on ")
    assert notes["running@acmebail.com"]["message"] == "Also in “Later list”: emails stay 3 business days apart"


def test_same_email_is_never_sent_twice(client, db, outbox, compliance):  # noqa: F811
    """Two campaigns with the same email (one per state, say) and a prospect in both: they get it once."""
    mid = setup_mailbox(client, db)
    [shared] = make_contacts(client, "shared@acmebail.com")
    # both take the prospect before either has emailed them (as happened in production); with no cooldown in the
    # way, only the duplicate check stops the second email
    setup_campaign(client, mid, [shared], steps=ONE_STEP, name="Mix State", cross_campaign_cooldown_days=0)
    setup_campaign(client, mid, [shared], steps=ONE_STEP, name="Missouri", cross_campaign_cooldown_days=0)
    assert sending.send_due() == {"sent": 1, "already_received": 1}
    db.expire_all()
    assert _sent_to(db, "shared@acmebail.com") == 1
    cc = db.scalar(select(CampaignContact).where(CampaignContact.contact_id == shared,
                                                 CampaignContact.status == "removed"))
    assert (cc.status, cc.stop_reason, cc.next_send_at) == ("removed", "already_received", None)
    sm = db.scalar(select(ScheduledMessage).where(ScheduledMessage.campaign_contact_id == cc.id))
    assert sm.status == "cancelled" and "already received" in sm.last_error
    # nothing left to send, so the campaign closes
    from app.workers import engine
    engine.complete_finished()
    assert client.get(f"/api/campaigns/{cc.campaign_id}").json()["status"] == "completed"



def test_enrolling_skips_prospects_who_already_got_the_email(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    emailed, fresh = make_contacts(client, "emailed@acmebail.com", "new@acmebail.com")
    setup_campaign(client, mid, [emailed], steps=ONE_STEP, name="Mix State")
    assert sending.send_due() == {"sent": 1}

    same = client.post("/api/campaigns", json={"name": "Missouri", "mailbox_ids": [mid]}).json()["id"]
    client.put(f"/api/campaigns/{same}/steps", json={"steps": ONE_STEP})
    dry = client.post(f"/api/campaigns/{same}/contacts", json={"contact_ids": [emailed, fresh], "dry_run": True}).json()
    assert dry["summary"]["ready"] == 1 and dry["summary"]["already_received"] == 1
    assert {r["email"]: r["status"] for r in dry["leads"]}["emailed@acmebail.com"] == "already_received"
    r = client.post(f"/api/campaigns/{same}/contacts", json={"contact_ids": [emailed, fresh]}).json()
    assert r["enrolled"] == 1 and r["skipped_already_received"] == 1

    # a campaign with a different email still takes them (and spaces it out with the cooldown)
    other = client.post("/api/campaigns", json={"name": "Engaged", "mailbox_ids": [mid]}).json()["id"]
    client.put(f"/api/campaigns/{other}/steps", json={"steps": OTHER_STEP})
    assert client.post(f"/api/campaigns/{other}/contacts", json={"contact_ids": [emailed]}).json()["enrolled"] == 1


def test_cooldown_setting_round_trips_and_copies(client, db):
    cid = client.post("/api/campaigns", json={"name": "C"}).json()["id"]
    assert client.get(f"/api/campaigns/{cid}").json()["cross_campaign_cooldown_days"] == 3
    assert client.patch(f"/api/campaigns/{cid}", json={"cross_campaign_cooldown_days": 30}).status_code == 200
    assert client.patch(f"/api/campaigns/{cid}", json={"cross_campaign_cooldown_days": -1}).status_code == 422
    copy = client.post(f"/api/campaigns/{cid}/duplicate").json()
    assert copy["cross_campaign_cooldown_days"] == 30


def test_prospect_outreach_history(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    [lead] = make_contacts(client, "owner@acmebail.com")
    setup_campaign(client, mid, [lead], steps=ONE_STEP, name="List one", cross_campaign_cooldown_days=0)
    setup_campaign(client, mid, [lead], steps=OTHER_STEP, name="List two", cross_campaign_cooldown_days=0)
    assert sending.send_due() == {"sent": 2}

    h = client.get(f"/api/contacts/{lead}/outreach").json()
    assert {c["name"] for c in h["campaigns"]} == {"List one", "List two"}
    assert all(c["status"] == "completed" and c["emails_sent"] == 1 and c["total_steps"] == 1 for c in h["campaigns"])
    newest, oldest = h["emails"]
    assert oldest["too_close"] is False and oldest["gap_days"] is None and oldest["step"] == 1
    # same day as the other campaign's email: flagged, even though both campaigns had the cooldown off
    assert newest["too_close"] is True and newest["gap_days"] == 0
    assert newest["previous_campaign_name"] == oldest["campaign_name"]

    db.execute(update(Contact).values(deleted_at=utcnow()))
    db.commit()
    assert client.get(f"/api/contacts/{lead}/outreach").status_code == 404


def test_business_days_skip_the_weekend():
    from datetime import UTC, datetime

    fri = datetime(2026, 12, 4, 15, 0, tzinfo=UTC)  # a Friday
    wed = datetime(2026, 12, 9, 15, 0, tzinfo=UTC)
    assert add_delay(fri, 3, business_days=True, tz_name="UTC", sending_days={0, 1, 2, 3, 4}) == wed
    assert business_days_ago(wed, 3, "UTC") == fri
    # counted in the campaign's time zone: 11 PM Friday in Los Angeles is already Saturday in UTC
    la_fri = datetime(2026, 12, 5, 7, 0, tzinfo=UTC)
    assert add_delay(la_fri, 3, business_days=True, tz_name="America/Los_Angeles",
                     sending_days={0, 1, 2, 3, 4}) == datetime(2026, 12, 10, 7, 0, tzinfo=UTC)


def test_the_same_email_typed_again_is_still_the_same_email(client, db, outbox, compliance):  # noqa: F811
    """A follow-up typed into each campaign separately differs in spacing or case, not to the prospect."""
    mid = setup_mailbox(client, db)
    [shared] = make_contacts(client, "shared@acmebail.com")
    same_subject = [{"subject": "One  Bond ", "body": "Hi {{first_name}}, something else entirely."}]
    setup_campaign(client, mid, [shared], steps=[{"subject": "one bond", "body": "Hi {{first_name}}, one bond."}],
                   name="California", cross_campaign_cooldown_days=0)
    setup_campaign(client, mid, [shared], steps=same_subject, name="Arizona", cross_campaign_cooldown_days=0)
    assert sending.send_due() == {"sent": 1, "already_received": 1}
    assert _sent_to(db, "shared@acmebail.com") == 1


def test_a_follow_up_never_goes_out_without_a_subject(client, db, outbox, compliance):  # noqa: F811
    from tests.test_sending import STEPS, due_now

    mid = setup_mailbox(client, db)
    [lead] = make_contacts(client, "lead@acmebail.com")
    cid = setup_campaign(client, mid, [lead])
    steps = client.get(f"/api/campaigns/{cid}").json()["steps"]
    # a running campaign can't save a new-thread follow-up without a subject
    blank = {**steps[1], "reply_in_thread": False, "subject": "  "}
    r = client.put(f"/api/campaigns/{cid}/steps", json={"steps": [steps[0], blank]})
    assert r.status_code in (400, 409, 422) and "needs a subject" in r.text

    assert sending.send_due() == {"sent": 1}
    # the thread's subject went missing: the threaded follow-up still has one
    db.execute(update(CampaignContact).values(first_subject=None))
    db.commit()
    due_now(db, cid)
    assert sending.send_due() == {"sent": 1}
    subjects = list(db.scalars(select(SentMessage.subject).where(SentMessage.to_email == "lead@acmebail.com")
                               .order_by(SentMessage.sent_at)))
    assert subjects[1] == f"Re: {subjects[0]}" and subjects[0].strip()
