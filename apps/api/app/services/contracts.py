"""Contracts: documents sent for signature through the CRM's built-in signing (formerly the separate TRACE.SIGN app).

The signing part lives in the CRM website (apps/web: src/esign, pages under /contracts and /sign, endpoints under
/sign-api) with its own database. It stores the PDF, emails the signers, runs the signing pages and seals the finished
copy. This API asks it to do things through its integration API (``/sign-api/v1``, Bearer ``TRACE_SIGN_API_KEY``) and keeps
one ``Contract`` row per TRACE.SIGN document, linked to a prospect, so contracts show up on the Contracts page, in the
opportunity window and in the prospect's activity.

* **Send from a template** (fields already placed in TRACE.SIGN): the CRM fills in names and emails and sends.
* **Upload a PDF**: the CRM creates a draft in TRACE.SIGN with the prospect as the signer; fields are placed in
  TRACE.SIGN's editor, which sends it. The draft shows in the CRM from the start.
* **Status** follows TRACE.SIGN's signed webhook (``POST /api/contracts/webhook``): viewed, signed, declined,
  completed, expired, voided. Each event is stored once (its ``id``), so TRACE.SIGN's retries are harmless, and an
  older event never moves a contract backwards. "Refresh" re-reads the document from TRACE.SIGN.
* Completed and declined contracts ring the bell for whoever sent it and the prospect's opportunity owner.
"""

import hashlib
import hmac
import json
import logging
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import httpx
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.models import Contact, Contract, ContractEvent, CrmOpportunity, Notification, User
from app.models.base import utcnow
from app.services.contacts import log_activity

logger = logging.getLogger("app.contracts")

WEBHOOK_PATH = "/api/contracts/webhook"
MAX_BODY = 256 * 1024
SIGNATURE_TOLERANCE = 300  # seconds; TRACE.SIGN signs every attempt with the time it is sent
EXTERNAL_REF_PREFIX = "crm-contact:"
TERMINAL = ("completed", "declined", "expired", "voided")
RANK = {"draft": 0, "sent": 1, **{s: 2 for s in TERMINAL}}
STATUS_LABELS = {"draft": "Draft", "sent": "Waiting for signature", "completed": "Signed", "declined": "Declined",
                 "expired": "Expired", "voided": "Canceled"}
FILTERS = {
    "open": ("draft", "sent"),
    "draft": ("draft",),
    "sent": ("sent",),
    "completed": ("completed",),
    "closed": ("declined", "expired", "voided"),
}


class SignError(Exception):
    """TRACE.SIGN refused or could not be reached; ``message`` is safe to show."""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.message, self.status = message, status


class NotConfigured(SignError):
    def __init__(self):
        super().__init__("TRACE.SIGN is not connected yet (TRACE_SIGN_API_KEY is not set on the server).", 503)


# --- TRACE.SIGN API ---------------------------------------------------------------------------------

def base_url() -> str:
    return get_settings().trace_sign_url.rstrip("/")


def configured() -> bool:
    return bool(get_settings().trace_sign_api_key)


def _request(method: str, path: str, **kw) -> httpx.Response:
    key = get_settings().trace_sign_api_key
    if not key:
        raise NotConfigured()
    try:
        r = httpx.request(method, f"{base_url()}{path}", headers={"Authorization": f"Bearer {key}"}, timeout=45, **kw)
    except httpx.HTTPError as exc:
        logger.warning("TRACE.SIGN unreachable: %s", type(exc).__name__)
        raise SignError("TRACE.SIGN could not be reached. Try again in a minute.") from exc
    if r.status_code >= 400:
        try:
            msg = str(r.json().get("error") or "")
        except ValueError:
            msg = ""
        if r.status_code == 401:
            msg = "TRACE.SIGN refused the CRM's API key. Check TRACE_SIGN_API_KEY."
        elif r.status_code == 404 and not msg:
            msg = "TRACE.SIGN couldn't find that document or template."
        raise SignError(msg[:500] or f"TRACE.SIGN answered {r.status_code}.", 400 if r.status_code < 500 else 502)
    return r


def _json(method: str, path: str, **kw) -> dict:
    return _request(method, path, **kw).json()


def templates() -> list[dict]:
    return _json("GET", "/v1/templates").get("data", [])


def fetch_pdf(contract: Contract, which: str) -> tuple[bytes, str]:
    r = _request("GET", f"/v1/documents/{contract.sign_document_id}/pdf", params={"which": which})
    suffix = {"audit": " (audit trail)", "original": ""}.get(which, " (signed)")
    safe = "".join(ch for ch in contract.title if ch.isalnum() or ch in " -_.,()").strip() or "contract"
    return r.content, f"{safe}{suffix}.pdf"


