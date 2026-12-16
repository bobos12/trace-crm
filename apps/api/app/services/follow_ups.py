"""Following up on engaged prospects: instant alerts, automatic follow-up tasks and the Today list.

Hot signals call ``on_signal``: the website milestones (services/site_tracking: a callback request, an application
started or completed, the video watched, a tap on Call / Text / Book a call) and human replies that aren't a "no"
(services/inbound). Each one, while fresh (``FRESH``):

* rings the bell for every active admin and the prospect's owner, with one email copy to the alert address
  (Settings → Notifications: the notification address, else the daily summary address), sent right away by
  ``deliver_now`` instead of waiting for the next engine pass;
* creates a follow-up task ("Call Jimmie Lay: asked for a call back"), due in ``AUTO_DUE``, unless the prospect
  already has an open task due within a day (or with no date): nobody gets a pile of tasks for one visit.

A late signal (a visitor linked to a prospect days later, a reply synced late) only shows on the Today list.

The Today list (``today``) is one row per prospect, ranked: call back > reply waiting > application > overdue task
> video / tap > opened the demo > task due today > open opportunity with no next step. A signal leaves the list once
someone logs what happened (``log_outcome``, an activity of type "follow_up"), completes a task after it, or emails
them by hand. Nothing here polls: the list is computed when the page is opened.
"""

import logging
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.models import (
    Contact,
    CrmActivity,
    CrmOpportunity,
    CrmTask,
    Notification,
    PipelineStage,
    SentMessage,
    SiteVisitor,
    User,
)
from app.models.base import utcnow
from app.services import app_settings, tasks
from app.services.contacts import log_activity, set_lead_status

logger = logging.getLogger("app.follow_ups")

FRESH = timedelta(hours=24)  # older signals don't alert or create tasks
AUTO_DUE = timedelta(hours=2)  # an automatic task is due this soon
PLANNED = timedelta(hours=24)  # an open task due within this long already covers a new signal
WINDOW = timedelta(days=14)  # how far back the Today list looks for signals

# kind -> (rank on the Today list, what happened, task title ending, task type, bell kind or None)
SIGNALS: dict[str, tuple[int, str, str, str, str | None]] = {
    "callback": (0, "Asked for a call back", "asked for a call back", "Call", None),  # site_tracking rings the bell
    "reply": (1, "Replied to your email", "answer their reply", "Email", "reply"),
    "application_completed": (2, "Completed the application", "completed the application", "Call", None),
    "application_started": (2, "Started the application", "started the application", "Call", "engagement"),
    "video_watched": (4, "Watched the video", "watched the video", "Call", "engagement"),
    "contact_tap": (4, "Tapped a contact button", "tapped a contact button", "Call", "engagement"),
    "demo_opened": (5, "Opened the live demo", "", "", None),  # Today list only: no task, no alert
}
ACTIVITY_SIGNAL = {
    "site_callback_request": "callback", "reply": "reply", "site_application_completed": "application_completed",
    "site_application_started": "application_started", "site_video_watched": "video_watched",
    "site_contact_tap": "contact_tap", "site_demo_opened": "demo_opened",
}
RANK_OVERDUE_TASK, RANK_TASK_TODAY, RANK_NO_NEXT_STEP = 3, 6, 7
CLOSED = ("won", "lost", "not_interested")
HANDLED_ACTIVITIES = ("follow_up", "task_completed")

# what happened -> (activity summary, business days until the next try or None, next task type)
OUTCOMES: dict[str, tuple[str, int | None, str]] = {
    "talked": ("Talked to them", None, ""),
    "no_answer": ("Called: no answer", 2, "Call"),
    "voicemail": ("Called: left a voicemail", 2, "Call"),
    "emailed": ("Emailed them", 3, "Follow-up"),
    "booked": ("Booked a meeting", None, ""),
    "not_interested": ("Not interested", None, ""),
    "done": ("Marked as handled", None, ""),
    "snooze": ("Snoozed", None, "Follow-up"),
}


def name_of(c: Contact) -> str:
    return " ".join(p for p in (c.first_name, c.last_name) if p) or c.email


