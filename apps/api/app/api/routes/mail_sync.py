"""Reply sync on demand: an open Unified Inbox or Engaged Prospects page calls this about once a minute.

Members and admins may call it (Engaged Prospects does not need inbox access); it returns counts, never mail.
Viewers can't, like every other POST; they see replies synced by the others' pages and the engine.
Each mailbox is claimed before it is checked and skipped if it synced in the last MIN_INTERVAL, so any number of
open tabs costs at most one mail-server login per mailbox per interval. Failing mailboxes are backed off and
parked ones are never retried (see app.services.inbound).
"""

from datetime import timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import writer
from app.core.db import get_db
from app.models import EmailAccount, User
from app.services import inbound, reminders

router = APIRouter(prefix="/api/inbox", tags=["inbox"])

MIN_INTERVAL = timedelta(seconds=45)  # automatic calls: one check per mailbox per ~minute however many tabs are open
FORCE_INTERVAL = timedelta(seconds=15)  # "Sync now": sooner, but repeated clicks still cannot hammer the server
MAX_MAILBOXES = 5  # per call; the rest go on the next call (least recently synced first)
BUDGET_SECONDS = 20  # no new mailbox is started after this; the function limit itself is 300 s (vercel.json)


@router.post("/sync")
def sync_replies(force: bool = False, _: User = Depends(writer), db: Session = Depends(get_db)):
    db.close()  # the sync opens its own short sessions; don't hold a pooled connection while talking to IMAP
    out = inbound.sync_many(min_interval=FORCE_INTERVAL if force else MIN_INTERVAL, max_mailboxes=MAX_MAILBOXES,
                            budget_seconds=BUDGET_SECONDS)
    if out.get("processed"):
        reminders.deliver_emails()  # a new reply's alert email goes now, not at the next engine pass
    active = EmailAccount.status.in_(inbound.SYNCABLE)
    # every active mailbox has synced at least this recently ("Synced 2 min ago" is never too optimistic)
    out["last_synced_at"] = db.scalar(select(func.min(EmailAccount.last_synced_at)).where(active))
    out["backing_off"] = db.scalar(select(func.count()).select_from(EmailAccount).where(
        active, EmailAccount.sync_retry_at.is_not(None)))
    out["needs_reconnect"] = db.scalar(select(func.count()).select_from(EmailAccount).where(
        EmailAccount.status == "auth_error"))
    db.close()
    return out