# --- applying TRACE.SIGN's view of a document ----------------------------------------------------------

def _dt(v) -> datetime | None:
    if not v:
        return None
    try:
        d = datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=UTC)


def _iso(d: datetime | None) -> str | None:
    return d.isoformat() if d else None


def _recipient_rows(doc: dict) -> list[dict]:
    return [{
        "id": r.get("id"), "name": r.get("name"), "email": r.get("email"), "role": r.get("role"),
        "order": r.get("order") or 1, "status": r.get("status") or "pending",
        "viewed_at": r.get("viewedAt"), "signed_at": r.get("signedAt"), "declined_at": r.get("declinedAt"),
    } for r in doc.get("recipients") or []]


def _set_status(contract: Contract, status: str, at: datetime | None) -> bool:
    """Moves the contract forward only (an older or repeated event never undoes a later one)."""
    if status not in RANK or RANK[status] < RANK.get(contract.status, 0):
        return False
    if status == contract.status:
        return False
    if RANK[contract.status] == 2:
        return False  # already finished one way; a second terminal state doesn't replace it
    contract.status = status
    if status == "sent" and contract.sent_at is None:
        contract.sent_at = at or utcnow()
    elif status == "completed":
        contract.completed_at = at or utcnow()
    elif status in TERMINAL:
        contract.closed_at = at or utcnow()
    return True


def apply_document(contract: Contract, doc: dict) -> None:
    """Copies TRACE.SIGN's full document JSON onto the row (create, send, refresh)."""
    contract.title = (doc.get("title") or contract.title or "Contract")[:200]
    contract.recipients = _recipient_rows(doc)
    contract.expires_at = _dt(doc.get("expiresAt"))
    status = doc.get("status") or contract.status
    at = {"sent": _dt(doc.get("sentAt")), "completed": _dt(doc.get("completedAt"))}.get(status)
    _set_status(contract, status, at)
    if contract.sent_at is None and doc.get("sentAt"):
        contract.sent_at = _dt(doc.get("sentAt"))
    declined = next((r for r in doc.get("recipients") or [] if r.get("declineReason")), None)
    if declined:
        contract.decline_reason = str(declined["declineReason"])[:500]


# --- people ----------------------------------------------------------------------------------------

def _who(contact: Contact | None) -> str:
    if contact is None:
        return "Unknown"
    return " ".join(p for p in (contact.first_name, contact.last_name) if p) or contact.email


def _notify_people(db: Session, contract: Contract) -> set[uuid.UUID]:
    """Whoever sent it and the prospect's opportunity owner; the admins when neither is an active user."""
    active = (User.is_active.is_(True), User.deleted_at.is_(None))
    people: set[uuid.UUID] = set()
    owner = db.scalar(select(CrmOpportunity.owner_id).where(CrmOpportunity.contact_id == contract.contact_id))
    for uid in (contract.sent_by_id, owner):
        if uid and db.scalar(select(User.id).where(User.id == uid, *active)):
            people.add(uid)
    if not people:
        people = set(db.scalars(select(User.id).where(User.role == "admin", *active)))
    return people


def _notify(db: Session, contract: Contract, title: str, at: datetime) -> None:
    contact = db.get(Contact, contract.contact_id)
    body = " · ".join(p for p in (contract.title, contact.company_name if contact else None) if p)
    for uid in _notify_people(db, contract):
        db.add(Notification(user_id=uid, kind="contract", title=title[:300], body=body, contact_id=contract.contact_id,
                            fire_at=at, data={"contract_id": str(contract.id)}))


# --- creating ----------------------------------------------------------------------------------------

@dataclass
class Signer:
    name: str
    email: str
    role: str | None = None  # a template role key


def _external_ref(contact: Contact) -> str:
    return f"{EXTERNAL_REF_PREFIX}{contact.id}"


def _sender(user: User) -> dict:
    return {"name": user.display_name, "email": user.email}


def _record(db: Session, user: User, contact: Contact, doc: dict, template: dict | None) -> Contract:
    contract = Contract(contact_id=contact.id, sign_document_id=str(doc["id"]), title=(doc.get("title") or "Contract")[:200],
                        status="draft", sent_by_id=user.id, template_id=template and template.get("id"),
                        template_name=template and (template.get("name") or "")[:200] or None)
    apply_document(contract, doc)
    db.add(contract)
    db.flush()
    sent = contract.status == "sent"
    log_activity(db, contact.id, "contract_sent" if sent else "contract_draft",
                 f"Contract {'sent for signature' if sent else 'draft created'}: {contract.title}", user,
                 contract_id=str(contract.id))
    return contract