def phones(db: Session, contact_ids) -> dict[uuid.UUID, str]:
    """The prospect's phone, else the latest one they typed on the website (a call-back form asks for it)."""
    out = {cid: ph for cid, ph in db.execute(
        select(SiteVisitor.contact_id, SiteVisitor.phone).where(
            SiteVisitor.contact_id.in_(contact_ids), SiteVisitor.phone.is_not(None), SiteVisitor.phone != "")
        .order_by(SiteVisitor.last_seen_at))}  # the latest wins
    out.update({c.id: c.phone for c in db.scalars(select(Contact).where(Contact.id.in_(contact_ids))) if c.phone})
    return out


# --- alerts -----------------------------------------------------------------------------------------

def alert_address(db: Session) -> str:
    n = app_settings.get_section(db, "notifications")
    return (n.get("notification_email") or n.get("daily_summary_email") or "").strip()


def email_alerts_on(db: Session, kind: str) -> bool:
    """Whether a fresh signal of this kind also goes out by email (the bell always rings)."""
    from app.core.config import get_settings

    n = app_settings.get_section(db, "notifications")
    wanted = n.get("notify_on_reply", True) if kind == "reply" else n.get("notify_on_hot_engagement", True)
    return bool(wanted and get_settings().notify_email_configured and alert_address(db))


def recipients(db: Session, contact: Contact | None) -> list[uuid.UUID]:
    """Every active admin and the prospect's owner (owner first, so the email copy is theirs)."""
    admins = list(db.scalars(select(User.id).where(User.role == "admin", User.is_active.is_(True),
                                                   User.deleted_at.is_(None)).order_by(User.created_at)))
    owner = db.scalar(select(CrmOpportunity.owner_id).where(CrmOpportunity.contact_id == contact.id)) if contact else None
    if owner and db.scalar(select(User.id).where(User.id == owner, User.is_active.is_(True), User.deleted_at.is_(None))):
        return [owner, *[a for a in admins if a != owner]]
    return admins


def mark_for_email(db: Session, notices: list[Notification], kind: str) -> None:
    """Give one of these bell notices an email copy (the address is shared, so one email per event)."""
    if notices and email_alerts_on(db, kind):
        notices[0].email_status = "pending"
        db.info["alerts_pending"] = True


def deliver_now(db: Session) -> None:
    """Send waiting alert emails now. Call after the commit that created them; never raises."""
    if not db.info.pop("alerts_pending", False):
        return
    from app.services import reminders

    try:
        reminders.deliver_emails()
    except Exception:  # an alert email must never break what triggered it; the engine pass retries pending ones
        logger.exception("alert emails not sent")


def _bell(db: Session, contact: Contact, kind: str, title: str, body: str | None, at: datetime, data: dict) -> None:
    notices = [Notification(user_id=uid, kind=kind, title=title[:300], body=body, contact_id=contact.id, fire_at=at,
                            data=data) for uid in recipients(db, contact)]
    db.add_all(notices)
    mark_for_email(db, notices, kind)


# --- signals ----------------------------------------------------------------------------------------

def ensure_task(db: Session, contact: Contact, title: str, task_type: str, description: str | None,
                now: datetime) -> CrmTask | None:
    """A follow-up task due soon, unless one is already planned within a day."""
    planned = db.scalar(select(CrmTask.id).where(
        CrmTask.contact_id == contact.id, CrmTask.completed_at.is_(None),
        or_(CrmTask.due_at.is_(None), CrmTask.due_at <= now + PLANNED)).limit(1))
    if planned:
        return None
    types = tasks.task_types(db)
    task_type = task_type if task_type in types else ("Follow-up" if "Follow-up" in types else types[0])
    owner = db.scalar(select(CrmOpportunity.owner_id).where(CrmOpportunity.contact_id == contact.id))
    t = CrmTask(contact_id=contact.id, title=title[:300], task_type=task_type, description=description,
                assignee_id=owner, timezone=tasks.default_timezone(db), due_at=now + AUTO_DUE)
    db.add(t)
    db.flush()
    log_activity(db, contact.id, "task_created", f"Task created automatically: {t.title}", None, task_id=str(t.id),
                 task_type=t.task_type, due_at=t.due_at.isoformat(), auto=True)
    return t


