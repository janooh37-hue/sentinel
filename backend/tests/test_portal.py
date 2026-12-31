"""The employee page: sign-in, own data only, requests, and its separation from the staff app."""

from __future__ import annotations

import hashlib
import io
import json
import secrets
from collections.abc import Iterator
from datetime import date, timedelta
from importlib import import_module
from pathlib import Path
from typing import Any

import cbor2
import pymupdf
import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import select
from sqlalchemy.orm import Session
from webauthn.helpers import bytes_to_base64url as b64

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.api.v1 import portal as portal_api
from app.config import get_settings
from app.core.clock import utcnow
from app.db.models import (
    AuditLog,
    Employee,
    Leave,
    OutboundMessage,
    PortalCode,
    PortalRequest,
    PortalSession,
    User,
    VaultFile,
    Violation,
)
from app.db.session import get_db
from app.main import create_app
from app.portal_main import create_portal_app
from app.services import (
    notification_service,
    openwa_client,
    photo_service,
    portal_service,
    push_service,
    scheduler_service,
)

SENT: list[tuple[str, str]] = []
HOST = "helpdesk.test"
ID = "4321"
FULL_ID = "784199012344321"
IBAN = "AE070331234567890123456"
# Mobiles the pretend gateway says have no WhatsApp; None means it cannot say.
WHATSAPP: dict[str, bool | None] = {}


@pytest.fixture(autouse=True)
def _portal(api_db: Session, monkeypatch: pytest.MonkeyPatch, tmp_path: Any) -> Iterator[None]:
    SENT.clear()
    WHATSAPP.clear()
    portal_service._whatsapp_known.clear()
    monkeypatch.setattr(openwa_client, "is_registered", lambda phone: WHATSAPP.get(phone, True))
    monkeypatch.setattr(get_settings(), "openwa_enabled", True)
    monkeypatch.setattr(get_settings(), "portal_host", HOST)
    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    (tmp_path / "logs").mkdir()

    def send(phone: str, text: str) -> openwa_client.SendResult:
        SENT.append((phone, text))
        return openwa_client.SendResult(ok=True)

    monkeypatch.setattr(openwa_client, "send", send)
    monkeypatch.setattr(
        portal_service, "issue_code_in_background", lambda n: portal_service.issue_code(api_db, n)
    )
    monkeypatch.setattr(portal_service, "announce_sign_in", lambda *_a: None)
    portal_api.code_limiter.reset()
    portal_api.sign_in_limiter.reset()
    yield


def _employee(
    db: Session, gid: str, contact: str | None = "0501234567", uae_id: str | None = None
) -> Employee:
    row = Employee(
        id=gid,
        name_en=f"Name {gid}",
        status="Active",
        contact=contact,
        msg_language="en",
        uae_id_no="784-1990-1234432-1" if uae_id is None else uae_id,
        doj=date(2020, 1, 1),
    )
    db.add(row)
    db.commit()
    return row


def _client(db: Session, staff: User | None = None) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    if staff is not None:
        app.dependency_overrides[get_current_user] = lambda: staff
    return TestClient(app)


def _page(db: Session) -> TestClient:
    app = create_portal_app()
    app.dependency_overrides[get_db] = lambda: db
    return TestClient(app, base_url=f"https://{HOST}")


def _staff(db: Session, role: str = "admin") -> User:
    user = User(email=f"{role}@test.ae", password_hash="x", role=role, status="active")
    db.add(user)
    db.commit()
    return user


def _code() -> str:
    return SENT[-1][1].split(": ")[1][:6]


def _sign_in(db: Session, gid: str) -> TestClient:
    client = _page(db)
    assert client.post("/api/v1/portal/code", json={"employee_number": gid}).status_code == 200
    body = {"employee_number": gid, "code": _code()}
    assert client.post("/api/v1/portal/code/check", json=body).json() == {"needs_id": True}
    response = client.post("/api/v1/portal/sign-in", json={**body, "id_digits": ID})
    assert response.status_code == 204, response.text
    return client


class _Phone:
    """A phone that answers WebAuthn questions with a real key."""

    def __init__(self, origin: str = f"https://{HOST}", verified: bool = True) -> None:
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.id = secrets.token_bytes(32)
        self.origin = origin
        self.flags = 0x05 if verified else 0x01
        self.count = 0

    def _client_data(self, kind: str, options: dict[str, Any]) -> bytes:
        return json.dumps(
            {"type": kind, "challenge": options["challenge"], "origin": self.origin}
        ).encode()

    def _auth_data(self, flags: int) -> bytes:
        self.count += 1
        return (
            hashlib.sha256(HOST.encode()).digest() + bytes([flags]) + self.count.to_bytes(4, "big")
        )

    def _answer(self, response: dict[str, bytes]) -> dict[str, Any]:
        return {
            "id": b64(self.id),
            "rawId": b64(self.id),
            "type": "public-key",
            "response": {name: b64(value) for name, value in response.items()},
        }

    def set_up(self, options: dict[str, Any]) -> dict[str, Any]:
        point = self.key.public_key().public_numbers()
        cose = {
            1: 2,
            3: -7,
            -1: 1,
            -2: point.x.to_bytes(32, "big"),
            -3: point.y.to_bytes(32, "big"),
        }
        auth = self._auth_data(self.flags | 0x40) + bytes(16) + len(self.id).to_bytes(2, "big")
        auth += self.id + cbor2.dumps(cose)
        return self._answer(
            {
                "clientDataJSON": self._client_data("webauthn.create", options),
                "attestationObject": cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth}),
            }
        )

    def unlock(self, options: dict[str, Any]) -> dict[str, Any]:
        client, auth = self._client_data("webauthn.get", options), self._auth_data(self.flags)
        signed = auth + hashlib.sha256(client).digest()
        return self._answer(
            {
                "clientDataJSON": client,
                "authenticatorData": auth,
                "signature": self.key.sign(signed, ec.ECDSA(hashes.SHA256())),
            }
        )


def _set_up(client: TestClient, phone: _Phone) -> int:
    options = client.post("/api/v1/portal/phones/options").json()["options"]
    return client.post(
        "/api/v1/portal/phones", json={"credential": phone.set_up(options)}
    ).status_code


