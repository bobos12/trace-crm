"""Trace Sign → Contracts: send contracts for signature through TRACE.SIGN and follow them.

* ``POST /api/contracts/webhook``        TRACE.SIGN → CRM status events (X-TraceSign-Signature, TRACE_SIGN_WEBHOOK_SECRET)
* ``GET  /api/contracts``                the Contracts page and the opportunity window's tab (status, q, contact_id)
* ``GET  /api/contracts/templates``      TRACE.SIGN templates to send from
* ``GET  /api/contracts/connection``     whether TRACE.SIGN is connected, the webhook address, last event
* ``POST /api/contracts``                send (or draft) from a template
* ``POST /api/contracts/upload``         a PDF: a TRACE.SIGN draft to place fields on and send from its editor
* ``GET  /api/contracts/{id}``           one contract with its timeline
* ``POST /api/contracts/{id}/refresh``   re-read it from TRACE.SIGN
* ``POST /api/contracts/{id}/void``      cancel it (signers can no longer sign)
* ``GET  /api/contracts/{id}/pdf``       the signed PDF, the audit trail or the original (?which=)
* ``DELETE /api/contracts/{id}``         admins: forget a draft or test contract here (TRACE.SIGN keeps its copy)
"""

import logging
import uuid

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, EmailStr, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import admin, audit, reader, writer
from app.core.config import get_settings
from app.core.db import SessionLocal, get_db
from app.models import Contact, Contract, User
from app.services import contracts as svc

logger = logging.getLogger("app.contracts")

router = APIRouter(prefix="/api/contracts", tags=["contracts"])
webhook_router = APIRouter(prefix="/api/contracts", tags=["contracts"], include_in_schema=False)

MAX_PDF = 20 * 1024 * 1024


def _ingest(ev: dict) -> dict:
    for attempt in (1, 2):
        with SessionLocal() as db:
            try:
                result = svc.ingest(db, ev)
                db.commit()
                return result
            except IntegrityError:
                db.rollback()  # the same event arrived twice at once: the second try sees the first one
                if attempt == 2:
                    raise
            except Exception:
                db.rollback()
                raise
    raise RuntimeError("unreachable")


@webhook_router.post("/webhook")
async def webhook(request: Request):
    secret = get_settings().trace_sign_webhook_secret
    if not secret:
        return JSONResponse({"detail": "Contracts webhook is not configured (TRACE_SIGN_WEBHOOK_SECRET)"}, status_code=503)
    body = await request.body()
    if not svc.verify_signature(secret, request.headers.get("x-tracesign-signature", ""), body):
        return JSONResponse({"detail": "Bad signature"}, status_code=401)
    try:
        ev = svc.parse(body)
    except svc.Rejected as exc:
        return JSONResponse({"detail": f"Invalid event: {exc}"}, status_code=422)
    try:
        result = await run_in_threadpool(_ingest, ev)
    except Exception:
        logger.exception("contract event not stored")
        return JSONResponse({"detail": "Not stored"}, status_code=500)
    return {"ok": True, **result}


def _fail(exc: svc.SignError):
    raise HTTPException(exc.status, exc.message) from exc


def _contact(db: Session, contact_id: uuid.UUID) -> Contact:
    c = db.get(Contact, contact_id)
    if c is None or c.deleted_at is not None:
        raise HTTPException(404, "Prospect not found")
    return c


def _contract(db: Session, contract_id: uuid.UUID) -> Contract:
    c = db.get(Contract, contract_id)
    if c is None:
        raise HTTPException(404, "Contract not found")
    return c


@router.get("")
def listing(status: str | None = Query(None, pattern="^(open|draft|sent|completed|closed|all)$"),
            q: str | None = Query(None, max_length=200), contact_id: uuid.UUID | None = None,
            page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=200),
            _: User = Depends(reader), db: Session = Depends(get_db)):
    return {**svc.listing(db, status, q, contact_id, page, page_size), "summary": svc.summary(db),
            "configured": svc.configured(), "sign_url": svc.base_url()}


@router.get("/connection")
def connection(_: User = Depends(reader), db: Session = Depends(get_db)):
    return svc.connection(db)


@router.get("/templates")
def templates(_: User = Depends(writer)):
    try:
        return {"items": svc.templates(), "sign_url": svc.base_url()}
    except svc.SignError as exc:
        _fail(exc)


class SignerIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    role: str | None = Field(default=None, max_length=60)
    name: str = Field(min_length=1, max_length=120)
    email: EmailStr


