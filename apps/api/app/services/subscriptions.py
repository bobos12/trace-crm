"""Website subscriptions: paying customers trace-studio.tech reports (spec: docs/04-website-subscriptions-webhook.md).

The website's payment backend posts one JSON event per payment-provider event, server to server, to
``POST /api/subscriptions/webhook`` with ``Authorization: Bearer <SUBSCRIPTION_WEBHOOK_SECRET>``.

* The person is matched by email (an existing prospect is reused, blank fields filled in; otherwise one is created).
* Each subscription is identified by ``provider`` + ``subscription.id``; ``event_id`` makes retries harmless.
* Events can arrive out of order: the subscription's state (status, plan, dates) only follows events at least as
  new as the last one applied; payments are always counted, once each.
* A new subscriber becomes a client (lead status Won), every campaign stops emailing them, and admins (plus the
  person's opportunity owner) get a bell notice. Failed payments and cancellations notify the same people.

Subscriptions live in their own tab and never put anyone on the Opportunities board.
"""

import json
import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator
from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models import Contact, CrmOpportunity, Notification, Subscription, SubscriptionEvent, User
from app.models.base import utcnow
from app.services import campaigns as campaign_service
from app.services.contacts import apply_fields, find_active_contact, log_activity, make_client
from app.services.normalize import InvalidEmail, normalize_email

logger = logging.getLogger("app.subscriptions")

ENDPOINT_PATH = "/api/subscriptions/webhook"
MAX_BODY = 64 * 1024
EVENT_TYPES = ("subscription.created", "subscription.updated", "subscription.canceled", "payment.succeeded",
               "payment.failed")
# provider statuses → ours (Stripe's names, plus common spellings)
STATUS_MAP = {
    "active": "active", "trialing": "trialing", "trial": "trialing",
    "past_due": "past_due", "unpaid": "past_due", "incomplete": "past_due",
    "paused": "paused",
    "canceled": "canceled", "cancelled": "canceled", "incomplete_expired": "canceled", "ended": "canceled",
    "expired": "canceled",
}
INTERVALS = {"day": "day", "daily": "day", "week": "week", "weekly": "week", "month": "month", "monthly": "month",
             "year": "year", "yearly": "year", "annual": "year", "one_time": "one_time", "once": "one_time"}
LIVE_STATUSES = ("active", "trialing", "past_due")
STATUS_LABELS = {"active": "Active", "trialing": "Trial", "past_due": "Past due", "paused": "Paused", "canceled": "Canceled"}


class Rejected(ValueError):
    pass


class _In(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)


class CustomerIn(_In):
    email: str = Field(min_length=3, max_length=320)
    id: str | None = Field(default=None, max_length=200)
    first_name: str | None = Field(default=None, max_length=120)
    last_name: str | None = Field(default=None, max_length=120)
    name: str | None = Field(default=None, max_length=240)
    phone: str | None = Field(default=None, max_length=60)
    company_name: str | None = Field(default=None, max_length=300)
    website: str | None = Field(default=None, max_length=500)


class SubscriptionIn(_In):
    id: str = Field(min_length=1, max_length=200)
    plan: str | None = Field(default=None, max_length=200)
    amount_cents: int | None = Field(default=None, ge=0, le=10**12)
    currency: str | None = Field(default=None, min_length=3, max_length=3)
    interval: str | None = Field(default=None, max_length=20)
    status: str | None = Field(default=None, max_length=30)
    started_at: datetime | None = None
    current_period_end: datetime | None = None
    cancel_at_period_end: bool | None = None
    canceled_at: datetime | None = None

    @field_validator("interval")
    @classmethod
    def _interval(cls, v):
        if v is None:
            return v
        if v.lower() not in INTERVALS:
            raise ValueError(f"interval must be one of {', '.join(sorted(set(INTERVALS.values())))}")
        return INTERVALS[v.lower()]

    @field_validator("status")
    @classmethod
    def _status(cls, v):
        if v is None:
            return v
        if v.lower() not in STATUS_MAP:
            raise ValueError(f"unknown status {v!r}")
        return STATUS_MAP[v.lower()]