def on_signal(db: Session, contact: Contact, kind: str, detail: str | None, at: datetime,
              now: datetime | None = None, **data) -> None:
    """A prospect just did something worth acting on. Old signals and closed prospects only show on Today."""
    now = now or utcnow()
    _, label, ending, task_type, bell = SIGNALS[kind]
    if at < now - FRESH or not ending:
        return
    if kind != "callback" and contact.lead_status in CLOSED:
        return
    who = name_of(contact)
    if bell:
        title = f"{who}: {label}" if kind != "reply" else f"{who} replied"
        body = " · ".join(p for p in ((detail or "")[:200] if kind == "reply" else detail, contact.company_name) if p)
        _bell(db, contact, bell, title, body or contact.email, at,
              {"tab": "engagement" if kind != "reply" else "activity", **data})
    number = phones(db, [contact.id]).get(contact.id)
    phone = f" · {number}" if number and task_type == "Call" else ""
    verb = "Email" if task_type == "Email" else "Call"
    ensure_task(db, contact, f"{verb} {who}: {ending}", task_type,
                f"{label}{(': ' + detail) if detail and kind != 'reply' else ''}{phone}\n"
                f"{('Their reply: ' + detail[:500]) if detail and kind == 'reply' else ''}".strip(), now)


REPLY_TASK_ENDING = SIGNALS["reply"][2]


def complete_reply_tasks(db: Session, contact_id: uuid.UUID, user: User | None) -> None:
    """They were answered by email: the automatic "answer their reply" tasks are done."""
    for t in db.scalars(select(CrmTask).where(
            CrmTask.contact_id == contact_id, CrmTask.completed_at.is_(None), CrmTask.created_by_id.is_(None),
            CrmTask.title.like(f"%: {REPLY_TASK_ENDING}"))):
        tasks.set_completed(db, t, True, user)


# --- logging what happened ----------------------------------------------------------------------------

class OutcomeError(ValueError):
    pass


def _end_of_today(db: Session, now: datetime) -> datetime:
    from app.services.scheduling import start_of_local_day

    return start_of_local_day(now, tasks.default_timezone(db)) + timedelta(days=1)


def log_outcome(db: Session, contact: Contact, outcome: str, user: User, *, note: str | None = None,
                days: int | None = None, now: datetime | None = None) -> dict:
    """Record what happened with a prospect: closes what was due, plans the next try, moves the stage when it's clear."""
    from app.services import campaigns as campaign_service
    from app.services.scheduling import add_delay

    if outcome not in OUTCOMES:
        raise OutcomeError("Unknown outcome")
    now = now or utcnow()
    summary, retry, next_type = OUTCOMES[outcome]
    if outcome == "snooze":
        if not days or not 1 <= days <= 30:
            raise OutcomeError("Snooze for 1 to 30 days")
        retry = days
    done = list(db.scalars(select(CrmTask).where(
        CrmTask.contact_id == contact.id, CrmTask.completed_at.is_(None),
        or_(CrmTask.due_at.is_(None), CrmTask.due_at < _end_of_today(db, now)))))
    for t in done:
        tasks.set_completed(db, t, True, user)

    next_task = None
    if retry:
        tz = tasks.default_timezone(db)
        due = add_delay(now, retry, business_days=outcome != "snooze", tz_name=tz, sending_days={0, 1, 2, 3, 4})
        local = due.astimezone(ZoneInfo(tz))
        verb = {"no_answer": "Try {} again", "voicemail": "Try {} again", "emailed": "Follow up with {}"}.get(
            outcome, "Follow up with {}")
        types = tasks.task_types(db)
        next_task = tasks.create(db, contact, {
            "title": verb.format(name_of(contact)), "task_type": next_type if next_type in types else types[0],
            "due_date": local.date().isoformat(), "due_time": "10:00",
            "description": f"{summary} on {now.astimezone(ZoneInfo(tz)):%a %b %d}" + (f": {note}" if note else ""),
        }, user)
    if outcome == "snooze":
        summary = f"Snoozed until {next_task.due_at.astimezone(ZoneInfo(next_task.timezone)):%a %b %d}"
    elif outcome == "booked":
        if contact.lead_status not in CLOSED and contact.lead_status not in ("meeting_scheduled", "proposal_sent"):
            set_lead_status(db, contact, "meeting_scheduled", user, reason="follow_up")
        campaign_service.stop_contact_everywhere(db, contact.id, "meeting_booked", "stopped")
    elif outcome == "not_interested":
        set_lead_status(db, contact, "not_interested", user, reason="follow_up")
        campaign_service.stop_contact_everywhere(db, contact.id, "not_interested", "stopped")
    log_activity(db, contact.id, "follow_up", summary + (f": {note}" if note else ""), user, outcome=outcome,
                 next_task_id=str(next_task.id) if next_task else None)
    db.flush()
    return {"completed_tasks": len(done), "next_task_due": next_task.due_at.isoformat() if next_task else None,
            "summary": summary}


