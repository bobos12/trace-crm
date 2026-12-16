"""Today: everyone to follow up with now, ranked (services/follow_ups.py), and logging what happened.

* ``GET /api/today``                         the ranked list; ``mine=true`` keeps your own and unassigned prospects
* ``POST /api/today/{contact_id}/outcome``   what happened (talked, no answer, voicemail, emailed, booked a meeting,
                                             not interested, done, snooze with ``days``): closes what was due today
                                             and plans the next try
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.deps import audit, require_perm, writer
from app.core.db import get_db
from app.models import Contact, User
from app.services import follow_ups

router = APIRouter(prefix="/api/today", tags=["today"])


@router.get("")
def today(mine: bool = False, user: User = Depends(require_perm("opportunities.view")), db: Session = Depends(get_db)):
    return follow_ups.today(db, user, mine=mine)


class OutcomeIn(BaseModel):
    outcome: str = Field(pattern="^(" + "|".join(follow_ups.OUTCOMES) + ")$")
    note: str | None = Field(None, max_length=2000)
    days: int | None = Field(None, ge=1, le=30)


@router.post("/{contact_id}/outcome")
def log_outcome(contact_id: uuid.UUID, body: OutcomeIn, request: Request, user: User = Depends(writer),
                db: Session = Depends(get_db)):
    contact = db.get(Contact, contact_id)
    if contact is None or contact.deleted_at:
        raise HTTPException(404, "Prospect not found")
    try:
        out = follow_ups.log_outcome(db, contact, body.outcome, user, note=(body.note or "").strip() or None,
                                     days=body.days)
    except follow_ups.OutcomeError as exc:
        raise HTTPException(422, str(exc)) from exc
    audit(db, user, "today.outcome", "contact", contact.id, request, outcome=body.outcome)
    db.commit()
    return out
