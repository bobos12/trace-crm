"""Website subscriptions: payment events trace-studio.tech posts to POST /api/subscriptions/webhook
(spec: docs/04-website-subscriptions-webhook.md), and the Opportunities → Subscriptions tab that lists them."""

import copy
import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.core.config import get_settings
from app.models import Contact, CrmActivity, CrmOpportunity, Notification, Subscription, SubscriptionEvent

SECRET = "test-subscription-secret-0123456789-abcdefghijklmnop"
URL = "/api/subscriptions/webhook"

# the spec's sample, exactly as written in the doc
SAMPLE = {
    "event_id": "evt_1QfX2b",
    "type": "subscription.created",
    "occurred_at": "2026-12-05T15:04:05Z",
    "provider": "stripe",
    "customer": {"id": "cus_R2x", "email": "Pat.Owner@Gmail.com", "first_name": "Pat", "last_name": "Owner",
                 "phone": "7015552368", "company_name": "Owner Bail Bonds"},
    "subscription": {"id": "sub_9Kq", "plan": "Pro", "amount_cents": 29900, "currency": "usd", "interval": "month",
                     "status": "active", "started_at": "2026-12-05T15:04:00Z",
                     "current_period_end": "2027-01-05T15:04:00Z"},
}


@pytest.fixture
def site(app, monkeypatch):
    monkeypatch.setenv("SUBSCRIPTION_WEBHOOK_SECRET", SECRET)
    get_settings.cache_clear()
    yield TestClient(app)
    get_settings.cache_clear()


def post(site, payload, secret=SECRET):
    return site.post(URL, content=json.dumps(payload), headers={"Authorization": f"Bearer {secret}",
                                                                  "Content-Type": "application/json"})


def event(event_id, type_, at, **changes):
    e = copy.deepcopy(SAMPLE)
    e["event_id"], e["type"], e["occurred_at"] = event_id, type_, at
    for k, v in changes.items():
        e[k] = {**e.get(k, {}), **v} if isinstance(v, dict) else v
    return e


def test_off_until_the_secret_is_set_and_needs_the_secret(app, client, monkeypatch):
    monkeypatch.delenv("SUBSCRIPTION_WEBHOOK_SECRET", raising=False)
    get_settings.cache_clear()
    assert post(TestClient(app), SAMPLE).status_code == 503
    monkeypatch.setenv("SUBSCRIPTION_WEBHOOK_SECRET", SECRET)
    get_settings.cache_clear()
    assert post(TestClient(app), SAMPLE, secret="wrong" * 10).status_code == 401
    get_settings.cache_clear()


def test_a_new_subscriber_lands_in_the_tab_not_on_the_board(site, client, db):
    r = post(site, SAMPLE)
    assert r.status_code == 200, r.text
    assert r.json()["created"] is True and r.json()["new_prospect"] is True
    c = db.scalar(select(Contact).where(Contact.email == "pat.owner@gmail.com"))
    assert (c.first_name, c.last_name, c.company_name, c.lead_status, c.source) == (
        "Pat", "Owner", "Owner Bail Bonds", "won", "website_subscription")
    assert db.scalar(select(CrmOpportunity).where(CrmOpportunity.contact_id == c.id, CrmOpportunity.on_board)) is None
    # the bell tells the admin
    n = db.scalar(select(Notification).where(Notification.kind == "subscription"))
    assert n.title == "New subscriber: Pat Owner" and n.data["subscription_id"] == r.json()["subscription_id"]

    tab = client.get("/api/subscriptions").json()
    assert tab["total"] == 1 and tab["summary"]["mrr_cents"] == 29900 and tab["summary"]["counts"]["active"] == 1
    row = tab["items"][0]
    assert (row["plan_name"], row["amount_cents"], row["interval"], row["status"]) == ("Pro", 29900, "month", "active")
    board = client.get("/api/opportunities").json()
    assert sum(s["count"] for s in board["stages"]) == 0
    detail = client.get(f"/api/subscriptions/{row['id']}").json()
    assert detail["events"][0]["type"] == "subscription.created"
    # the shared prospect panel works for subscribers (tasks, notes, history)
    assert client.get(f"/api/opportunities/{row['contact_id']}/activity").status_code == 200


def test_retries_are_harmless(site, db):
    assert post(site, SAMPLE).json()["duplicate"] is False
    again = post(site, SAMPLE).json()
    assert again["duplicate"] is True
    assert db.scalar(select(func.count()).select_from(Subscription)) == 1
    assert db.scalar(select(func.count()).select_from(SubscriptionEvent)) == 1