class PaymentIn(_In):
    amount_cents: int = Field(ge=0, le=10**12)
    paid_at: datetime | None = None
    failure_reason: str | None = Field(default=None, max_length=300)


class EventIn(_In):
    event_id: str = Field(min_length=1, max_length=200)
    type: Literal[EVENT_TYPES]  # type: ignore[valid-type]
    occurred_at: datetime
    provider: str = Field(default="stripe", min_length=1, max_length=40)
    test: bool = False
    backfill: bool = False  # a one-off import of past events: everything applies except the bell notifications
    customer: CustomerIn
    subscription: SubscriptionIn
    payment: PaymentIn | None = None

    @field_validator("occurred_at")
    @classmethod
    def _aware(cls, v: datetime):
        return v if v.tzinfo else v.replace(tzinfo=UTC)


def parse(body: bytes) -> EventIn:
    if len(body) > MAX_BODY:
        raise Rejected("body too large")
    try:
        raw = json.loads(body)
    except ValueError as exc:
        raise Rejected("body is not JSON") from exc
    if not isinstance(raw, dict):
        raise Rejected("body must be a JSON object")
    try:
        ev = EventIn.model_validate(raw)
    except ValidationError as exc:
        first = exc.errors()[0]
        where = ".".join(str(p) for p in first["loc"])
        raise Rejected(f"{where}: {first['msg']}") from exc
    try:
        ev.customer.email = normalize_email(ev.customer.email)
    except InvalidEmail as exc:
        raise Rejected(f"customer.email: {exc}") from exc
    if ev.type.startswith("payment.") and ev.payment is None:
        raise Rejected(f"payment is required for {ev.type}")
    ev.provider = ev.provider.lower()
    return ev


# --- ingest -----------------------------------------------------------------------------------------

def _aware(v: datetime | None) -> datetime | None:
    return v.replace(tzinfo=UTC) if v is not None and v.tzinfo is None else v


def _money(cents: int | None, currency: str = "usd") -> str:
    if cents is None:
        return ""
    sym = "$" if currency.lower() == "usd" else f"{currency.upper()} "
    return f"{sym}{cents / 100:,.2f}".replace(".00", "")


def price_label(s: Subscription) -> str:
    if s.amount_cents is None:
        return ""
    per = {"day": "/day", "week": "/wk", "month": "/mo", "year": "/yr"}.get(s.interval or "", "")
    return _money(s.amount_cents, s.currency) + per


def _contact(db: Session, c: CustomerIn) -> tuple[Contact, bool]:
    fields = {"first_name": c.first_name, "last_name": c.last_name, "phone": c.phone, "company_name": c.company_name,
              "website": c.website}
    if c.name and not (c.first_name or c.last_name):
        first, _, last = c.name.partition(" ")
        fields["first_name"], fields["last_name"] = first, last.strip() or None
    fields = {k: v for k, v in fields.items() if v}
    contact = find_active_contact(db, c.email)
    if contact is None:
        contact = Contact(email=c.email, source="website_subscription")
        db.add(contact)
        apply_fields(db, contact, fields, link_company=True)
        db.flush()
        log_activity(db, contact.id, "created", "Created from a website subscription")
        return contact, True
    blanks = {k: v for k, v in fields.items() if not getattr(contact, k, None)}
    if blanks:
        apply_fields(db, contact, blanks, link_company=True)
    return contact, False


def _recipients(db: Session, contact: Contact) -> set[uuid.UUID]:
    users = set(db.scalars(select(User.id).where(User.role == "admin", User.is_active.is_(True), User.deleted_at.is_(None))))
    owner = db.scalar(select(CrmOpportunity.owner_id).where(CrmOpportunity.contact_id == contact.id))
    if owner and db.scalar(select(User.id).where(User.id == owner, User.is_active.is_(True), User.deleted_at.is_(None))):
        users.add(owner)
    return users


def _who(contact: Contact) -> str:
    return " ".join(p for p in (contact.first_name, contact.last_name) if p) or contact.email


