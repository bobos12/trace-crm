"""Trace Sign → Contracts: sending through TRACE.SIGN's /api/v1 (faked here) and following its signed webhook."""

import hashlib
import hmac
import json
import time

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.core.config import get_settings
from app.models import Contact, Contract, ContractEvent, CrmActivity, Notification
from app.services import contracts as svc

API_KEY = "tsk_test_key"
SECRET = "whsec_test_secret_0123456789abcdef"
TEMPLATE = {"id": "tpl1", "name": "Website build agreement", "roles": [{"key": "client", "label": "Client", "order": 1}],
            "fieldCount": 3, "pageCount": 2}


def doc(doc_id="doc1", status="sent", recipients=None, **extra):
    return {"id": doc_id, "title": extra.pop("title", "Website build agreement"), "status": status,
            "externalRef": extra.pop("externalRef", None), "sentAt": "2026-12-16T10:00:00Z" if status != "draft" else None,
            "completedAt": None, "expiresAt": "2027-01-15T10:00:00Z",
            "recipients": recipients if recipients is not None else [
                {"id": "r1", "name": "Pat Owner", "email": "pat@owner.com", "role": "Client", "order": 1,
                 "status": "sent" if status != "draft" else "pending"}],
            **extra}


class FakeSign:
    """Records calls and answers like TRACE.SIGN's integration API."""

    def __init__(self):
        self.calls: list[tuple[str, str, dict]] = []
        self.docs: dict[str, dict] = {}

    def __call__(self, method, url, headers=None, **kw):
        assert headers["Authorization"] == f"Bearer {API_KEY}"
        path = url.split("sign.test", 1)[1]
        self.calls.append((method, path, kw))
        req = httpx.Request(method, url)
        if path == "/api/v1/templates":
            return httpx.Response(200, json={"data": [TEMPLATE]}, request=req)
        if path == "/api/v1/templates/tpl1/documents":
            d = doc("doc1", "sent" if kw["json"]["send"] else "draft", externalRef=kw["json"]["externalRef"])
            self.docs["doc1"] = d
            return httpx.Response(201, json=d, request=req)
        if path == "/api/v1/templates/gone/documents":
            return httpx.Response(404, json={"error": "Template not found."}, request=req)
        if path == "/api/v1/documents" and method == "POST":
            data = json.loads(kw["data"]["data"])
            d = doc("doc2", "draft", title=data["title"], externalRef=data["externalRef"],
                    recipients=[{"id": "r9", "name": r["name"], "email": r["email"], "order": 1, "status": "pending"}
                                for r in data["recipients"]])
            self.docs["doc2"] = d
            return httpx.Response(201, json=d, request=req)
        if path.endswith("/void"):
            d = {**self.docs[path.split("/")[4]], "status": "voided"}
            return httpx.Response(200, json=d, request=req)
        if path.endswith("/pdf"):
            return httpx.Response(200, content=b"%PDF-1.7 signed", request=req)
        if path.startswith("/api/v1/documents/"):
            return httpx.Response(200, json=self.docs[path.rsplit("/", 1)[1]], request=req)
        return httpx.Response(404, json={"error": "nope"}, request=req)


@pytest.fixture
def sign(monkeypatch):
    fake = FakeSign()
    monkeypatch.setenv("TRACE_SIGN_URL", "https://sign.test")
    monkeypatch.setenv("TRACE_SIGN_API_KEY", API_KEY)
    monkeypatch.setenv("TRACE_SIGN_WEBHOOK_SECRET", SECRET)
    get_settings.cache_clear()
    monkeypatch.setattr(svc.httpx, "request", fake)
    yield fake
    get_settings.cache_clear()


@pytest.fixture
def pat(db):
    c = Contact(email="pat@owner.com", first_name="Pat", last_name="Owner", company_name="Owner Bail Bonds")
    db.add(c)
    db.commit()
    return c


