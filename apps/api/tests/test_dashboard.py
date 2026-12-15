from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from app.models import EmailEvent
from app.models.base import utcnow

NY = ZoneInfo("America/New_York")


def test_dashboard_buckets_events_by_local_day(client, db):
    # 23:30 yesterday in New York is already "today" in UTC: it must land on yesterday's local bar.
    today = utcnow().astimezone(NY).date()
    yesterday = today - timedelta(days=1)
    late = datetime.combine(yesterday, time(23, 30), tzinfo=NY)
    db.add_all([
        EmailEvent(type="accepted", data={}, occurred_at=late),
        EmailEvent(type="accepted", data={}, occurred_at=late),
        EmailEvent(type="replied", data={}, occurred_at=late),
    ])
    db.commit()

    r = client.get("/api/dashboard")
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["timezone"] == "America/New_York"
    volume = {row["date"]: row for row in d["daily_volume"]}
    assert len(d["daily_volume"]) == 30 and d["daily_volume"][-1]["date"] == today.isoformat()
    assert volume[yesterday.isoformat()]["accepted"] == 2
    assert volume[today.isoformat()]["accepted"] == 0
    replies = {row["date"]: row for row in d["reply_trend"]}
    assert replies[yesterday.isoformat()]["replied"] == 1
    assert d["kpis"]["reply_rate_30d"] == 50.0


def test_upcoming_sends_skip_steps_that_cannot_send_yet(client, db, compliance):
    """A prospect waiting on a draft follow-up keeps its old next_send_at (the sender skips them). That old date
    is not an upcoming send; a follow-up held until a later "not before" date shows that date instead."""
    from sqlalchemy import select

    from app.models import CampaignContact, SequenceStep
    from app.services import sending
    from tests.test_sending import make_contacts, setup_campaign, setup_mailbox

    mid = setup_mailbox(client, db)
    [contact_id] = make_contacts(client, "owner@acmebail.com")
    cid = setup_campaign(client, mid, [contact_id])
    assert sending.send_due() == {"sent": 1}

    stale = utcnow() - timedelta(days=6)
    db.execute(CampaignContact.__table__.update().values(next_send_at=stale))
    db.execute(SequenceStep.__table__.update().where(SequenceStep.position == 2).values(status="draft"))
    db.commit()
    assert sending.send_due() == {}  # the sender skips them...
    assert client.get("/api/dashboard").json()["upcoming"] == []  # ...so it isn't an upcoming send

    later = utcnow() + timedelta(days=3)
    db.execute(SequenceStep.__table__.update().where(SequenceStep.position == 2).values(status="active", send_at=later))
    db.commit()
    [u] = client.get("/api/dashboard").json()["upcoming"]
    assert u["step"] == 2 and not u["overdue"] and not u["due_now"]
    assert abs(datetime.fromisoformat(u["at"]) - later) < timedelta(seconds=1)
    assert db.scalar(select(CampaignContact.next_send_at)) == stale  # nothing about the prospect changed

    stats = client.get(f"/api/campaigns/{cid}").json()["stats"]
    assert stats["sent_by_step"] == {"1": 1}

    # due a little while ago: waiting for the sender's next run, not overdue; due over a day ago: overdue
    db.execute(SequenceStep.__table__.update().where(SequenceStep.position == 2).values(send_at=None))
    db.execute(CampaignContact.__table__.update().values(next_send_at=utcnow() - timedelta(minutes=50)))
    db.commit()
    [u] = client.get("/api/dashboard").json()["upcoming"]
    assert u["due_now"] and not u["overdue"]
    db.execute(CampaignContact.__table__.update().values(next_send_at=utcnow() - timedelta(days=2)))
    db.commit()
    [u] = client.get("/api/dashboard").json()["upcoming"]
    assert u["due_now"] and u["overdue"]
