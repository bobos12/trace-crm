"""Cross-campaign cooldown: one prospect never gets cold emails from two campaigns close together.

A campaign's ``cross_campaign_cooldown_days`` (0 = off) makes each of its emails wait until that many business days
(Monday to Friday, in the campaign's time zone) have passed since another campaign emailed the prospect. It is
enforced at send reservation (``sending._reserve``), under a per-prospect lock, so two campaigns reaching the same
prospect at the same moment cannot both pass the check.
The same lookups feed the send dialog and the enrollment preview, so the wait is visible before anything is sent.

Only sequence emails count: test emails and manual replies in a conversation never start a cooldown.
"""

import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session, aliased

from app.models import Campaign, CampaignContact, ScheduledMessage, SentMessage, SequenceStep
from app.services.scheduling import add_delay, business_days_ago

DEFAULT_DAYS = 3  # business days; the column's default, and the window the send dialog reports when the cooldown is off
WEEKDAYS = {0, 1, 2, 3, 4}
IN_FLIGHT_RECHECK = timedelta(minutes=15)
RUNNING = ("active", "scheduled")
# stop_reason of a prospect taken out because another campaign already sent them the same email
ALREADY_RECEIVED = "already_received"


@dataclass
class RecentSend:
    sent_at: datetime
    campaign_id: uuid.UUID | None
    campaign_name: str | None

    def until(self, days: int, tz_name: str | None = None) -> datetime:
        return add_delay(self.sent_at, days, business_days=True, tz_name=tz_name, sending_days=WEEKDAYS)


def tz_of(campaign: Campaign) -> str | None:
    return (campaign.schedule or {}).get("timezone")


def since(now: datetime, days: int, tz_name: str | None = None) -> datetime:
    """Sends at or after this moment are within ``days`` business days of ``now``."""
    return business_days_ago(now, days, tz_name)


def lock_contact(db: Session, contact_id: uuid.UUID) -> None:
    """Serialize cooldown checks for one prospect until the transaction ends (reservations of other campaigns wait)."""
    db.execute(select(func.pg_advisory_xact_lock(func.hashtextextended(f"cooldown:{contact_id}", 0))))


def recent_other_sends(db: Session, campaign_id: uuid.UUID, contact_ids: list[uuid.UUID], since: datetime
                       ) -> dict[uuid.UUID, RecentSend]:
    """Per prospect, the latest sequence email from any *other* campaign sent at or after ``since``."""
    if not contact_ids:
        return {}
    rows = db.execute(
        select(SentMessage.contact_id, SentMessage.sent_at, SentMessage.campaign_id, Campaign.name)
        .outerjoin(Campaign, Campaign.id == SentMessage.campaign_id)
        .where(SentMessage.contact_id.in_(contact_ids), SentMessage.kind == "sequence",
               SentMessage.campaign_id.is_not(None), SentMessage.campaign_id != campaign_id,
               SentMessage.sent_at >= since)
        .order_by(SentMessage.contact_id, SentMessage.sent_at.desc())
        .distinct(SentMessage.contact_id)
    ).all()
    return {r.contact_id: RecentSend(r.sent_at, r.campaign_id, r.name) for r in rows}


def _norm(col):
    """Text compared the way a reader sees it: case, spacing and line breaks don't make it a different email."""
    return func.lower(func.btrim(func.regexp_replace(col, r"\s+", " ", "g")))


def _norm_text(text: str) -> str:
    return " ".join(text.split()).lower()


def _own_subject(step: SequenceStep) -> bool:
    """The step goes out under its own subject line (step 1, or a follow-up that starts a new thread)."""
    return step.position == 1 or not step.reply_in_thread