def signed_post(client, payload, secret=SECRET, ts=None):
    body = json.dumps(payload).encode()
    ts = ts or int(time.time())
    sig = hmac.new(secret.encode(), f"{ts}.".encode() + body, hashlib.sha256).hexdigest()
    return client.post("/api/contracts/webhook", content=body,
                       headers={"Content-Type": "application/json", "X-TraceSign-Signature": f"t={ts},v1={sig}"})


def event(kind, key, data, at="2026-12-16T11:00:00Z"):
    return {"id": f"{kind}:{key}", "event": kind, "createdAt": at, "data": {"documentId": "doc1", **data}}


def send(client, pat, **over):
    body = {"contact_id": str(pat.id), "template_id": "tpl1",
            "signers": [{"role": "client", "name": "Pat Owner", "email": "pat@owner.com"}], **over}
    return client.post("/api/contracts", json=body)


def test_templates_and_sending_from_a_template(sign, client, pat, db):
    assert client.get("/api/contracts/templates").json()["items"][0]["name"] == "Website build agreement"
    r = send(client, pat, message="Here it is")
    assert r.status_code == 201, r.text
    c = r.json()
    assert (c["status"], c["title"], c["template_name"], c["signed_count"], c["recipient_count"]) == (
        "sent", "Website build agreement", "Website build agreement", 0, 1)
    assert c["links"]["open_in_sign"] == "https://sign.test/admin/documents/doc1" and c["links"]["signed_pdf"] is None
    _, path, kw = sign.calls[-1]
    assert path == "/api/v1/templates/tpl1/documents"
    assert kw["json"]["recipients"] == {"client": {"name": "Pat Owner", "email": "pat@owner.com"}}
    assert kw["json"]["externalRef"] == f"crm-contact:{pat.id}" and kw["json"]["message"] == "Here it is"
    assert kw["json"]["sender"]["email"] == "admin@trace.studio"
    acts = db.scalars(select(CrmActivity.summary).where(CrmActivity.contact_id == pat.id)).all()
    assert "Contract sent for signature: Website build agreement" in acts
    listed = client.get("/api/contracts", params={"contact_id": str(pat.id)}).json()
    assert listed["total"] == 1 and listed["summary"]["waiting"] == 1 and listed["configured"] is True


def test_trace_sign_errors_reach_the_user(sign, client, pat):
    r = send(client, pat, template_id="gone")
    assert r.status_code == 400 and "no longer exists" in r.json()["detail"]


def test_not_configured_says_so(monkeypatch, client, pat):
    monkeypatch.delenv("TRACE_SIGN_API_KEY", raising=False)
    get_settings.cache_clear()
    r = client.get("/api/contracts/templates")
    assert r.status_code == 503 and "not connected" in r.json()["detail"]
    assert client.get("/api/contracts").json()["configured"] is False
    get_settings.cache_clear()


def test_upload_creates_a_draft_to_finish_in_trace_sign(sign, client, pat):
    r = client.post("/api/contracts/upload",
                    data={"contact_id": str(pat.id), "title": "Custom deal", "signer_name": "Pat Owner",
                          "signer_email": "pat@owner.com"},
                    files={"file": ("deal.pdf", b"%PDF-1.4 hello", "application/pdf")})
    assert r.status_code == 201, r.text
    c = r.json()
    assert c["status"] == "draft" and c["links"]["edit_in_sign"] == "https://sign.test/admin/documents/doc2/edit"
    assert client.post("/api/contracts/upload",
                       data={"contact_id": str(pat.id), "title": "x", "signer_name": "P", "signer_email": "p@x.com"},
                       files={"file": ("x.pdf", b"not a pdf", "application/pdf")}).status_code == 400