def create_from_template(db: Session, user: User, contact: Contact, template_id: str, signers: list[Signer],
                         title: str | None, message: str | None, send: bool) -> Contract:
    tpl = next((t for t in templates() if t.get("id") == template_id), None)
    if tpl is None:
        raise SignError("That template no longer exists in TRACE.SIGN.", 400)
    body = {
        "recipients": {s.role: {"name": s.name, "email": s.email} for s in signers if s.role},
        "send": send, "externalRef": _external_ref(contact), "sender": _sender(user),
    }
    if title:
        body["title"] = title
    if message:
        body["message"] = message
    doc = _json("POST", f"/v1/templates/{template_id}/documents", json=body)
    return _record(db, user, contact, doc, tpl)


def create_draft_from_pdf(db: Session, user: User, contact: Contact, pdf: bytes, filename: str, title: str,
                          message: str | None, signers: list[Signer]) -> Contract:
    """A draft in TRACE.SIGN with the signers set; fields are placed (and it's sent) in TRACE.SIGN's editor."""
    data = {
        "title": title, "send": False, "externalRef": _external_ref(contact), "sender": _sender(user),
        "signingOrder": "parallel",
        "recipients": [{"key": f"r{i + 1}", "name": s.name, "email": s.email, "order": 1} for i, s in enumerate(signers)],
    }
    if message:
        data["message"] = message
    doc = _json("POST", "/v1/documents", files={"file": (filename or "contract.pdf", pdf, "application/pdf")},
                data={"data": json.dumps(data)})
    return _record(db, user, contact, doc, None)


def refresh(db: Session, contract: Contract) -> Contract:
    apply_document(contract, _json("GET", f"/v1/documents/{contract.sign_document_id}"))
    return contract


def void(db: Session, user: User, contract: Contract, reason: str) -> Contract:
    if contract.status in TERMINAL:
        raise SignError("This contract is already finished.", 400)
    doc = _json("POST", f"/v1/documents/{contract.sign_document_id}/void", json={"reason": reason})
    apply_document(contract, doc)
    if contract.status != "voided":  # a draft can't be voided in TRACE.SIGN's sense; mark it here anyway
        _set_status(contract, "voided", utcnow())
    log_activity(db, contract.contact_id, "contract_voided", f"Contract canceled: {contract.title}", user,
                 contract_id=str(contract.id), reason=reason or None)
    return contract


# --- webhook ----------------------------------------------------------------------------------------

class Rejected(ValueError):
    pass


def verify_signature(secret: str, header: str, body: bytes, now: float | None = None) -> bool:
    """``X-TraceSign-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>``"""
    parts = dict(p.split("=", 1) for p in header.split(",") if "=" in p)
    try:
        ts = int(parts.get("t", ""))
    except ValueError:
        return False
    if abs((now or time.time()) - ts) > SIGNATURE_TOLERANCE:
        return False
    expected = hmac.new(secret.encode(), f"{ts}.".encode() + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts.get("v1", ""))


def parse(body: bytes) -> dict:
    if len(body) > MAX_BODY:
        raise Rejected("body too large")
    try:
        ev = json.loads(body)
    except ValueError as exc:
        raise Rejected("body is not JSON") from exc
    if not isinstance(ev, dict) or not ev.get("id") or not ev.get("event") or not isinstance(ev.get("data"), dict):
        raise Rejected("expected {id, event, createdAt, data}")
    if not ev["data"].get("documentId"):
        raise Rejected("data.documentId is missing")
    return ev


def _contact_from_ref(db: Session, ref: str | None) -> Contact | None:
    if not ref or not ref.startswith(EXTERNAL_REF_PREFIX):
        return None
    try:
        cid = uuid.UUID(ref[len(EXTERNAL_REF_PREFIX):])
    except ValueError:
        return None
    c = db.get(Contact, cid)
    return c if c is not None and c.deleted_at is None else None


def _recipient(contract: Contract, data: dict) -> tuple[list[dict], dict | None]:
    rows = [dict(r) for r in contract.recipients or []]
    rid = (data.get("recipient") or {}).get("id")
    email = ((data.get("recipient") or {}).get("email") or "").lower()
    match = next((r for r in rows if (rid and r.get("id") == rid) or (email and (r.get("email") or "").lower() == email)), None)
    return rows, match