def already_received(db: Session, campaign_id: uuid.UUID, contact_ids: list[uuid.UUID], step: SequenceStep
                     ) -> set[uuid.UUID]:
    """Prospects another campaign already sent this email to.

    Several campaigns share the same emails (one per state, say), and a prospect can be in more than one of them: the
    cooldown only spaces the emails out, so without this check the same email would arrive again a few days later.
    The same email means the same body, or the same subject line (for emails that have their own subject), ignoring
    case and spacing: a follow-up typed again in another campaign is still the email the prospect already has."""
    if not contact_ids:
        return set()
    other = aliased(SequenceStep)
    same = []
    if body := _norm_text(step.body):
        same.append(_norm(other.body) == body)
    if _own_subject(step) and (subject := _norm_text(step.subject)):
        same.append(and_(or_(other.position == 1, other.reply_in_thread.is_(False)), _norm(other.subject) == subject))
    if not same:
        return set()
    return set(db.scalars(
        select(SentMessage.contact_id).distinct()
        .join(ScheduledMessage, ScheduledMessage.id == SentMessage.scheduled_message_id)
        .join(other, other.id == ScheduledMessage.sequence_step_id)
        .where(SentMessage.contact_id.in_(contact_ids), SentMessage.kind == "sequence",
               SentMessage.campaign_id.is_not(None), SentMessage.campaign_id != campaign_id, or_(*same))
    ))


def taken_over(db: Session, campaign: Campaign, contact_ids: list[uuid.UUID]) -> dict[uuid.UUID, str]:
    """Prospects another campaign took over (an engaged-prospects follow-up with ``take_over_prospects``): contact id
    -> that campaign's name. From then on their emails come only from there, so this campaign sends them nothing,
    even after it reopens for new follow-ups. Prospects removed from the take-over campaign by hand are not counted."""
    if not contact_ids or campaign.take_over_prospects:
        return {}
    rows = db.execute(
        select(CampaignContact.contact_id, Campaign.name)
        .join(Campaign, Campaign.id == CampaignContact.campaign_id)
        .where(CampaignContact.contact_id.in_(contact_ids), CampaignContact.campaign_id != campaign.id,
               CampaignContact.status != "removed", Campaign.take_over_prospects.is_(True),
               Campaign.deleted_at.is_(None))
        .order_by(CampaignContact.contact_id, CampaignContact.created_at)
    ).all()
    out: dict[uuid.UUID, str] = {}
    for cid, name in rows:
        out.setdefault(cid, name)
    return out


def other_send_in_flight(db: Session, campaign_id: uuid.UUID, contact_id: uuid.UUID) -> bool:
    """Another campaign's email to this prospect is being sent right now (or its outcome is being reconciled)."""
    return db.scalar(
        select(func.count()).select_from(ScheduledMessage)
        .join(CampaignContact, CampaignContact.id == ScheduledMessage.campaign_contact_id)
        .where(CampaignContact.contact_id == contact_id, ScheduledMessage.campaign_id != campaign_id,
               ScheduledMessage.status.in_(("sending", "unknown")))
    ) > 0


def other_running_campaigns(db: Session, campaign_id: uuid.UUID, contact_ids: list[uuid.UUID]
                            ) -> dict[uuid.UUID, str]:
    """Prospects still being emailed by another running campaign: contact id -> that campaign's name."""
    if not contact_ids:
        return {}
    rows = db.execute(
        select(CampaignContact.contact_id, Campaign.name)
        .join(Campaign, Campaign.id == CampaignContact.campaign_id)
        .where(CampaignContact.contact_id.in_(contact_ids), CampaignContact.campaign_id != campaign_id,
               CampaignContact.status == "active", Campaign.status.in_(RUNNING), Campaign.deleted_at.is_(None))
        .order_by(CampaignContact.contact_id, Campaign.created_at)
    ).all()
    out: dict[uuid.UUID, str] = {}
    for cid, name in rows:
        out.setdefault(cid, name)
    return out


def describe(send: RecentSend, *, capital: bool = False) -> str:
    name = f"“{send.campaign_name}”" if send.campaign_name else "another campaign"
    return f"{'E' if capital else 'e'}mailed by {name} on {send.sent_at:%b} {send.sent_at.day}"