def _unlock(client: TestClient, phone: _Phone) -> int:
    asked = client.post("/api/v1/portal/unlock/options", json={"credential_id": b64(phone.id)})
    answer = {"credential": phone.unlock(asked.json()["options"])}
    first = client.post("/api/v1/portal/unlock", json=answer).status_code
    again = _page_of(client).post("/api/v1/portal/unlock", json=answer).status_code
    assert again == 401  # an answer works once
    return first


def _page_of(client: TestClient) -> TestClient:
    return TestClient(client.app, base_url=f"https://{HOST}")


def _photo() -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (60, 40), "white").save(out, "JPEG")
    return out.getvalue()


def _pdf(pages: int = 1, **save: Any) -> bytes:
    with pymupdf.open() as doc:
        for n in range(pages):
            doc.new_page().insert_text((72, 72), f"page {n} secret text")
        doc.embfile_add("hidden.txt", b"hidden")
        return bytes(doc.tobytes(**save))


def _ask(
    client: TestClient,
    key: str,
    values: dict[str, str],
    papers: dict[str, bytes] | None = None,
    lacking: list[str] | None = None,
) -> Any:
    papers = papers or {}
    return client.post(
        f"/api/v1/portal/services/{key}",
        data={"values": json.dumps(values), "paper_keys": list(papers), "lacking": lacking or []},
        files=[("papers", (name, data)) for name, data in papers.items()] or None,
    )


def _way(client: TestClient, number: str) -> str:
    answer = client.post("/api/v1/portal/code", json={"employee_number": number})
    return str(answer.json()["way"])


def test_code_goes_only_to_the_registered_mobile_and_is_never_stored(api_db: Session) -> None:
    _employee(api_db, "G9001")
    client = _page(api_db)
    assert _way(client, "٩٠٠١") == "code"
    assert [phone for phone, _ in SENT] == ["+971501234567"]
    code = _code()
    stored = api_db.scalars(select(PortalCode)).one()
    assert code not in (stored.code_hash, stored.phone_hash)
    assert api_db.scalars(select(OutboundMessage)).all() == []


def test_explicit_t_number_is_not_the_g_employee_with_the_same_digits(api_db: Session) -> None:
    _employee(api_db, "G0123")
    _employee(api_db, "T0123", contact="0507654321")
    page = _sign_in(api_db, "t ٠١٢٣")
    assert page.get("/api/v1/portal/me").json()["employee_id"] == "T0123"
    office = _client(api_db, _staff(api_db))
    url = "/api/v1/employee-requests/page/send"
    assert office.post(url, json={"employee_id": "T0123"}).status_code == 204
    assert [phone for phone, _ in SENT] == ["+971507654321"] * 2
    assert _way(page, "X0123") == "office"
    assert _sign_in(api_db, "0123").get("/api/v1/portal/me").json()["employee_id"] == "G0123"


def test_open_page_cannot_submit_under_a_replaced_cookie(api_db: Session) -> None:
    _employee(api_db, "G9001")
    _employee(api_db, "G9002", contact="0507654321")
    original = _sign_in(api_db, "G9001")
    other = _sign_in(api_db, "G9002")
    base = "/api/v1/portal"
    marker = original.get(f"{base}/me").headers.get("X-Portal-Page", "")
    headers = {"X-Portal-Page": marker}
    body = {"mobile": "0509876543"}
    assert other.post(f"{base}/mobile", headers=headers, json=body).status_code == 401
    assert marker and marker != original.cookies[portal_api.COOKIE]
    assert other.get(f"{base}/me", headers=headers).status_code == 401
    assert other.post(f"{base}/logout", headers=headers).status_code == 401
    assert other.get(f"{base}/requests").json() == []
    assert original.post(f"{base}/mobile", headers=headers, json=body).status_code == 201