# --- the Today list -----------------------------------------------------------------------------------

def _latest(db: Session, stmt) -> dict[uuid.UUID, datetime]:
    return {cid: at for cid, at in db.execute(stmt) if cid}


def today(db: Session, user: User, *, mine: bool = False, now: datetime | None = None) -> dict:
    now = now or utcnow()
    since, end_of_today = now - WINDOW, _end_of_today(db, now)
    rows: dict[uuid.UUID, dict] = {}

    def row(cid: uuid.UUID) -> dict:
        return rows.setdefault(cid, {"contact_id": cid, "rank": 99, "reasons": [], "task": None,
                                     "conversation_id": None, "last_at": None})

    def reason(cid: uuid.UUID, kind: str, rank: int, label: str, at: datetime | None, detail: str | None = None) -> dict:
        r = row(cid)
        r["rank"] = min(r["rank"], rank)
        r["reasons"].append({"kind": kind, "rank": rank, "label": label, "detail": detail,
                             "at": at.isoformat() if at else None})
        if at and (r["last_at"] is None or at > r["last_at"]):
            r["last_at"] = at
        return r

    # when someone last acted on each prospect: an outcome, a completed task or an email sent by hand
    handled = _latest(db, select(CrmActivity.contact_id, func.max(CrmActivity.created_at)).where(
        CrmActivity.type.in_(HANDLED_ACTIVITIES), CrmActivity.created_at >= since).group_by(CrmActivity.contact_id))
    for cid, at in _latest(db, select(SentMessage.contact_id, func.max(SentMessage.sent_at)).where(
            SentMessage.sent_by_user_id.is_not(None), SentMessage.kind == "manual_reply", SentMessage.sent_at >= since)
            .group_by(SentMessage.contact_id)).items():
        handled[cid] = max(handled.get(cid, at), at)

    for cid, typ, summary, at, data in db.execute(
            select(CrmActivity.contact_id, CrmActivity.type, CrmActivity.summary, CrmActivity.created_at,
                   CrmActivity.data)
            .where(CrmActivity.type.in_(ACTIVITY_SIGNAL), CrmActivity.created_at >= since)
            .order_by(CrmActivity.created_at.desc())):
        data = data or {}
        if typ == "reply" and data.get("intent") == "negative":
            continue
        if handled.get(cid) and handled[cid] >= at:
            continue
        kind = ACTIVITY_SIGNAL[typ]
        if any(x["kind"] == kind for x in rows.get(cid, {}).get("reasons", [])):
            continue  # the newest of each kind is enough
        rank, label = SIGNALS[kind][0], SIGNALS[kind][1]
        r = reason(cid, kind, rank, label if typ != "site_contact_tap" else summary,
                   at, summary if typ in ("reply", "site_application_completed", "site_video_watched") else None)
        if typ == "reply" and data.get("conversation_id") and not r["conversation_id"]:
            r["conversation_id"] = data["conversation_id"]

    task_q = select(CrmTask).where(CrmTask.completed_at.is_(None), CrmTask.due_at < end_of_today)
    if mine:
        task_q = task_q.where(or_(CrmTask.assignee_id == user.id, CrmTask.assignee_id.is_(None)))
    for t in db.scalars(task_q.order_by(CrmTask.due_at)):
        overdue = t.due_at < now
        r = reason(t.contact_id, "task_overdue" if overdue else "task_today",
                   RANK_OVERDUE_TASK if overdue else RANK_TASK_TODAY, f"{'Overdue' if overdue else 'Due today'}: {t.title}",
                   t.due_at)
        if r["task"] is None:
            r["task"] = {"id": str(t.id), "title": t.title, "task_type": t.task_type,
                         "due_at": t.due_at.isoformat(), "overdue": overdue}

    open_task = select(CrmTask.id).where(CrmTask.contact_id == CrmOpportunity.contact_id,
                                         CrmTask.completed_at.is_(None)).exists()
    stalled = (select(CrmOpportunity.contact_id, CrmOpportunity.last_edited_at, CrmOpportunity.created_at)
               .join(Contact, Contact.id == CrmOpportunity.contact_id)
               .where(CrmOpportunity.on_board.is_(True), CrmOpportunity.status == "open", ~open_task,
                      Contact.deleted_at.is_(None), Contact.lead_status.not_in(CLOSED)))
    if mine:
        stalled = stalled.where(or_(CrmOpportunity.owner_id == user.id, CrmOpportunity.owner_id.is_(None)))
    for cid, edited, created in db.execute(stalled.limit(200)):
        if cid not in rows:
            reason(cid, "no_next_step", RANK_NO_NEXT_STEP, "Open opportunity with no next step planned", edited or created)

    if not rows:
        return {"items": [], "counts": {}}
    contacts = {c.id: c for c in db.scalars(select(Contact).where(Contact.id.in_(rows), Contact.deleted_at.is_(None)))}
    opps = {o.contact_id: o for o in db.scalars(select(CrmOpportunity).where(CrmOpportunity.contact_id.in_(rows)))}
    owners = {u.id: u.display_name for u in db.scalars(select(User).where(
        User.id.in_({o.owner_id for o in opps.values() if o.owner_id})))}
    stages = {s.id: (s.name, s.color) for s in db.scalars(select(PipelineStage))}
    numbers = phones(db, list(rows))

    items = []
    for cid, r in rows.items():
        c = contacts.get(cid)
        if c is None:
            continue
        o = opps.get(cid)
        if mine and o and o.owner_id not in (None, user.id) and r["task"] is None:
            continue
        if c.lead_status in CLOSED and not any(x["kind"] in ("callback", "task_overdue", "task_today") for x in r["reasons"]):
            continue
        stage = stages.get(o.stage_id) if o and o.stage_id else None
        r["reasons"].sort(key=lambda x: x["rank"])
        items.append({
            "contact_id": str(cid), "name": name_of(c), "company_name": c.company_name, "email": c.email,
            "phone": numbers.get(cid), "state": c.state, "lead_status": c.lead_status,
            "stage": {"name": stage[0], "color": stage[1]} if stage else None,
            "owner": owners.get(o.owner_id) if o and o.owner_id else None, "on_board": bool(o and o.on_board),
            "rank": r["rank"], "top": r["reasons"][0]["kind"], "reasons": r["reasons"], "task": r["task"],
            "conversation_id": r["conversation_id"], "last_at": r["last_at"].isoformat() if r["last_at"] else None,
        })
    # most urgent first; within a rank, the newest signal first (tasks: the earliest due first)
    items.sort(key=lambda i: (i["rank"], -(datetime.fromisoformat(i["last_at"]).timestamp() if i["last_at"] else 0)
                              if i["rank"] not in (RANK_OVERDUE_TASK, RANK_TASK_TODAY)
                              else datetime.fromisoformat(i["task"]["due_at"]).timestamp()))
    counts: dict[str, int] = {}
    for i in items:
        counts[group_of(i["top"])] = counts.get(group_of(i["top"]), 0) + 1
    return {"items": items, "counts": counts}


def group_of(kind: str) -> str:
    """The Today page's filter an item falls under."""
    if kind == "callback":
        return "callbacks"
    if kind == "reply":
        return "replies"
    if kind in ("task_overdue", "task_today"):
        return "tasks"
    if kind == "no_next_step":
        return "no_next_step"
    return "hot"