class FromTemplateIn(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    contact_id: uuid.UUID
    template_id: str = Field(min_length=1, max_length=64)
    signers: list[SignerIn] = Field(default_factory=list, max_length=20)
    title: str | None = Field(default=None, max_length=200)
    message: str | None = Field(default=None, max_length=2000)
    send: bool = True


@router.post("", status_code=201)
def send_from_template(body: FromTemplateIn, request: Request, user: User = Depends(writer), db: Session = Depends(get_db)):
    contact = _contact(db, body.contact_id)
    try:
        contract = svc.create_from_template(
            db, user, contact, body.template_id,
            [svc.Signer(name=s.name, email=str(s.email).lower(), role=s.role) for s in body.signers],
            body.title or None, body.message or None, body.send)
    except svc.SignError as exc:
        _fail(exc)
    audit(db, user, "contract.created", "contract", contract.id, request, contact_id=str(contact.id),
          sign_document_id=contract.sign_document_id, sent=contract.status == "sent")
    db.commit()
    return svc.detail(db, contract)


@router.post("/upload", status_code=201)
async def upload(request: Request, contact_id: uuid.UUID = Form(...), title: str = Form(..., min_length=1, max_length=200),
                 message: str | None = Form(None, max_length=2000), signer_name: str = Form(..., min_length=1, max_length=120),
                 signer_email: EmailStr = Form(...), file: UploadFile = File(...),
                 user: User = Depends(writer), db: Session = Depends(get_db)):
    pdf = await file.read(MAX_PDF + 1)
    if len(pdf) > MAX_PDF:
        raise HTTPException(413, "The PDF is larger than 20 MB")
    if not pdf.startswith(b"%PDF"):
        raise HTTPException(400, "That file isn't a PDF")
    contact = _contact(db, contact_id)

    def work() -> Contract:
        return svc.create_draft_from_pdf(db, user, contact, pdf, file.filename or "contract.pdf", title.strip(),
                                         (message or "").strip() or None,
                                         [svc.Signer(name=signer_name.strip(), email=str(signer_email).lower())])
    try:
        contract = await run_in_threadpool(work)
    except svc.SignError as exc:
        _fail(exc)
    audit(db, user, "contract.created", "contract", contract.id, request, contact_id=str(contact.id),
          sign_document_id=contract.sign_document_id, sent=False)
    db.commit()
    return svc.detail(db, contract)


@router.get("/{contract_id}")
def get_contract(contract_id: uuid.UUID, _: User = Depends(reader), db: Session = Depends(get_db)):
    return svc.detail(db, _contract(db, contract_id))


@router.post("/{contract_id}/refresh")
def refresh(contract_id: uuid.UUID, _: User = Depends(reader), db: Session = Depends(get_db)):
    contract = _contract(db, contract_id)
    try:
        svc.refresh(db, contract)
    except svc.SignError as exc:
        _fail(exc)
    db.commit()
    return svc.detail(db, contract)


class VoidIn(BaseModel):
    reason: str = Field(default="", max_length=500)


@router.post("/{contract_id}/void")
def void(contract_id: uuid.UUID, body: VoidIn, request: Request, user: User = Depends(writer),
         db: Session = Depends(get_db)):
    contract = _contract(db, contract_id)
    try:
        svc.void(db, user, contract, body.reason.strip())
    except svc.SignError as exc:
        _fail(exc)
    audit(db, user, "contract.voided", "contract", contract.id, request, reason=body.reason.strip() or None)
    db.commit()
    return svc.detail(db, contract)


@router.get("/{contract_id}/pdf")
def pdf(contract_id: uuid.UUID, which: str = Query("completed", pattern="^(completed|audit|original)$"),
        _: User = Depends(reader), db: Session = Depends(get_db)):
    contract = _contract(db, contract_id)
    try:
        data, name = svc.fetch_pdf(contract, which)
    except svc.SignError as exc:
        _fail(exc)
    ascii_name = name.encode("ascii", "ignore").decode() or "contract.pdf"
    return Response(data, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{ascii_name}"', "Cache-Control": "no-store"})


@router.delete("/{contract_id}")
def delete_contract(contract_id: uuid.UUID, request: Request, user: User = Depends(admin), db: Session = Depends(get_db)):
    contract = _contract(db, contract_id)
    audit(db, user, "contract.deleted", "contract", contract.id, request, sign_document_id=contract.sign_document_id,
          contact_id=str(contract.contact_id))
    db.delete(contract)
    db.commit()
    return {"message": "Contract removed from the CRM"}