def test_no_code_for_people_who_left_or_have_no_mobile(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    gone = _employee(api_db, "G9002")
    gone.status = "Resigned"
    gone.end_date = date(2026, 1, 1)
    api_db.commit()
    portal_service.issue_code(api_db, "G9001")
    portal_service.issue_code(api_db, "G9002")
    assert SENT == []


def test_code_limits_and_only_the_newest_works(api_db: Session) -> None:
    _employee(api_db, "G9001")
    portal_service.issue_code(api_db, "G9001")
    first = _code()
    portal_service.issue_code(api_db, "G9001")
    assert len(SENT) == 1  # within a minute

    def age(minutes: int) -> None:
        for row in api_db.scalars(select(PortalCode)):
            row.created_at -= timedelta(minutes=minutes)
        api_db.commit()

    for _ in range(6):
        age(2)
        portal_service.issue_code(api_db, "G9001")
    assert len(SENT) == portal_service.MAX_CODES_PER_HOUR
    if first != _code():
        with pytest.raises(AppError):
            portal_service.sign_in(api_db, "G9001", first, ID)
    portal_service.sign_in(api_db, "G9001", _code(), ID)


def test_code_dies_after_five_wrong_tries_after_use_and_after_ten_minutes(api_db: Session) -> None:
    _employee(api_db, "G9001")

    def attempt(code: str) -> str | None:
        try:
            return portal_service.sign_in(api_db, "G9001", code, ID)[0]
        except AppError as error:
            assert error.code == "PORTAL_CODE_WRONG"
            return None

    def fresh() -> str:
        for row in api_db.scalars(select(PortalCode)):
            row.created_at -= timedelta(days=2)
        api_db.commit()
        portal_service.issue_code(api_db, "G9001")
        return _code()

    code = fresh()
    wrong = "000000" if code != "000000" else "111111"
    for _ in range(portal_service.MAX_CODE_TRIES):
        assert attempt(wrong) is None
    assert attempt(code) is None

    code = fresh()
    assert attempt(code)
    assert attempt(code) is None

    code = fresh()
    api_db.scalars(select(PortalCode).order_by(PortalCode.id.desc())).first().expires_at = (  # type: ignore[union-attr]
        utcnow() - timedelta(seconds=1)
    )
    api_db.commit()
    assert attempt(code) is None


def test_a_person_sees_only_their_own_data(api_db: Session) -> None:
    _employee(api_db, "G9001")
    _employee(api_db, "G9002", contact="0507654321")
    for gid in ("G9001", "G9002"):
        api_db.add(
            Leave(
                employee_id=gid,
                leave_type=f"Leave {gid}",
                start_date=date(2026, 1, 1),
                end_date=date(2026, 1, 2),
                days=2,
            )
        )
        api_db.add(
            Violation(
                employee_id=gid,
                violation_type=f"Late {gid}",
                date=date(2026, 1, 1),
                description="names a colleague",
            )
        )
        api_db.add(PortalRequest(employee_id=gid, kind="other", details={"message": gid}))
    api_db.commit()
    mine = _sign_in(api_db, "G9001")
    for path in ("me", "leaves", "violations", "requests", "attendance", "phones"):
        response = mine.get(f"/api/v1/portal/{path}?employee_id=G9002")
        assert response.status_code == 200, path
        assert response.headers["cache-control"] == "no-store"
        assert "G9002" not in response.text
    me = mine.get("/api/v1/portal/me").json()
    # The digits that open the page are not on it.
    assert me["documents"][0]["number_hint"] is None
    assert ID not in json.dumps(me)
    assert "501234567" not in json.dumps(me)
    assert "colleague" not in mine.get("/api/v1/portal/violations").text

    other = _sign_in(api_db, "G9002")
    assert _set_up(other, _Phone()) == 204
    theirs = other.get("/api/v1/portal/phones").json()[0]["id"]
    assert mine.post(f"/api/v1/portal/phones/{theirs}/remove").status_code == 404
    assert other.get("/api/v1/portal/me").status_code == 200


def test_office_can_reopen_requests_beyond_the_first_page(api_db: Session) -> None:
    _employee(api_db, "G9001")
    api_db.add_all(
        PortalRequest(
            employee_id="G9001", kind="letter", status="accepted", details={"message": str(i)}
        )
        for i in range(101)
    )
    api_db.add(PortalRequest(employee_id="G9001", kind="other", status="pending"))
    api_db.commit()
    office = _client(api_db, _staff(api_db))
    base = "/api/v1/employee-requests"
    first = office.get(base, params={"status": "accepted"}).json()
    second = office.get(base, params={"status": "accepted", "page": 2}).json()
    assert [item["details"]["message"] for item in second["items"]] == ["0"]
    assert first["next_page"] == 2 and second["next_page"] is None
    assert first["items"][-1]["details"]["message"] == "1"
    assert office.get(base).json()["items"][0]["status"] == "pending"
    assert office.get(base, params={"page": 0}).status_code == 422


def test_the_two_programs_share_no_route_and_no_sign_in(api_db: Session) -> None:
    _employee(api_db, "G9001")
    page = _sign_in(api_db, "G9001")
    for path in ("/login", "/api/v1/employees", "/api/v1/employee-requests", "/docs"):
        assert page.get(path).status_code == 404, path
    login = {"email": "a@b.ae", "password": "x"}
    assert page.post("/api/v1/auth/login", json=login).status_code == 404
    elsewhere = TestClient(page.app, base_url="https://gssg.test")
    assert elsewhere.get("/api/v1/portal/me").status_code == 404
    assert _client(api_db, _staff(api_db)).get("/api/v1/portal/me").status_code == 404
    manager = _client(api_db, _staff(api_db, "manager"))
    assert manager.get("/api/v1/employee-requests").status_code == 403


def test_the_emirates_id_is_needed_and_counts_as_a_try(api_db: Session) -> None:
    _employee(api_db, "G9001")
    page = _page(api_db)
    page.post("/api/v1/portal/code", json={"employee_number": "G9001"})
    body = {"employee_number": "G9001", "code": _code(), "id_digits": "0000"}
    for _ in range(portal_service.MAX_CODE_TRIES):
        wrong = page.post("/api/v1/portal/sign-in", json=body)
        assert wrong.json()["error"]["code"] == "PORTAL_ID_WRONG"
    right = page.post("/api/v1/portal/sign-in", json={**body, "id_digits": ID})
    assert right.status_code == 401
    assert "set-cookie" not in right.headers


def test_without_an_emirates_id_on_file_the_code_is_enough(api_db: Session) -> None:
    _employee(api_db, "G9001", uae_id="")
    page = _page(api_db)
    assert _way(page, "G9001") == "code"
    code = _code()
    body = {"employee_number": "G9001", "code": "000000" if code != "000000" else "111111"}
    assert page.post("/api/v1/portal/sign-in", json=body).status_code == 401
    body["code"] = code
    assert page.post("/api/v1/portal/code/check", json=body).json() == {"needs_id": False}
    assert page.post("/api/v1/portal/sign-in", json=body).status_code == 204
    assert page.get("/api/v1/portal/me").json()["documents"][0]["on_file"] is False


def test_the_way_in_follows_what_is_on_file(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _employee(api_db, "G9001")
    _employee(api_db, "G9002", contact="0507654321")
    _employee(api_db, "G9003", contact=None)
    _employee(api_db, "G9004", contact=None, uae_id="784-19")
    left = _employee(api_db, "G9005", contact=None)
    left.status = "Resigned"
    left.end_date = date(2026, 1, 1)
    api_db.commit()
    WHATSAPP["+971507654321"] = False
    page = _page(api_db)
    ways = {n: _way(page, n) for n in ("9001", "9002", "9003", "9004", "9005", "9999")}
    assert ways == {
        "9001": "code",
        "9002": "id",
        "9003": "id",
        "9004": "office",
        "9005": "office",
        "9999": "office",
    }
    assert len(SENT) == 1
    ready = _client(api_db, _staff(api_db)).get("/api/v1/employee-requests/readiness").json()
    assert ready == {
        "staff": 4,
        "ready": 3,
        "cannot": ["G9004"],
        "id_only": ["G9003"],
        "code_only": [],
    }
    # A gateway that cannot say, or is off, never opens the weaker way.
    portal_service._whatsapp_known.clear()
    WHATSAPP["+971507654321"] = None
    body = {"employee_number": "9002", "emirates_id": FULL_ID}
    assert page.post("/api/v1/portal/sign-in/id", json=body).status_code == 401
    monkeypatch.setattr(get_settings(), "openwa_enabled", False)
    assert page.post("/api/v1/portal/sign-in/id", json=body).status_code == 401


def test_the_emirates_id_alone_opens_only_where_no_code_can_arrive(api_db: Session) -> None:
    row = _employee(api_db, "G9001", contact=None)
    _employee(api_db, "G9002")
    page = _page(api_db)

    def attempt(number: str, emirates_id: str) -> Any:
        body = {"employee_number": number, "emirates_id": emirates_id}
        return page.post("/api/v1/portal/sign-in/id", json=body)

    # The right number of someone who has WhatsApp does not open their page.
    assert attempt("G9002", FULL_ID).json()["error"]["code"] == "PORTAL_ID_WRONG"
    assert attempt("G9001", "4321").json()["error"]["code"] == "PORTAL_ID_WRONG"
    waiting = attempt("G9001", "784-1990-1234432-1").json()
    assert waiting["state"] == "waiting"
    assert page.get("/api/v1/portal/me").status_code == 401
    # Asking again from the same phone is the same question.
    assert attempt("G9001", FULL_ID).json() == waiting
    _approve(api_db)
    assert attempt("G9001", FULL_ID).json()["state"] == "open"
    assert page.get("/api/v1/portal/me").json()["mobile_hint"] is None
    ways = [json.loads(log.payload or "{}").get("way") for log in api_db.scalars(select(AuditLog))]
    assert ways.count("emirates_id") == 1
    phone = _Phone()
    assert _set_up(page, phone) == 204
    assert _unlock(_page(api_db), phone) == 204
    # Once the office adds a mobile this way closes, with everything it opened.
    row.contact = "0509999999"
    api_db.commit()
    assert page.get("/api/v1/portal/me").status_code == 401
    assert _unlock(_page(api_db), phone) == 401
    assert attempt("G9001", FULL_ID).status_code == 401


def _approve(db: Session, answer: str = "accept", **body: Any) -> dict[str, Any]:
    """The office answers the newest phone that waits."""
    staff = db.scalars(select(User)).first() or _staff(db)
    office = _client(db, staff)
    waiting = office.get("/api/v1/employee-requests?status=pending").json()["items"][0]
    assert waiting["kind"] == "sign_in"
    done = office.post(f"/api/v1/employee-requests/{waiting['id']}/{answer}", json=body)
    assert done.status_code == 200
    return dict(waiting)


def _id_state(client: TestClient, number: str = "G9001") -> str:
    body = {"employee_number": number, "emirates_id": FULL_ID}
    return str(client.post("/api/v1/portal/sign-in/id", json=body).json().get("state"))


def test_the_office_approves_one_phone_and_not_the_person(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    mine, thief, new = _page(api_db), _page(api_db), _page(api_db)
    assert _id_state(mine) == "waiting"
    asked = _approve(api_db)
    assert set(asked["details"]) == {"device", "match"}
    assert _id_state(mine) == "open"
    key = _Phone()
    assert _set_up(mine, key) == 204

    # Someone else with the card is not let in by that approval.
    assert _id_state(thief) == "waiting"
    assert thief.get("/api/v1/portal/me").status_code == 401
    seen = mine.get("/api/v1/portal/requests").json()
    assert [row["status"] for row in seen] == ["pending", "accepted"]
    assert all("match" not in row["details"] for row in seen)
    _approve(api_db, "decline", reason="Not her phone")
    assert _id_state(thief) == "declined"
    assert mine.get("/api/v1/portal/me").status_code == 200

    # A new phone, once approved, shuts the old one out: page, fingerprint and card.
    assert _id_state(new) == "waiting"
    _approve(api_db)
    assert _id_state(new) == "open"
    assert mine.get("/api/v1/portal/me").status_code == 401
    assert _unlock(_page_of(mine), key) == 401
    # Three phones asked today; the next one waits until tomorrow.
    body = {"employee_number": "G9001", "emirates_id": FULL_ID}
    fourth = _page(api_db).post("/api/v1/portal/sign-in/id", json=body)
    assert fourth.json()["error"]["code"] == "PORTAL_ID_LOCKED"


def test_approving_one_phone_closes_competing_requests(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    other, chosen = _page(api_db), _page(api_db)
    assert _id_state(other) == "waiting"
    office = _client(api_db, _staff(api_db))
    base = "/api/v1/employee-requests"
    previous = office.get(base).json()["items"][0]["id"]
    assert _id_state(chosen) == "waiting"
    _approve(api_db)
    assert _id_state(chosen) == "open"
    assert office.post(f"{base}/{previous}/accept", json={}).status_code == 409
    assert office.get(f"{base}?status=pending").json()["items"] == []
    assert chosen.get("/api/v1/portal/me").status_code == 200
    assert _id_state(other) == "waiting"


def test_a_waiting_phone_alerts_those_who_may_answer_once(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _employee(api_db, "G9001", contact=None)
    office, other = _staff(api_db), _staff(api_db, "manager")
    pushed: list[tuple[int, dict[str, tuple[str, str]], str]] = []
    monkeypatch.setattr(
        push_service,
        "send_to_user",
        lambda _db, user_id, messages, url, **_kw: pushed.append((user_id, messages, url)),
    )

    def tick() -> list[int]:
        pushed.clear()
        for user in (office, other):
            scheduler_service._notify_user(api_db, user)
        return [user_id for user_id, _, _ in pushed]

    def waiting(user: User) -> int:
        return notification_service.relevant_counts(api_db, user).portal_phones

    assert tick() == []
    # The comparison number must not also occur in the synthetic employee's name.
    monkeypatch.setattr(secrets, "randbelow", lambda _limit: 3821)
    page = _page(api_db)
    match = page.post(
        "/api/v1/portal/sign-in/id", json={"employee_number": "G9001", "emirates_id": FULL_ID}
    ).json()["match"]
    assert (waiting(office), waiting(other)) == (1, 0)
    assert tick() == [office.id]
    _, messages, url = pushed[0]
    assert url == "/employee-requests"
    assert "Name G9001" in messages["en"][1]
    # The number is for asking the employee, so an alert never gives it away.
    assert match not in json.dumps(messages, ensure_ascii=False)
    assert tick() == []
    _approve(api_db)
    assert waiting(office) == 0
    assert tick() == []
    # Another phone is a new alert.
    assert _id_state(_page(api_db)) == "waiting"
    assert tick() == [office.id]


def test_removing_an_approved_phone_ends_its_approval(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    page = _page(api_db)
    assert _id_state(page) == "waiting"
    _approve(api_db)
    assert _id_state(page) == "open"
    assert _set_up(page, _Phone()) == 204
    phone = page.get("/api/v1/portal/phones").json()[0]["id"]
    assert page.post(f"/api/v1/portal/phones/{phone}/remove").status_code == 204
    assert _id_state(page) == "waiting"


def test_removing_id_approval_closes_later_sessions_and_other_keys(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    phone = _page(api_db)
    assert _id_state(phone) == "waiting"
    _approve(api_db)
    assert _id_state(phone) == "open"
    assert _set_up(phone, _Phone()) == 204
    key = phone.get("/api/v1/portal/phones").json()[0]["id"]
    assert _id_state(phone) == "open"
    other_key = _Phone()
    assert _set_up(phone, other_key) == 204
    assert _id_state(phone) == "open"
    assert phone.post(f"/api/v1/portal/phones/{key}/remove").status_code == 204
    assert phone.get("/api/v1/portal/me").status_code == 401
    assert _unlock(_page(api_db), other_key) == 401


def test_removing_a_key_keeps_a_different_phone_waiting(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    first, other = _page(api_db), _page(api_db)
    assert _id_state(first) == "waiting"
    _approve(api_db)
    assert _id_state(first) == "open"
    assert _set_up(first, _Phone()) == 204
    key = first.get("/api/v1/portal/phones").json()[0]["id"]
    assert _id_state(other) == "waiting"
    assert first.post(f"/api/v1/portal/phones/{key}/remove").status_code == 204
    _approve(api_db)
    assert _id_state(other) == "open"


def test_a_profile_photo_changes_only_when_the_office_accepts(api_db: Session) -> None:
    _employee(api_db, "G9001")
    _employee(api_db, "G9002", contact="0507654321")
    photo_service.save_photo(api_db, "G9001", "old.jpg", b"old photo")
    page = _sign_in(api_db, "G9001")
    old = page.get("/api/v1/portal/me").json()["photo_version"]

    def send(data: bytes) -> Any:
        return page.post("/api/v1/portal/photo", files={"file": ("me.jpg", data, "image/jpeg")})

    assert send(_pdf()).status_code == 422
    first = send(_photo()).json()["id"]
    assert send(_photo()).json()["error"]["code"] == "PORTAL_ALREADY_SENT"
    assert page.get("/api/v1/portal/photo").content == b"old photo"
    office = _client(api_db, _staff(api_db))
    waiting = office.get("/api/v1/employee-requests").json()["items"][0]
    assert waiting["current_photo_version"] == old
    base = "/api/v1/employee-requests"
    assert office.post(f"{base}/{first}/decline", json={"reason": "Too dark"}).status_code == 200
    assert page.get("/api/v1/portal/photo").content == b"old photo"

    second = send(_photo()).json()["id"]
    assert office.post(f"{base}/{second}/accept", json={}).status_code == 200
    assert page.get("/api/v1/portal/photo").content.startswith(b"\xff\xd8")
    assert page.get("/api/v1/portal/me").json()["photo_version"] != old
    assert list((get_settings().data_dir / "portal_files").iterdir()) == []
    # Nobody else's page shows it.
    assert _sign_in(api_db, "G9002").get("/api/v1/portal/photo").status_code == 404


def test_five_wrong_emirates_ids_close_that_way_for_a_day(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    wrong = "784199012344320"
    for _ in range(portal_service.MAX_ID_TRIES_PER_DAY):
        with pytest.raises(AppError, match="not correct"):
            portal_service.sign_in_with_id(api_db, "G9001", wrong, "phone", "iPhone")
    with pytest.raises(AppError) as locked:
        portal_service.sign_in_with_id(api_db, "G9001", FULL_ID, "phone", "iPhone")
    assert locked.value.code == "PORTAL_ID_LOCKED"
    for row in api_db.scalars(select(portal_service.PortalIdTry)):
        row.created_at -= timedelta(days=1)
    api_db.commit()
    answer, _ = portal_service.sign_in_with_id(api_db, "G9001", FULL_ID, "phone", "iPhone")
    assert answer.state == "waiting"


def test_the_page_says_when_it_was_opened_before(api_db: Session) -> None:
    _employee(api_db, "G9001", contact=None)
    page = _page(api_db)
    assert _id_state(page) == "waiting"
    _approve(api_db)
    assert _id_state(page) == "open"
    assert page.get("/api/v1/portal/me").json()["last_opened"] is None
    assert _id_state(page) == "open"
    assert page.get("/api/v1/portal/me").json()["last_opened"] is not None


def test_a_flood_of_codes_stops_before_the_number_is_blocked(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(portal_service, "MAX_CODES_PER_HOUR_FOR_ALL", 1)
    _employee(api_db, "G9001")
    _employee(api_db, "G9002", contact="0507654321")
    page = _page(api_db)
    assert page.post("/api/v1/portal/code", json={"employee_number": "G9001"}).status_code == 200
    full = page.post("/api/v1/portal/code", json={"employee_number": "G9002"})
    assert full.json()["error"]["code"] == "PORTAL_BUSY"
    assert len(SENT) == 1


def test_queued_sends_share_the_hourly_limit(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(portal_service, "MAX_CODES_PER_HOUR_FOR_ALL", 1)
    queued: list[str] = []
    monkeypatch.setattr(portal_service, "issue_code_in_background", queued.append)
    _employee(api_db, "G9001")
    _employee(api_db, "G9002", contact="0507654321")
    page = _page(api_db)
    assert _way(page, "9001") == _way(page, "9002") == "code"
    for number in queued:
        portal_service.issue_code(api_db, number)
    assert [phone for phone, _ in SENT] == ["+971501234567"]
    assert api_db.scalars(select(PortalCode.employee_id)).all() == ["G9001"]


def test_retiring_the_oldest_key_closes_its_page(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(portal_service, "MAX_PHONES", 1)
    _employee(api_db, "G9001")
    first = _sign_in(api_db, "G9001")
    assert _set_up(first, _Phone()) == 204
    api_db.scalars(select(PortalCode)).one().created_at -= timedelta(minutes=2)
    api_db.commit()
    second = _sign_in(api_db, "G9001")
    assert _set_up(second, _Phone()) == 204
    assert first.get("/api/v1/portal/me").status_code == 401
    assert second.get("/api/v1/portal/me").status_code == 200


def test_the_phone_opens_the_page_after_it_was_set_up(api_db: Session) -> None:
    _employee(api_db, "G9001")
    page, phone = _sign_in(api_db, "G9001"), _Phone()
    assert _set_up(page, phone) == 204
    assert page.get("/api/v1/portal/phones").json()[0]["current"] is True
    later = _page(api_db)
    assert later.get("/api/v1/portal/me").status_code == 401
    assert _unlock(later, phone) == 204
    assert later.get("/api/v1/portal/me").json()["employee_id"] == "G9001"
    # A page opened by a phone cannot add another phone: that needs a new code.
    assert later.post("/api/v1/portal/phones/options").status_code == 401


@pytest.mark.parametrize("why", ["stranger", "other_site", "no_fingerprint", "removed", "mobile"])
def test_a_phone_that_must_not_open_the_page(api_db: Session, why: str) -> None:
    row = _employee(api_db, "G9001")
    page, phone = _sign_in(api_db, "G9001"), _Phone()
    assert _set_up(page, phone) == 204
    if why == "stranger":
        thief = _Phone()
        thief.id = phone.id
        phone = thief
    elif why == "other_site":
        phone.origin = "https://he1pdesk.test"
    elif why == "no_fingerprint":
        phone.flags = 0x01
    elif why == "removed":
        mine = page.get("/api/v1/portal/phones").json()[0]["id"]
        assert page.post(f"/api/v1/portal/phones/{mine}/remove").status_code == 204
        assert page.get("/api/v1/portal/me").status_code == 401
    else:
        row.contact = "0509999999"
        api_db.commit()
    assert _unlock(_page(api_db), phone) == 401


def test_phone_setup_cannot_outlive_the_session_that_started_it(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _employee(api_db, "G9001")
    page = _sign_in(api_db, "G9001")
    key = _Phone()
    verify = portal_service.webauthn.verify_registration_response

    def revoke_during_verification(**kwargs: Any) -> Any:
        result = verify(**kwargs)
        with Session(api_db.get_bind()) as other:
            portal_service.close_session(other, other.scalars(select(PortalSession)).one())
        return result

    monkeypatch.setattr(
        portal_service.webauthn, "verify_registration_response", revoke_during_verification
    )
    assert _set_up(page, key) == 401
    assert _unlock(_page(api_db), key) == 401


def test_setting_up_needs_the_fingerprint_and_a_recent_code(api_db: Session) -> None:
    _employee(api_db, "G9001")
    page = _sign_in(api_db, "G9001")
    assert _set_up(page, _Phone(verified=False)) == 400
    assert _set_up(page, _Phone(origin="https://he1pdesk.test")) == 400
    session = api_db.scalars(select(PortalSession)).one()
    session.created_at -= portal_service.SETUP_WINDOW + timedelta(seconds=1)
    api_db.commit()
    assert page.post("/api/v1/portal/phones/options").status_code == 401


@pytest.mark.parametrize("change", ["mobile", "left", "signed_out", "idle", "old"])
def test_an_open_page_closes(api_db: Session, change: str) -> None:
    row = _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")
    if change == "mobile":
        row.contact = "0509999999"
    elif change == "left":
        row.status = "Resigned"
        row.end_date = date(2026, 1, 1)
    elif change == "idle":
        api_db.scalars(select(PortalSession)).one().last_seen_at -= portal_service.IDLE
    elif change == "old":
        api_db.scalars(select(PortalSession)).one().created_at -= portal_service.LONGEST
    else:
        token = client.cookies[portal_api.COOKIE]
        assert client.post("/api/v1/portal/logout").status_code == 204
        client.cookies.set(portal_api.COOKIE, token)
    api_db.commit()
    assert client.get("/api/v1/portal/me").status_code == 401


@pytest.mark.parametrize("change", ["mobile", "id", "left"])
def test_restoring_an_employee_record_never_reopens_old_access(
    api_db: Session, change: str
) -> None:
    # Exercise the migration itself, including the inverse, not just ORM metadata.
    migration = import_module("app.db.migrations.versions.0162_employee_page")
    with Operations.context(MigrationContext.configure(api_db.connection())):
        migration.downgrade()
        migration.upgrade()
    api_db.commit()
    employee = _employee(api_db, "G9001")
    page = _sign_in(api_db, employee.id)
    key = _Phone()
    assert _set_up(page, key) == 204
    api_db.scalars(select(PortalCode)).one().created_at -= timedelta(minutes=2)
    api_db.commit()
    assert _way(page, "9001") == "code"
    code = _code()
    original = employee.contact, employee.uae_id_no, employee.status
    if change == "mobile":
        employee.contact = "0507654321"
    elif change == "id":
        employee.uae_id_no = "784-1990-1234432-2"
    else:
        employee.status = "Resigned"
        employee.end_date = date(2026, 1, 1)
    api_db.commit()
    employee.contact, employee.uae_id_no, employee.status = original
    employee.end_date = None
    api_db.commit()
    assert page.get("/api/v1/portal/me").status_code == 401
    assert _unlock(_page(api_db), key) == 401
    body = {"employee_number": "G9001", "code": code, "id_digits": ID}
    assert page.post("/api/v1/portal/sign-in", json=body).status_code == 401
    with Operations.context(MigrationContext.configure(api_db.connection())):
        migration.downgrade()
    employee.contact = "0509999999"
    api_db.commit()  # No trigger left referring to dropped tables.


def test_a_new_mobile_changes_the_record_only_when_the_office_accepts(api_db: Session) -> None:
    row = _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")
    body = {"mobile": "٠٥٠ 765 4321"}  # noqa: RUF001
    sent = client.post("/api/v1/portal/mobile", json=body)
    assert sent.status_code == 201
    assert sent.json()["details"]["value"] == "4321"
    assert client.post("/api/v1/portal/mobile", json=body).status_code == 409
    assert client.post("/api/v1/portal/mobile", json={"mobile": "12"}).status_code == 422
    api_db.refresh(row)
    assert row.contact == "0501234567"
    admin = _client(api_db, _staff(api_db))
    url = f"/api/v1/employee-requests/{sent.json()['id']}/accept"
    waiting = admin.get("/api/v1/employee-requests").json()["items"][0]
    assert waiting["call_mobile"] == "+971501234567"
    refused = admin.post(url, json={})
    assert refused.json()["error"]["code"] == "PORTAL_IDENTITY_FIRST"
    SENT.clear()
    called = {"identity_checked": True}
    assert admin.post(url, json=called).status_code == 200
    assert admin.post(url, json=called).status_code == 409
    api_db.refresh(row)
    assert row.contact == "+971507654321"
    # The old number is told, in case someone else asked.
    assert [phone for phone, _ in SENT] == ["+971501234567"]
    # The new number needs a new sign-in.
    assert client.get("/api/v1/portal/me").status_code == 401


def test_a_salary_transfer_needs_its_papers_and_a_call(api_db: Session) -> None:
    row = _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")
    values = {"bank_name": "New Bank", "iban": "ae07 0331 2345 6789 0123 456"}
    letter = {"iban_letter": _pdf()}
    assert _ask(client, "salary_transfer", values).json()["error"]["code"] == "PORTAL_PAPER"
    assert _ask(client, "salary_transfer", values, letter).status_code == 422
    swapped = {**values, "iban": "AE070331234567890123465"}
    papers = {**letter, "old_bank_clearance": _photo()}
    wrong = _ask(client, "salary_transfer", swapped, papers)
    assert wrong.json()["error"]["code"] == "PORTAL_IBAN"

    without = _ask(client, "salary_transfer", values, letter, ["old_bank_clearance"])
    assert without.json()["details"]["lacks"] == ["old_bank_clearance"]
    sent = _ask(client, "salary_transfer", values, papers)
    assert sent.status_code == 201
    assert sent.json()["details"]["iban"] == "3456"
    assert client.get("/api/v1/portal/me").json()["pending_fields"] == ["iban"]

    admin = _client(api_db, _staff(api_db))
    base = f"/api/v1/employee-requests/{sent.json()['id']}"
    waiting = admin.get("/api/v1/employee-requests").json()["items"][0]
    assert waiting["needs_identity"] is True
    assert waiting["files"] == [
        {"key": "iban_letter", "is_pdf": True},
        {"key": "old_bank_clearance", "is_pdf": False},
    ]
    assert admin.post(f"{base}/accept", json={}).status_code == 422
    api_db.refresh(row)
    assert row.iban is None
    assert admin.post(f"{base}/accept", json={"identity_checked": True}).status_code == 200
    api_db.refresh(row)
    assert row.iban == IBAN
    # The papers stay for the office form that is opened next.
    pdf = admin.get(f"{base}/files/iban_letter")
    assert pdf.headers["content-type"] == "application/pdf"
    assert admin.get(f"{base}/files/other").status_code == 404
    assert client.get(f"{base}/files/iban_letter").status_code == 404


def test_only_what_is_seen_is_kept_of_a_pdf(api_db: Session) -> None:
    _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")

    def send(data: bytes) -> Any:
        return _ask(client, "other", {"message": "Look"}, {"attachment": data})

    assert send(_pdf(2)).status_code == 201
    kept = next((get_settings().data_dir / "portal_files").iterdir()).read_bytes()
    with pymupdf.open(stream=kept, filetype="pdf") as doc:
        assert doc.page_count == 2
        assert doc.embfile_count() == 0
        assert doc[0].get_text() == ""
        assert len(doc[0].get_images()) == 1
    locked = _pdf(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="1", owner_pw="2")
    assert send(locked).json()["error"]["code"] == "PORTAL_PDF_LOCKED"
    assert send(_pdf(11)).json()["error"]["code"] == "PORTAL_PDF_LONG"
    assert send(b"%PDF-1.7 broken").json()["error"]["code"] == "PORTAL_PHOTO"
    big = b"%PDF-" + bytes(portal_service.MAX_FILE_BYTES)
    assert send(big).json()["error"]["code"] == "PORTAL_FILE_BIG"


@pytest.mark.parametrize(
    ("key", "values"),
    [
        ("unknown", {}),
        ("leave", {"leave_type": "Annual Leave", "start_date": "2027-01-05"}),
        (
            "leave",
            {"leave_type": "Annual Leave", "start_date": "2027-01-05", "end_date": "2027-01-04"},
        ),
        ("letter", {"letter_type": "anything"}),
        ("loan", {"loan_amount": "-5", "loan_duration": "3", "loan_purpose": "x"}),
        ("other", {"message": "x", "status": "accepted"}),
    ],
)
def test_incomplete_or_unknown_requests_are_refused(
    api_db: Session, key: str, values: dict[str, str]
) -> None:
    _employee(api_db, "G9001")
    assert _ask(_sign_in(api_db, "G9001"), key, values).status_code in {404, 422}
    assert api_db.scalars(select(PortalRequest)).all() == []


def test_the_service_list_matches_the_office_forms(api_db: Session) -> None:
    """A renamed form field or paper would silently leave the office form empty."""
    from app.core import form_policy
    from app.services import template_service

    forms = {
        "leave": "Leave Application Form",
        "back_to_work": "Duty Resumption Form",
        "leave_permit": "Leave Permit Form",
        "salary_transfer": "Salary Transfer Request",
        "salary_advance": "Salary Advance Request Form",
        "loan": "Loan Request Form",
        "passport": "Passport Release Form",
    }
    for key, template in forms.items():
        fields = {field.key for field in template_service.get_template_fields(template).fields}
        service = portal_service.SERVICES[key]
        assert {f.key for f in service.fields} - {"message"} <= fields, key
        slots = {slot.key for slot in form_policy.attachment_slots_of(template)}
        assert {paper.key for paper in service.papers} <= slots, key
    letter = portal_service.SERVICES["letter"].fields[0]
    form = template_service.get_template_fields("HR Request Form").fields
    options = next(field.options for field in form if field.key == "doc_selections")
    assert set(letter.options) <= set(options or [])


def test_a_renewed_id_photo_is_filed_with_its_date(api_db: Session) -> None:
    row = _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")
    new_date = (date.today() + timedelta(days=700)).isoformat()

    def send(data: bytes, when: str, doc: str = "uae_id", number: str = "") -> Any:
        return client.post(
            "/api/v1/portal/documents",
            data={"doc_type": doc, "expiry_date": when, "number": number},
            files={"file": ("../../x.jpg", data, "image/jpeg")},
        )

    assert send(b"<script>not a photo", new_date).status_code == 422
    assert send(_photo(), "2020-01-01").status_code == 422
    sent = send(_photo(), new_date)
    assert sent.status_code == 201
    admin = _client(api_db, _staff(api_db))
    base = f"/api/v1/employee-requests/{sent.json()['id']}"
    assert admin.get(f"{base}/files/uae_id").headers["content-type"] == "image/jpeg"
    assert client.get(f"{base}/files/uae_id").status_code == 404
    assert admin.post(f"{base}/accept", json={}).json()["files"] == []
    api_db.refresh(row)
    assert row.uae_id_expiry is not None
    assert row.uae_id_expiry.isoformat() == new_date
    assert row.uae_id_no == "784-1990-1234432-1"
    assert api_db.scalars(select(VaultFile)).one().kind == "uae_id"
    assert list((get_settings().data_dir / "portal_files").iterdir()) == []

    # A renewed passport has a new number, saved with the date.
    assert send(_pdf(), new_date, "passport").json()["error"]["code"] == "PORTAL_PASSPORT_NUMBER"
    passport = send(_pdf(), new_date, "passport", "ab 123456").json()
    assert passport["details"]["number"] == "3456"
    base = f"/api/v1/employee-requests/{passport['id']}"
    assert admin.post(f"{base}/accept", json={}).status_code == 200
    api_db.refresh(row)
    assert row.passport_no == "AB123456"


def test_a_missing_emirates_id_number_comes_with_the_card(api_db: Session) -> None:
    row = _employee(api_db, "G9001", uae_id="")
    page = _page(api_db)
    assert _way(page, "G9001") == "code"
    signed = page.post("/api/v1/portal/sign-in", json={"employee_number": "9001", "code": _code()})
    assert signed.status_code == 204
    data = {"doc_type": "uae_id", "expiry_date": (date.today() + timedelta(days=90)).isoformat()}

    def send(number: str) -> Any:
        return page.post(
            "/api/v1/portal/documents",
            data={**data, "number": number},
            files={"file": ("x.jpg", _photo(), "image/jpeg")},
        )

    assert send("123").json()["error"]["code"] == "PORTAL_ID_NUMBER"
    sent = send(FULL_ID).json()
    assert FULL_ID[-5:] not in json.dumps(sent).replace("-", "")
    admin = _client(api_db, _staff(api_db))
    accepted = admin.post(f"/api/v1/employee-requests/{sent['id']}/accept", json={})
    assert accepted.status_code == 200
    api_db.refresh(row)
    assert row.uae_id_no == "784-1990-1234432-1"


def test_locked_preview_does_not_undo_a_decline_and_is_cleaned_later(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")
    sent = _ask(client, "other", {"message": "First"}, {"attachment": _photo()}).json()
    folder = get_settings().data_dir / "portal_files"
    locked = next(folder.iterdir())
    kept = _ask(client, "other", {"message": "Second"}, {"attachment": _photo()}).json()
    admin = _client(api_db, _staff(api_db))
    base = "/api/v1/employee-requests"
    unlink = Path.unlink

    def busy(path: Path, *, missing_ok: bool = False) -> None:
        if path == locked:
            raise PermissionError("preview still open")
        unlink(path, missing_ok=missing_ok)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", busy)
        response = admin.post(f"{base}/{sent['id']}/decline", json={"reason": "Please replace"})
        assert response.status_code == 200 and response.json()["status"] == "declined"
        assert locked.exists()
        assert admin.get(f"{base}/{sent['id']}/files/attachment").status_code == 404
    portal_service.cleanup_request_files()
    assert not locked.exists()
    assert admin.get(f"{base}/{kept['id']}/files/attachment").status_code == 200


def test_declining_keeps_the_record_and_tells_why(api_db: Session) -> None:
    _employee(api_db, "G9001")
    client = _sign_in(api_db, "G9001")
    sent = _ask(client, "other", {"message": "Hello"}, {"attachment": _photo()}).json()
    admin = _client(api_db, _staff(api_db))
    url = f"/api/v1/employee-requests/{sent['id']}/decline"
    assert admin.post(url, json={"reason": " "}).status_code == 422
    assert admin.post(url, json={"reason": "Come to the office"}).status_code == 200
    assert client.get("/api/v1/portal/requests").json()[0]["decline_reason"] == "Come to the office"
    assert list((get_settings().data_dir / "portal_files").iterdir()) == []


@pytest.mark.parametrize(
    ("result", "registered", "code"),
    [
        (openwa_client.SendResult(ok=False, unknown=True), True, "PORTAL_SEND_UNKNOWN"),
        (openwa_client.SendResult(ok=False, not_registered=True), False, "PORTAL_NO_WHATSAPP"),
        (
            openwa_client.SendResult(ok=False, not_registered=True, not_taken=True),
            None,
            "PORTAL_NOT_SENT",
        ),
    ],
)
def test_invitation_reports_delivery_outcome(
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
    result: openwa_client.SendResult,
    registered: bool | None,
    code: str,
) -> None:
    _employee(api_db, "G9001")
    WHATSAPP["+971501234567"] = registered
    monkeypatch.setattr(openwa_client, "send", lambda *_: result)
    response = _client(api_db, _staff(api_db)).post(
        "/api/v1/employee-requests/page/send", json={"employee_id": "G9001"}
    )
    assert response.json()["error"]["code"] == code


def test_mobile_notice_respects_disabled_whatsapp(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _employee(api_db, "G9001")
    page = _sign_in(api_db, "G9001")
    asked = page.post("/api/v1/portal/mobile", json={"mobile": "0507654321"}).json()
    SENT.clear()
    monkeypatch.setattr(get_settings(), "openwa_enabled", False)
    office = _client(api_db, _staff(api_db))
    result = office.post(
        f"/api/v1/employee-requests/{asked['id']}/accept", json={"identity_checked": True}
    )
    assert result.status_code == 200
    assert SENT == []


def test_page_says_so_when_codes_cannot_be_sent(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "openwa_enabled", False)
    _employee(api_db, "G9001")
    response = _page(api_db).post("/api/v1/portal/code", json={"employee_number": "G9001"})
    assert response.status_code == 503