def ingest(db: Session, ev: dict) -> dict:
    """Apply one webhook event. Unknown documents (made in TRACE.SIGN for someone outside the CRM) are ignored."""
    if db.scalar(select(ContractEvent.id).where(ContractEvent.event_id == str(ev["id"])[:200])):
        return {"duplicate": True}
    data, kind = ev["data"], str(ev["event"])
    at = _dt(ev.get("createdAt")) or utcnow()
    contract = db.scalar(select(Contract).where(Contract.sign_document_id == str(data["documentId"])).with_for_update())
    if contract is None:
        contact = _contact_from_ref(db, data.get("externalRef"))
        if contact is None:
            return {"ignored": True}
        # sent from TRACE.SIGN directly for a CRM prospect (e.g. a draft whose CRM row was removed): start tracking it
        contract = Contract(contact_id=contact.id, sign_document_id=str(data["documentId"]),
                            title=str(data.get("title") or "Contract")[:200], status="draft",
                            recipients=[{"id": r.get("id"), "name": r.get("name"), "email": r.get("email"),
                                         "order": r.get("order") or 1, "status": "sent"}
                                        for r in data.get("recipients") or []])
        db.add(contract)
        db.flush()

    who = (data.get("recipient") or {}).get("name") or (data.get("recipient") or {}).get("email") or "Someone"
    title = contract.title
    if kind == "document.sent":
        if _set_status(contract, "sent", at):
            log_activity(db, contract.contact_id, "contract_sent", f"Contract sent for signature: {title}",
                         contract_id=str(contract.id))
        if data.get("recipients"):
            known = {r.get("id"): r for r in contract.recipients or []}
            contract.recipients = [{**known.get(r.get("id"), {}), "id": r.get("id"), "name": r.get("name"),
                                    "email": r.get("email"), "order": r.get("order") or 1,
                                    "status": known.get(r.get("id"), {}).get("status") or "sent"}
                                   for r in data["recipients"]]
    elif kind in ("recipient.viewed", "recipient.signed", "recipient.declined"):
        rows, r = _recipient(contract, data)
        if r is not None:
            if kind == "recipient.viewed":
                r.setdefault("viewed_at", None)
                r["viewed_at"] = r["viewed_at"] or _iso(at)
                if r.get("status") in (None, "pending", "sent"):
                    r["status"] = "opened"
            elif kind == "recipient.signed":
                r["status"], r["signed_at"] = "signed", data.get("signedAt") or _iso(at)
            else:
                r["status"], r["declined_at"] = "declined", _iso(at)
            contract.recipients = rows
        if kind == "recipient.viewed":
            if r is not None and r.get("viewed_at") == _iso(at):
                log_activity(db, contract.contact_id, "contract_viewed", f"{who} opened the contract: {title}",
                             contract_id=str(contract.id))
        elif kind == "recipient.signed":
            log_activity(db, contract.contact_id, "contract_signed", f"{who} signed: {title}", contract_id=str(contract.id))
        else:
            reason = (data.get("reason") or "").strip()
            contract.decline_reason = reason[:500] or contract.decline_reason
            log_activity(db, contract.contact_id, "contract_declined",
                         f"{who} declined: {title}" + (f" ({reason})" if reason else ""), contract_id=str(contract.id))
    elif kind == "document.completed":
        if _set_status(contract, "completed", at):
            log_activity(db, contract.contact_id, "contract_completed", f"Contract signed by everyone: {title}",
                         contract_id=str(contract.id))
            _notify(db, contract, f"Contract signed: {_who(db.get(Contact, contract.contact_id))}", at)
    elif kind == "document.declined":
        if _set_status(contract, "declined", at):
            _notify(db, contract, f"Contract declined: {_who(db.get(Contact, contract.contact_id))}", at)
    elif kind == "document.expired":
        if _set_status(contract, "expired", at):
            log_activity(db, contract.contact_id, "contract_expired", f"Contract expired unsigned: {title}",
                         contract_id=str(contract.id))
    elif kind == "document.voided":
        if _set_status(contract, "voided", at):
            log_activity(db, contract.contact_id, "contract_voided", f"Contract canceled in TRACE.SIGN: {title}",
                         contract_id=str(contract.id))

    contract.last_event_at = max(filter(None, (contract.last_event_at, at)))
    db.add(ContractEvent(event_id=str(ev["id"])[:200], contract_id=contract.id, type=kind[:40], occurred_at=at,
                         data={k: v for k, v in data.items() if k in ("recipient", "reason", "signedAt", "declinedBy")}))
    return {"contract_id": str(contract.id), "status": contract.status}


# --- reading ----------------------------------------------------------------------------------------