def _notify(db: Session, contact: Contact, sub: Subscription, title: str, at: datetime) -> None:
    body = " · ".join(p for p in (contact.company_name, sub.plan_name, price_label(sub)) if p) or contact.email
    for uid in _recipients(db, contact):
        db.add(Notification(user_id=uid, kind="subscription", title=title[:300], body=body, contact_id=contact.id,
                            fire_at=at, data={"subscription_id": str(sub.id)}))


def _became_customer(db: Session, contact: Contact) -> None:
    """A paying customer: never cold-emailed again, and counted as won."""
    stopped = campaign_service.stop_contact_everywhere(db, contact.id, "subscribed")
    make_client(db, contact)
    if contact.lead_status != "won":
        old, contact.lead_status = contact.lead_status, "won"
        log_activity(db, contact.id, "stage_change", "Lead status: Won (subscribed on the website)", old=old, new="won",
                     reason="website_subscription")
    if stopped:
        log_activity(db, contact.id, "campaigns_stopped",
                     f"Stopped {stopped} campaign{'s' if stopped != 1 else ''}: subscribed on the website")


def ingest(db: Session, ev: EventIn) -> dict:
    """Apply one event. Returns {"duplicate": bool, "subscription_id", "contact_id", "created"}."""
    known = db.scalar(select(SubscriptionEvent).where(SubscriptionEvent.event_id == ev.event_id))
    if known is not None:
        sub = db.get(Subscription, known.subscription_id)
        return {"duplicate": True, "subscription_id": str(known.subscription_id),
                "contact_id": str(sub.contact_id) if sub else None, "created": False}

    s_in, now = ev.subscription, utcnow()
    sub = db.scalar(select(Subscription).where(Subscription.provider == ev.provider,
                                               Subscription.external_id == s_in.id).with_for_update())
    contact, new_contact = _contact(db, ev.customer)
    created = sub is None
    if created:
        sub = Subscription(contact_id=contact.id, provider=ev.provider, external_id=s_in.id, status="active",
                           started_at=_aware(s_in.started_at) or ev.occurred_at, paid_total_cents=0)
        db.add(sub)
    elif sub.contact_id != contact.id:
        # the customer changed their email at the provider: keep the subscription on its person, update nothing else
        logger.info("subscription %s reported with a different email; kept on its original prospect", sub.id)
        contact = db.get(Contact, sub.contact_id) or contact

    old_status = sub.status
    fresh = sub.last_event_at is None or ev.occurred_at >= sub.last_event_at
    if fresh:
        if ev.customer.id:
            sub.customer_ref = ev.customer.id
        if s_in.plan is not None:
            sub.plan_name = s_in.plan
        if s_in.amount_cents is not None:
            sub.amount_cents = s_in.amount_cents
        if s_in.currency:
            sub.currency = s_in.currency.lower()
        if s_in.interval:
            sub.interval = s_in.interval
        if s_in.started_at and not created:
            sub.started_at = _aware(s_in.started_at)
        if s_in.current_period_end is not None:
            sub.current_period_end = _aware(s_in.current_period_end)
        if s_in.cancel_at_period_end is not None:
            sub.cancel_at_period_end = s_in.cancel_at_period_end
        status = s_in.status
        if status is None:
            status = {"subscription.canceled": "canceled", "payment.failed": "past_due"}.get(ev.type)
            if ev.type == "payment.succeeded" and sub.status in ("past_due", "canceled") and not created:
                status = "active"
        if status:
            sub.status = status
        if sub.status == "canceled":
            sub.canceled_at = _aware(s_in.canceled_at) or sub.canceled_at or ev.occurred_at
        elif sub.canceled_at and old_status == "canceled":
            sub.canceled_at = None  # reactivated
        sub.last_event_at = ev.occurred_at

    amount = None
    if ev.type == "payment.succeeded" and ev.payment is not None:
        amount = ev.payment.amount_cents
        paid_at = _aware(ev.payment.paid_at) or ev.occurred_at
        sub.paid_total_cents = (sub.paid_total_cents or 0) + amount
        if sub.last_payment_at is None or paid_at >= sub.last_payment_at:
            sub.last_payment_at, sub.last_payment_cents = paid_at, amount
    elif ev.type == "payment.failed" and ev.payment is not None:
        amount = ev.payment.amount_cents
    db.flush()

    data = {"subscription": s_in.model_dump(mode="json", exclude_none=True)}
    if ev.payment is not None:
        data["payment"] = ev.payment.model_dump(mode="json", exclude_none=True)
    db.add(SubscriptionEvent(event_id=ev.event_id, subscription_id=sub.id, type=ev.type, occurred_at=ev.occurred_at,
                             amount_cents=amount, data=data))

    # history on the person, and the team's bell (not for a backfill of past events)
    def notify(title: str) -> None:
        if not ev.backfill:
            _notify(db, contact, sub, title, ev.occurred_at)

    label = " · ".join(p for p in (sub.plan_name, price_label(sub)) if p)
    if created:
        log_activity(db, contact.id, "subscription_started", f"Subscribed on the website{': ' + label if label else ''}",
                     subscription_id=str(sub.id))
        _became_customer(db, contact)
        notify(f"New subscriber: {_who(contact)}")
    if ev.type == "payment.succeeded":
        log_activity(db, contact.id, "subscription_payment", f"Payment received: {_money(amount, sub.currency)}",
                     subscription_id=str(sub.id))
    elif ev.type == "payment.failed":
        reason = ev.payment.failure_reason if ev.payment else None
        log_activity(db, contact.id, "subscription_payment_failed",
                     f"Payment failed: {_money(amount, sub.currency)}{f' ({reason})' if reason else ''}",
                     subscription_id=str(sub.id))
        notify(f"Payment failed: {_who(contact)}")
    if not created and sub.status != old_status:
        log_activity(db, contact.id, "subscription_status",
                     f"Subscription {STATUS_LABELS[old_status]} → {STATUS_LABELS[sub.status]}",
                     subscription_id=str(sub.id), old=old_status, new=sub.status)
        if sub.status == "canceled":
            notify(f"Subscription canceled: {_who(contact)}")
        elif old_status == "canceled":
            _became_customer(db, contact)
    contact.updated_at = now
    db.flush()
    return {"duplicate": False, "subscription_id": str(sub.id), "contact_id": str(contact.id), "created": created,
            "new_prospect": new_contact}


