"""One pass of the background engine. Celery beat runs these steps on their own schedules in production;
``python -m app.cli engine`` runs them in a single loop for local development."""

import logging
from datetime import timedelta

from app.core.db import SessionLocal
from app.core.logging import log
from app.services import campaigns as campaign_service
from app.services import daily_summary, inbound, reminders, sending, tracking

logger = logging.getLogger("app.engine")

SYNC_EVERY = timedelta(minutes=2)


def activate_scheduled() -> int:
    with SessionLocal() as db:
        n = campaign_service.activate_scheduled(db)
        db.commit()
        return n


def sync_audiences() -> int:
    """Running campaigns with a dynamic audience pick up newly matching prospects."""
    with SessionLocal() as db:
        n = campaign_service.sync_dynamic_audiences(db)
        db.commit()
        return n


def sync_due(force: bool = False) -> int:
    """Every due mailbox (claimed one at a time, failing ones backed off; see inbound.sync_many)."""
    return inbound.sync_many(min_interval=None if force else SYNC_EVERY)["processed"]


def leave_out_missing_data() -> int:
    """Prospects in a campaign without a first name or company name leave it for the Missing data list."""
    with SessionLocal() as db:
        n = campaign_service.leave_out_missing_data(db)
        db.commit()
        return n


def complete_finished() -> int:
    """Running campaigns whose last prospects left without a send (replied, bounced, removed...) are completed."""
    with SessionLocal() as db:
        n = campaign_service.complete_finished(db)
        db.commit()
        return n


def purge_tracking() -> dict:
    """Raw click/open/demo events past the retention period (Settings → Tracking)."""
    with SessionLocal() as db:
        out = tracking.purge(db)
        db.commit()
        return out


def tick(force_sync: bool = False) -> dict:
    result = {
        "activated": activate_scheduled(),
        "replies": sync_due(force_sync),  # replies first, so they cancel follow-ups before we send
        "missing_data": leave_out_missing_data(),  # before sending: never emailed without a name or company
        "sends": sending.send_due(),
        "reconciled": sending.reconcile_unknown(),
        "reminders": reminders.tick(),
        "audience": sync_audiences(),
        "completed": complete_finished(),
        "tracking_purged": purge_tracking(),
        "daily_summary": daily_summary.tick(),
    }
    if result["activated"] or result["replies"] or result["missing_data"] or result["sends"] or result["reminders"] or result["audience"]:
        log(logger, logging.INFO, "engine_tick", **{k: v for k, v in result.items() if v})
    return result
