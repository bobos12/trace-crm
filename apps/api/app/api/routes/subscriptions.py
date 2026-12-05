"""Website subscriptions: the webhook trace-studio.tech calls on payments, and the Opportunities → Subscriptions tab.

* ``POST /api/subscriptions/webhook``      website → CRM, server to server (Bearer SUBSCRIPTION_WEBHOOK_SECRET)
* ``GET  /api/subscriptions``              the tab's table (status filter, search, sort, paging) and totals
* ``GET  /api/subscriptions/connection``   webhook address, whether it is configured, last event (secret: admins)
* ``GET  /api/subscriptions/{id}``         one subscription with its payment history
* ``DELETE /api/subscriptions/{id}``       admins: remove a test subscription (the person and their history stay)
"""

import logging
import secrets
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import admin, audit, reader
from app.core.config import get_settings
from app.core.db import SessionLocal, get_db
from app.models import Subscription, User
from app.services import subscriptions as svc

logger = logging.getLogger("app.subscriptions")

router = APIRouter(prefix="/api/subscriptions", tags=["subscriptions"])
webhook_router = APIRouter(prefix="/api/subscriptions", tags=["subscriptions"], include_in_schema=False)


def _ingest(ev: svc.EventIn) -> dict:
    for attempt in (1, 2):
        with SessionLocal() as db:
            try:
                result = svc.ingest(db, ev)
                db.commit()
                return result
            except IntegrityError:
                # the same subscription or event arrived twice at once: the second try sees the first one's row
                db.rollback()
                if attempt == 2:
                    raise
            except Exception:
                db.rollback()
                raise
    raise RuntimeError("unreachable")


@webhook_router.post("/webhook")
async def webhook(request: Request):
    """One payment-provider event. Retries are safe: an ``event_id`` already stored answers ``duplicate: true``."""
    secret = get_settings().subscription_webhook_secret
    if not secret:
        return JSONResponse({"detail": "Website subscriptions are not configured (SUBSCRIPTION_WEBHOOK_SECRET)"},
                            status_code=503)
    given = request.headers.get("authorization", "").encode()
    if not secrets.compare_digest(given, f"Bearer {secret}".encode()):
        return JSONResponse({"detail": "Unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})
    try:
        ev = svc.parse(await request.body())
    except svc.Rejected as exc:
        return JSONResponse({"detail": f"Invalid event: {exc}"}, status_code=422)
    if ev.test:
        return {"ok": True, "test": True, "stored": False}
    try:
        result = await run_in_threadpool(_ingest, ev)
    except Exception:
        logger.exception("subscription event not stored")
        return JSONResponse({"detail": "Not stored"}, status_code=500)
    return {"ok": True, **result}


@router.get("")
def listing(status: str | None = Query(None, pattern="^(live|active|past_due|canceled|paused)$"),
            q: str | None = Query(None, max_length=200),
            sort: str = Query("started", pattern="^(" + "|".join(svc.SORTS) + ")$"),
            order: str = Query("desc", pattern="^(asc|desc)$"), page: int = Query(1, ge=1),
            page_size: int = Query(50, ge=1, le=200), _: User = Depends(reader), db: Session = Depends(get_db)):
    return {**svc.listing(db, status, q, sort, order == "desc", page, page_size), "summary": svc.summary(db)}


@router.get("/connection")
def connection(user: User = Depends(reader), db: Session = Depends(get_db)):
    return svc.status(db, include_secret=user.role == "admin")


def _sub(db: Session, sub_id: uuid.UUID) -> Subscription:
    s = db.get(Subscription, sub_id)
    if s is None:
        raise HTTPException(404, "Subscription not found")
    return s


@router.get("/{sub_id}")
def get_subscription(sub_id: uuid.UUID, _: User = Depends(reader), db: Session = Depends(get_db)):
    return svc.detail(db, _sub(db, sub_id))


@router.delete("/{sub_id}")
def delete_subscription(sub_id: uuid.UUID, request: Request, user: User = Depends(admin), db: Session = Depends(get_db)):
    s = _sub(db, sub_id)
    audit(db, user, "subscription.deleted", "subscription", s.id, request, external_id=s.external_id,
          contact_id=str(s.contact_id))
    db.delete(s)
    db.commit()
    return {"message": "Subscription removed"}