def links(contract: Contract) -> dict:
    done = contract.status == "completed"
    return {
        # the Contracts pages are part of the CRM website, so these are same-site links
        "open_in_sign": f"/contracts/documents/{contract.sign_document_id}",
        "edit_in_sign": f"/contracts/documents/{contract.sign_document_id}/edit" if contract.status == "draft" else None,
        "signed_pdf": f"/api/contracts/{contract.id}/pdf?which=completed" if done else None,
        "audit_pdf": f"/api/contracts/{contract.id}/pdf?which=audit" if done else None,
        "original_pdf": f"/api/contracts/{contract.id}/pdf?which=original",
    }


def row(contract: Contract, contact: Contact | None, sender: User | None) -> dict:
    recs = contract.recipients or []
    return {
        "id": str(contract.id), "title": contract.title, "status": contract.status,
        "status_label": STATUS_LABELS.get(contract.status, contract.status),
        "contact_id": str(contract.contact_id),
        "first_name": contact.first_name if contact else None, "last_name": contact.last_name if contact else None,
        "email": contact.email if contact else None, "company_name": contact.company_name if contact else None,
        "template_name": contract.template_name,
        "sent_by": {"id": str(sender.id), "name": sender.display_name} if sender else None,
        "recipients": recs,
        "signed_count": sum(1 for r in recs if r.get("status") == "signed"), "recipient_count": len(recs),
        "created_at": _iso(contract.created_at), "sent_at": _iso(contract.sent_at),
        "completed_at": _iso(contract.completed_at), "closed_at": _iso(contract.closed_at),
        "expires_at": _iso(contract.expires_at), "decline_reason": contract.decline_reason,
        "last_event_at": _iso(contract.last_event_at),
        "links": links(contract),
    }


def detail(db: Session, contract: Contract) -> dict:
    events = db.scalars(select(ContractEvent).where(ContractEvent.contract_id == contract.id)
                        .order_by(ContractEvent.occurred_at.desc())).all()
    return {
        **row(contract, db.get(Contact, contract.contact_id), db.get(User, contract.sent_by_id) if contract.sent_by_id else None),
        "events": [{"type": e.type, "at": _iso(e.occurred_at), "recipient": (e.data or {}).get("recipient"),
                    "reason": (e.data or {}).get("reason")} for e in events],
    }


def listing(db: Session, status: str | None, q: str | None, contact_id: uuid.UUID | None, page: int,
            page_size: int) -> dict:
    stmt = select(Contract, Contact, User).join(Contact, Contact.id == Contract.contact_id).outerjoin(
        User, User.id == Contract.sent_by_id)
    if status in FILTERS:
        stmt = stmt.where(Contract.status.in_(FILTERS[status]))
    if contact_id:
        stmt = stmt.where(Contract.contact_id == contact_id)
    if q:
        like = f"%{q.strip().lower()}%"
        stmt = stmt.where(or_(func.lower(Contract.title).like(like), func.lower(Contact.email).like(like),
                              func.lower(func.coalesce(Contact.first_name, "") + " " + func.coalesce(Contact.last_name, "")).like(like),
                              func.lower(func.coalesce(Contact.company_name, "")).like(like)))
    total = db.scalar(select(func.count()).select_from(stmt.subquery()))
    rows = db.execute(stmt.order_by(func.coalesce(Contract.last_event_at, Contract.created_at).desc(), Contract.id)
                      .offset((page - 1) * page_size).limit(page_size)).all()
    return {"items": [row(c, contact, user) for c, contact, user in rows], "total": total, "page": page,
            "page_size": page_size}


def summary(db: Session) -> dict:
    since = utcnow() - timedelta(days=30)
    counts = dict(db.execute(select(Contract.status, func.count()).group_by(Contract.status)).all())
    return {
        "waiting": counts.get("sent", 0), "drafts": counts.get("draft", 0),
        "signed_30d": db.scalar(select(func.count()).where(Contract.status == "completed", Contract.completed_at >= since)) or 0,
        "closed_30d": db.scalar(select(func.count()).where(Contract.status.in_(FILTERS["closed"]), Contract.closed_at >= since)) or 0,
    }


def connection(db: Session) -> dict:
    s = get_settings()
    last = db.scalar(select(func.max(ContractEvent.received_at)))
    return {
        "sign_url": base_url(), "api_key_set": bool(s.trace_sign_api_key),
        "webhook_secret_set": bool(s.trace_sign_webhook_secret),
        "webhook_url": f"{(s.tracking_base_url or s.public_url).rstrip('/')}{WEBHOOK_PATH}",
        "last_event_at": _iso(last), "events": db.scalar(select(func.count(ContractEvent.id))) or 0,
    }