def test_payments_failures_and_cancellation(site, client, db):
    post(site, SAMPLE)
    post(site, event("evt_pay1", "payment.succeeded", "2026-12-05T15:05:00Z", payment={"amount_cents": 29900}))
    post(site, event("evt_fail", "payment.failed", "2027-01-05T15:05:00Z",
                     subscription={"status": None}, payment={"amount_cents": 29900, "failure_reason": "card_declined"}))
    db.expire_all()
    s = db.scalar(select(Subscription))
    assert (s.status, s.paid_total_cents, s.last_payment_cents) == ("past_due", 29900, 29900)
    post(site, event("evt_pay2", "payment.succeeded", "2027-01-06T10:00:00Z",
                     subscription={"status": None}, payment={"amount_cents": 29900}))
    db.expire_all()
    assert (s.status, s.paid_total_cents) == ("active", 59800)
    post(site, event("evt_cancel", "subscription.canceled", "2027-02-01T00:00:00Z", subscription={"status": "canceled"}))
    db.expire_all()
    assert s.status == "canceled" and s.canceled_at is not None
    kinds = [n.title for n in db.scalars(select(Notification).where(Notification.kind == "subscription")
                                         .order_by(Notification.fire_at))]
    assert kinds == ["New subscriber: Pat Owner", "Payment failed: Pat Owner", "Subscription canceled: Pat Owner"]
    types = set(db.scalars(select(CrmActivity.type).where(CrmActivity.contact_id == s.contact_id)))
    assert {"subscription_started", "subscription_payment", "subscription_payment_failed", "subscription_status"} <= types
    tab = client.get("/api/subscriptions", params={"status": "canceled"}).json()
    assert tab["total"] == 1 and tab["summary"]["mrr_cents"] == 0


def test_an_older_event_arriving_late_does_not_undo_a_newer_one(site, db):
    post(site, event("evt_cancel", "subscription.canceled", "2027-02-01T00:00:00Z", subscription={"status": "canceled"}))
    post(site, event("evt_old", "subscription.updated", "2026-12-05T15:04:05Z", subscription={"status": "active"}))
    db.expire_all()
    assert db.scalar(select(Subscription.status)) == "canceled"


def test_an_existing_prospect_is_reused_and_stops_getting_campaigns(site, client, db):
    r = client.post("/api/contacts", json={"email": "pat.owner@gmail.com", "first_name": "Patricia"})
    assert r.status_code in (200, 201), r.text
    res = post(site, SAMPLE).json()
    assert res["new_prospect"] is False
    c = db.scalar(select(Contact).where(Contact.email == "pat.owner@gmail.com"))
    assert c.first_name == "Patricia"  # filled-in fields are never overwritten
    assert c.company_name == "Owner Bail Bonds"  # blank ones are filled
    assert db.scalar(select(func.count()).select_from(Contact)) == 1


def test_bad_events_are_rejected_with_the_reason(site):
    bad = copy.deepcopy(SAMPLE)
    del bad["customer"]["email"]
    r = post(site, bad)
    assert r.status_code == 422 and "customer.email" in r.json()["detail"]
    r = post(site, event("evt_x", "payment.succeeded", "2026-12-05T15:04:05Z"))
    assert r.status_code == 422 and "payment is required" in r.json()["detail"]
    r = post(site, {**SAMPLE, "type": "refund.created"})
    assert r.status_code == 422


def test_a_backfill_applies_everything_but_rings_no_bell(site, db):
    post(site, {**SAMPLE, "backfill": True})
    post(site, event("evt_old_fail", "payment.failed", "2026-12-06T00:00:00Z", backfill=True,
                     subscription={"status": None}, payment={"amount_cents": 29900}))
    post(site, event("evt_old_cancel", "subscription.canceled", "2026-12-07T00:00:00Z", backfill=True,
                     subscription={"status": "canceled"}))
    db.expire_all()
    assert db.scalar(select(Subscription.status)) == "canceled"
    assert db.scalar(select(Contact.lead_status).where(Contact.email == "pat.owner@gmail.com")) == "won"
    assert db.scalar(select(func.count()).select_from(SubscriptionEvent)) == 3
    assert db.scalar(select(func.count()).select_from(Notification).where(Notification.kind == "subscription")) == 0


def test_test_events_are_checked_but_not_stored(site, db):
    r = post(site, {**SAMPLE, "test": True})
    assert r.status_code == 200 and r.json() == {"ok": True, "test": True, "stored": False}
    assert db.scalar(select(func.count()).select_from(Subscription)) == 0


def test_admins_see_the_connection_and_can_remove_a_subscription(site, app, client, db):
    from tests.conftest import login, make_user

    sid = post(site, SAMPLE).json()["subscription_id"]
    conn = client.get("/api/subscriptions/connection").json()
    assert conn["configured"] and conn["secret"] == SECRET and conn["endpoint"].endswith(URL)
    make_user(email="member@trace.studio", role="member")
    member = login(app, email="member@trace.studio")
    assert member.get("/api/subscriptions/connection").json()["secret"] is None
    assert member.delete(f"/api/subscriptions/{sid}").status_code == 403
    assert client.delete(f"/api/subscriptions/{sid}").status_code == 200
    assert db.scalar(select(func.count()).select_from(Contact)) == 1  # the person stays