# --- signed-in views --------------------------------------------------------------------------------

def monthly_cents(s: Subscription) -> int:
    """What a live subscription is worth per month (one-time payments count as 0)."""
    if s.amount_cents is None or s.status not in LIVE_STATUSES or s.status == "trialing":
        return 0
    factor = {"day": 365 / 12, "week": 52 / 12, "month": 1, "year": 1 / 12}.get(s.interval or "month", 0)
    return round(s.amount_cents * factor)


def _mrr_expr():
    factor = case((Subscription.interval == "day", 365 / 12.0), (Subscription.interval == "week", 52 / 12.0),
                  (Subscription.interval == "year", 1 / 12.0), (Subscription.interval == "one_time", 0.0), else_=1.0)
    return func.coalesce(func.sum(func.coalesce(Subscription.amount_cents, 0) * factor), 0)


def summary(db: Session) -> dict:
    counts = dict(db.execute(select(Subscription.status, func.count()).group_by(Subscription.status)).all())
    mrr = db.scalar(select(_mrr_expr()).where(Subscription.status.in_(("active", "past_due")))) or 0
    month_ago = utcnow() - timedelta(days=30)
    new_30 = db.scalar(select(func.count()).select_from(Subscription).where(Subscription.started_at >= month_ago)) or 0
    canceled_30 = db.scalar(select(func.count()).select_from(Subscription).where(
        Subscription.status == "canceled", Subscription.canceled_at >= month_ago)) or 0
    return {"counts": {k: counts.get(k, 0) for k in STATUS_LABELS}, "total": sum(counts.values()),
            "mrr_cents": int(round(float(mrr))), "new_30d": new_30, "canceled_30d": canceled_30}


STATUS_FILTERS = {"live": LIVE_STATUSES, "active": ("active", "trialing"), "past_due": ("past_due",),
                  "canceled": ("canceled",), "paused": ("paused",)}
SORTS = ("started", "name", "amount", "status", "renews", "last_payment")