def test_webhook_follows_signing_to_completion_once(sign, client, app, pat, db):
    cid = send(client, pat).json()["id"]
    site = TestClient(app)
    recipient = {"id": "r1", "name": "Pat Owner", "email": "pat@owner.com"}
    assert signed_post(site, event("recipient.viewed", "r1", {"recipient": recipient})).status_code == 200
    assert signed_post(site, event("recipient.signed", "r1", {"recipient": recipient, "signedAt": "2026-12-16T11:05:00Z"})).status_code == 200
    r = signed_post(site, event("document.completed", "doc1", {"title": "Website build agreement"}, at="2026-12-16T11:06:00Z"))
    assert r.json()["status"] == "completed"
    # TRACE.SIGN retries: stored once, nothing repeated
    assert signed_post(site, event("document.completed", "doc1", {})).json()["duplicate"] is True
    # an older "sent" arriving late never moves it backwards
    signed_post(site, event("document.sent", "doc1", {}, at="2026-12-16T09:00:00Z"))

    c = client.get(f"/api/contracts/{cid}").json()
    assert c["status"] == "completed" and c["signed_count"] == 1
    assert c["recipients"][0]["viewed_at"] and c["recipients"][0]["signed_at"] == "2026-12-16T11:05:00Z"
    assert c["links"]["signed_pdf"] == f"/api/contracts/{cid}/pdf?which=completed"
    assert db.scalar(select(Contract.completed_at).where(Contract.id == cid)) is not None
    assert len(db.scalars(select(ContractEvent).where(ContractEvent.contract_id == cid)).all()) == 4
    acts = db.scalars(select(CrmActivity.summary).where(CrmActivity.contact_id == pat.id)).all()
    assert "Pat Owner signed: Website build agreement" in acts
    assert acts.count("Contract signed by everyone: Website build agreement") == 1
    bell = db.scalars(select(Notification).where(Notification.kind == "contract")).all()
    assert len(bell) == 1 and bell[0].title == "Contract signed: Pat Owner" and bell[0].data["contract_id"] == cid

    pdf = client.get(f"/api/contracts/{cid}/pdf")
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    assert "(signed).pdf" in pdf.headers["content-disposition"]


def test_webhook_needs_a_valid_fresh_signature(sign, app, pat):
    site = TestClient(app)
    ev = event("document.completed", "doc1", {})
    assert signed_post(site, ev, secret="whsec_wrong_secret_000000000000").status_code == 401
    assert signed_post(site, ev, ts=int(time.time()) - 3600).status_code == 401
    assert site.post("/api/contracts/webhook", content=b"{}").status_code == 401


def test_unknown_documents_are_ignored_but_crm_prospects_are_picked_up(sign, app, pat, db):
    site = TestClient(app)
    other = event("document.sent", "x", {"documentId": "elsewhere"})
    assert signed_post(site, other).json()["ignored"] is True
    mine = event("document.sent", "y", {"documentId": "doc7", "externalRef": f"crm-contact:{pat.id}", "title": "Made in Sign",
                                        "recipients": [{"id": "r1", "name": "Pat", "email": "pat@owner.com", "order": 1}]})
    assert signed_post(site, mine).json()["status"] == "sent"
    c = db.scalar(select(Contract).where(Contract.sign_document_id == "doc7"))
    assert c.contact_id == pat.id and c.title == "Made in Sign"


def test_decline_and_void(sign, client, app, pat, db):
    cid = send(client, pat).json()["id"]
    site = TestClient(app)
    signed_post(site, event("recipient.declined", "r1", {"recipient": {"id": "r1", "name": "Pat Owner"}, "reason": "Price"}))
    signed_post(site, event("document.declined", "doc1", {"declinedBy": "pat@owner.com"}))
    c = client.get(f"/api/contracts/{cid}").json()
    assert c["status"] == "declined" and c["decline_reason"] == "Price"
    assert client.post(f"/api/contracts/{cid}/void", json={}).status_code == 400  # already finished

    db.query(Contract).delete()
    db.commit()
    cid = send(client, pat).json()["id"]
    r = client.post(f"/api/contracts/{cid}/void", json={"reason": "Wrong price"})
    assert r.status_code == 200 and r.json()["status"] == "voided"
    assert client.get("/api/contracts", params={"status": "closed"}).json()["total"] == 1


def test_viewers_can_read_but_not_send(sign, app, client, pat):
    from tests.conftest import login, make_user
    make_user("viewer@trace.studio", role="viewer")
    viewer = login(app, "viewer@trace.studio")
    assert viewer.get("/api/contracts").status_code == 200
    assert send(viewer, pat).status_code == 403
