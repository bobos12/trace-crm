"""Engaged-prospects follow-up: an audience of prospects who clicked (or watched), and a campaign that takes them
over, so they get its email instead of the generic follow-up of the campaign they came from."""

import secrets
import uuid

from sqlalchemy import select

from app.models import CampaignContact, ScheduledMessage, SentMessage
from app.models.base import utcnow
from app.models.tracking import SiteEvent, SiteVisitor, TrackedLink, TrackingEvent
from app.services import campaigns as campaign_service
from app.services import sending
from tests.test_sending import ALWAYS, make_contacts, outbox, setup_campaign, setup_mailbox  # noqa: F401 (fixture)

FOLLOW_UP = [{"subject": "Saw you had a look, {{first_name}}", "body": "Hi {{first_name}}, here's the short version."}]


def _click(db, contact_id: str, campaign_id: str, *, bot: bool = False) -> None:
    link = TrackedLink(token=secrets.token_urlsafe(18), kind="demo", contact_id=uuid.UUID(contact_id),
                       campaign_id=uuid.UUID(campaign_id), ordinal=1, destination_url="https://trace-studio.tech/demo")
    db.add(link)
    db.flush()
    db.add(TrackingEvent(type="click", link_id=link.id, contact_id=link.contact_id, campaign_id=link.campaign_id,
                         suspected_bot=bot))
    db.commit()


def _watched(db, contact_id: str) -> None:
    v = SiteVisitor(vid=secrets.token_hex(8), contact_id=uuid.UUID(contact_id))
    db.add(v)
    db.flush()
    db.add(SiteEvent(dedupe_key=secrets.token_hex(16), visitor_id=v.id, sid="s1", contact_id=v.contact_id,
                     type="video_progress", data={"percent": "75"}, occurred_at=utcnow()))
    db.commit()


def _count(client, **query) -> int:
    return client.get("/api/contacts/count", params=query).json()["total"]


def test_engagement_segments(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    clicked, watched, scanner, quiet, replied = make_contacts(
        client, "clicked@acmebail.com", "watched@acmebail.com", "scanner@acmebail.com", "quiet@acmebail.com",
        "replied@acmebail.com")
    cid = setup_campaign(client, mid, [clicked, watched, scanner, quiet, replied])
    _click(db, clicked, cid)
    _click(db, watched, cid)
    _watched(db, watched)
    _click(db, scanner, cid, bot=True)  # an email security scanner, not a person
    _click(db, replied, cid)
    from app.models import ReceivedMessage  # noqa: PLC0415

    db.add(ReceivedMessage(contact_id=uuid.UUID(replied), kind="reply", from_email="replied@acmebail.com",
                           provider_message_id="m1",
                           received_at=utcnow(), email_account_id=uuid.UUID(mid)))
    db.commit()

    def ids(segment):
        r = client.get("/api/contacts", params={"engagement": segment, "page_size": 50}).json()
        return {c["email"] for c in r["items"]}

    assert ids("clicked_not_watched") == {"clicked@acmebail.com"}
    assert ids("watched") == {"watched@acmebail.com"}
    # replied prospects need a person, not a sequence: left out everywhere
    assert ids("engaged") == {"clicked@acmebail.com", "watched@acmebail.com"}
    assert _count(client, engagement="engaged") == 2
    assert client.get("/api/contacts/count", params={"engagement": "nope"}).status_code == 422


def test_follow_up_campaign_takes_clickers_over(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    clicked, other = make_contacts(client, "clicked@acmebail.com", "other@acmebail.com")
    generic = setup_campaign(client, mid, [clicked, other], name="Generic")  # two steps
    assert sending.send_due() == {"sent": 2}
    _click(db, clicked, generic)

    r = client.post("/api/campaigns", json={"name": "Clicked, didn't watch", "mailbox_ids": [mid],
                                            "schedule": {**ALWAYS, "use_recipient_timezone": False},
                                            "take_over_prospects": True, "cross_campaign_cooldown_days": 0})
    follow = r.json()["id"]
    assert r.json()["take_over_prospects"] is True
    client.put(f"/api/campaigns/{follow}/steps", json={"steps": FOLLOW_UP})
    seg = {"engagement": "clicked_not_watched"}
    client.patch(f"/api/campaigns/{follow}", json={"audience_filter": seg, "audience_mode": "dynamic"})
    r = client.post(f"/api/campaigns/{follow}/contacts", json={"filter": seg})
    assert r.status_code == 200, r.text
    assert r.json()["enrolled"] == 1 and r.json()["moved_from_other_campaigns"] == 1

    db.expire_all()
    left = db.scalar(select(CampaignContact).where(CampaignContact.campaign_id == uuid.UUID(generic),
                                                   CampaignContact.contact_id == uuid.UUID(clicked)))
    assert left.status == "stopped" and left.stop_reason == campaign_service.MOVED
    stays = db.scalar(select(CampaignContact).where(CampaignContact.campaign_id == uuid.UUID(generic),
                                                    CampaignContact.contact_id == uuid.UUID(other)))
    assert stays.status == "active"
    assert not db.scalar(select(ScheduledMessage).where(ScheduledMessage.campaign_contact_id == left.id,
                                                        ScheduledMessage.status == "queued"))

    # a prospect who clicks later joins automatically and leaves the generic campaign too
    assert client.post(f"/api/campaigns/{follow}/start").status_code == 200
    _click(db, other, generic)
    assert campaign_service.sync_dynamic_audiences(db) == 1
    db.commit()
    db.expire_all()
    assert db.get(CampaignContact, stays.id).status == "stopped"

    # the generic follow-up never goes out; the engaged one does
    sending.send_due()
    db.expire_all()
    subjects = set(db.scalars(select(SentMessage.subject).where(SentMessage.to_email == "clicked@acmebail.com")))
    assert any(s.startswith("Saw you had a look") for s in subjects)
    assert len(subjects) == 2  # the first generic email, then the engaged follow-up


def test_turning_take_over_on_moves_current_prospects(client, db, outbox, compliance):  # noqa: F811
    mid = setup_mailbox(client, db)
    [lead] = make_contacts(client, "lead@acmebail.com")
    generic = setup_campaign(client, mid, [lead], name="Generic")
    follow = setup_campaign(client, mid, [lead], steps=FOLLOW_UP, name="Engaged", start=False)
    assert client.patch(f"/api/campaigns/{follow}", json={"take_over_prospects": True}).status_code == 200
    db.expire_all()
    cc = db.scalar(select(CampaignContact).where(CampaignContact.campaign_id == uuid.UUID(generic)))
    assert cc.status == "stopped" and cc.stop_reason == campaign_service.MOVED
    copy = client.post(f"/api/campaigns/{follow}/duplicate").json()
    assert copy["take_over_prospects"] is True