def listing(db: Session, status: str | None, q: str | None, sort: str = "started", desc: bool = True,
            page: int = 1, page_size: int = 50) -> dict:
    stmt = select(Subscription, Contact).join(Contact, Contact.id == Subscription.contact_id).where(
        Contact.deleted_at.is_(None))
    if status in STATUS_FILTERS:
        stmt = stmt.where(Subscription.status.in_(STATUS_FILTERS[status]))
    if q and q.strip():
        like = f"%{q.strip().lower()}%"
        stmt = stmt.where(or_(func.lower(Contact.email).like(like), func.lower(Contact.company_name).like(like),
                              func.lower(func.concat_ws(" ", Contact.first_name, Contact.last_name)).like(like),
                              func.lower(Subscription.plan_name).like(like), func.lower(Contact.phone).like(like)))
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    key = {
        "started": Subscription.started_at,
        "name": func.lower(func.coalesce(func.nullif(func.concat_ws(" ", Contact.first_name, Contact.last_name), ""),
                                         Contact.email)),
        "amount": Subscription.amount_cents,
        "status": Subscription.status,
        "renews": Subscription.current_period_end,
        "last_payment": Subscription.last_payment_at,
    }[sort if sort in SORTS else "started"]
    order = key.desc().nulls_last() if desc else key.asc().nulls_last()
    rows = db.execute(stmt.order_by(order, Subscription.id).offset((page - 1) * page_size).limit(page_size)).all()
    return {"items": [row_out(s, c) for s, c in rows], "total": total, "page": page, "page_size": page_size}


def _iso(v: datetime | None) -> str | None:
    return v.isoformat() if v else None


def row_out(s: Subscription, c: Contact) -> dict:
    return {
        "id": str(s.id), "contact_id": str(c.id), "first_name": c.first_name, "last_name": c.last_name,
        "email": c.email, "phone": c.phone, "company_name": c.company_name,
        "provider": s.provider, "external_id": s.external_id, "plan_name": s.plan_name,
        "amount_cents": s.amount_cents, "currency": s.currency, "interval": s.interval, "status": s.status,
        "monthly_cents": monthly_cents(s), "started_at": _iso(s.started_at),
        "current_period_end": _iso(s.current_period_end), "cancel_at_period_end": s.cancel_at_period_end,
        "canceled_at": _iso(s.canceled_at), "last_payment_at": _iso(s.last_payment_at),
        "last_payment_cents": s.last_payment_cents, "paid_total_cents": s.paid_total_cents or 0,
        "last_event_at": _iso(s.last_event_at),
    }


def detail(db: Session, s: Subscription) -> dict:
    c = db.get(Contact, s.contact_id)
    events = db.scalars(select(SubscriptionEvent).where(SubscriptionEvent.subscription_id == s.id)
                        .order_by(SubscriptionEvent.occurred_at.desc()).limit(200))
    others = db.scalars(select(Subscription).where(Subscription.contact_id == s.contact_id, Subscription.id != s.id)
                        .order_by(Subscription.started_at.desc()))
    return {
        **row_out(s, c), "customer_ref": s.customer_ref, "website": c.website,
        "events": [{"id": str(e.id), "type": e.type, "occurred_at": e.occurred_at.isoformat(),
                    "amount_cents": e.amount_cents,
                    "failure_reason": (e.data or {}).get("payment", {}).get("failure_reason")} for e in events],
        "other_subscriptions": [{"id": str(o.id), "plan_name": o.plan_name, "status": o.status,
                                 "started_at": _iso(o.started_at)} for o in others],
    }


def endpoint_url() -> str:
    s = get_settings()
    return f"{(s.tracking_base_url or s.public_url).rstrip('/')}{ENDPOINT_PATH}"


def status(db: Session, *, include_secret: bool) -> dict:
    s = get_settings()
    last = db.scalar(select(func.max(SubscriptionEvent.received_at)))
    return {"endpoint": endpoint_url(), "configured": bool(s.subscription_webhook_secret),
            "secret": s.subscription_webhook_secret if include_secret else None,
            "last_received_at": _iso(last), "events": db.scalar(select(func.count(SubscriptionEvent.id))) or 0}
