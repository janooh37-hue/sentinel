from datetime import date, timedelta

import pymupdf
import pytest
from fastapi.testclient import TestClient

from app.api.deps import get_current_user
from app.core.clock import organization_today
from app.core.extraction.ocr import OcrTimeoutError
from app.core.vault_manager import Vault
from app.db.models import Employee, UserPermission
from app.db.session import get_db
from app.main import create_app
from app.services import expiry_renewal, vault_service
from tests.conftest import make_user


def scan(text):
    with pymupdf.open() as pdf:
        pdf.new_page().insert_text((50, 50), text)
        return {"file": ("G1234.pdf", pdf.tobytes(), "application/pdf")}


@pytest.fixture()
def batch(api_db, tmp_path, monkeypatch):
    monkeypatch.setattr(vault_service, "_vault", lambda: Vault(tmp_path / "vault"))
    old = organization_today() - timedelta(days=1)
    employee = Employee(
        id="G1234",
        name_en="Test Employee",
        status="Loaned",
        passport_no="OLD",
        passport_expiry=old,
        uae_id_expiry=old,
        uae_id_no="784199012345671",
    )
    api_db.add(employee)
    user = make_user(api_db, role="manager")
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app), employee, user


@pytest.mark.parametrize("kind", ["uae_id", "passport"])
def test_review_then_file_one_confirmed_renewal(batch, api_db, kind):
    client, employee, _ = batch
    old = employee.passport_expiry
    new = organization_today() + timedelta(days=730)
    data = {"employee_id": employee.id, "kind": kind, "previous": old.isoformat()}
    files = scan(
        f"Resident Identity Card 784-1990-1234567-1\nExpiry Date: {new:%d/%m/%Y}"
        if kind == "uae_id"
        else "A passport without a readable machine zone"
    )
    review = client.post("/api/v1/expiry/review", data=data, files=files)
    assert review.status_code == 200, review.text
    assert review.json()["expiry"] == (new.isoformat() if kind == "uae_id" else None)
    assert review.json()["passport_no"] is None
    assert employee.passport_no == "OLD"
    assert not vault_service.list_tree(employee.id).folders[kind]
    assert employee.passport_expiry == employee.uae_id_expiry == old
    data.update(digest=review.json()["digest"], expiry=new.isoformat())
    if kind == "passport":
        data["passport_no"] = " ab123456 "
    else:
        response = client.post(
            "/api/v1/expiry/renew", data={**data, "passport_no": "AB123456"}, files=files
        )
        assert response.status_code == 422
    changed = scan("This file was replaced after review")
    assert client.post("/api/v1/expiry/renew", data=data, files=changed).status_code == 409
    vault_service.save_upload(employee.id, kind, "G1234.pdf", b"previous scan")
    result = client.post("/api/v1/expiry/renew", data=data, files=files)
    assert result.status_code == 200, result.text
    assert (
        vault_service.resolve_file(employee.id, kind, result.json()["filename"]).read_bytes()
        == files["file"][1]
    )
    assert (
        vault_service.resolve_file(employee.id, kind, "G1234.pdf").read_bytes() == b"previous scan"
    )
    api_db.refresh(employee)
    assert employee.passport_no == ("AB123456" if kind == "passport" else "OLD")
    assert employee.passport_no_source == ("manual" if kind == "passport" else None)
    assert employee.passport_expiry == (new if kind == "passport" else old)
    assert employee.uae_id_expiry == (new if kind == "uae_id" else old)
    assert client.post("/api/v1/expiry/renew", data=data, files=files).status_code == 409
    assert len(vault_service.list_tree(employee.id).folders[kind]) == 2
    assert [r["doc_type"] for r in client.get("/api/v1/expiry?within=0").json()] == [
        "passport" if kind == "uae_id" else "uae_id"
    ]


def test_passport_number_review_rechecks_identity_and_concurrent_corrections(batch, api_db):
    client, employee, _ = batch
    old = employee.passport_expiry
    data = dict(employee_id=employee.id, kind="passport", previous=old.isoformat())
    files = scan(
        "P<AREEXAMPLEPASSPORTTESTDATA<<SYNTHETICNAME<\nE123456782ARE9001011M33010181234567891234564"
    )
    review = client.post("/api/v1/expiry/review", data=data, files=files).json()
    assert review["passport_no"] == "E12345678"
    assert employee.passport_no == "OLD"
    data.update(
        digest=review["digest"], expiry=(organization_today() + timedelta(days=365)).isoformat()
    )
    for value in (None, "  ", "A/B"):
        assert (
            client.post(
                "/api/v1/expiry/renew", data={**data, "passport_no": value}, files=files
            ).status_code
            == 422
        )
    data["passport_no"] = review["passport_no"]
    api_db.add(Employee(id="G5678", name_en="Other", passport_no="e12345678"))
    api_db.commit()
    conflict = client.post("/api/v1/expiry/renew", data=data, files=files)
    assert conflict.json()["error"]["code"] == "RENEWAL_IDENTITY"
    employee.passport_no = "CORRECTED"
    api_db.commit()
    data["passport_no"] = "B12345678"
    assert client.post("/api/v1/expiry/renew", data=data, files=files).status_code == 409
    api_db.refresh(employee)
    assert employee.passport_no == "CORRECTED"
    assert employee.passport_expiry == old
    assert not vault_service.list_tree(employee.id).folders["passport"]


@pytest.mark.parametrize("stored", [None, "784199012345671"])
def test_emirates_id_owner_checked_again_before_filing(batch, api_db, stored):
    client, employee, _ = batch
    employee.uae_id_no = stored
    api_db.commit()
    old = employee.uae_id_expiry
    data = dict(employee_id=employee.id, kind="uae_id", previous=old.isoformat())
    files = scan("Resident Identity Card 784-1990-1234567-1")
    review = client.post("/api/v1/expiry/review", data=data, files=files)
    assert review.status_code == 200
    api_db.add(
        Employee(id="G2345", name_en="Other", status="Active", uae_id_no="784-1990-1234567-1")
    )
    api_db.commit()
    confirm = dict(
        **data,
        digest=review.json()["digest"],
        expiry=(organization_today() + timedelta(days=365)).isoformat(),
    )
    result = client.post("/api/v1/expiry/renew", data=confirm, files=files)
    assert result.status_code == 422
    assert result.json()["error"]["code"] == "RENEWAL_IDENTITY"
    api_db.refresh(employee)
    assert employee.uae_id_expiry == old
    assert not vault_service.list_tree(employee.id).folders["uae_id"]
    repeated = client.post("/api/v1/expiry/review", data=data, files=files)
    assert repeated.json()["error"]["code"] == "RENEWAL_IDENTITY"


def test_incomplete_identity_recheck_is_retryable_and_never_files(batch, api_db, monkeypatch):
    client, employee, _ = batch
    employee.uae_id_no = None
    api_db.commit()
    old = employee.uae_id_expiry
    data = dict(employee_id=employee.id, kind="uae_id", previous=old.isoformat())
    files = scan("Resident Identity Card 784-1990-1234567-1")
    review = client.post("/api/v1/expiry/review", data=data, files=files)
    data.update(
        digest=review.json()["digest"],
        expiry=(organization_today() + timedelta(days=365)).isoformat(),
    )

    def timeout(*args):
        raise OcrTimeoutError()

    with monkeypatch.context() as m:
        m.setattr(expiry_renewal, "read_renewal", timeout)
        response = client.post("/api/v1/expiry/renew", data=data, files=files)
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "RENEWAL_INCOMPLETE"
        assert employee.uae_id_expiry == old
        assert not vault_service.list_tree(employee.id).folders["uae_id"]
    assert client.post("/api/v1/expiry/renew", data=data, files=files).status_code == 200


@pytest.mark.parametrize("correction", ["uae_id_no", "dob"])
def test_identity_correction_requires_fresh_review(batch, api_db, correction):
    client, employee, _ = batch
    old = employee.uae_id_expiry
    data = dict(employee_id=employee.id, kind="uae_id", previous=old.isoformat())
    files = scan("Resident Identity Card 784-1990-1234567-1\nDate of Birth: 01/01/1990")
    review = client.post("/api/v1/expiry/review", data=data, files=files)
    assert review.status_code == 200
    if correction == "uae_id_no":
        employee.uae_id_no = "784199012345672"
    else:
        employee.dob = date(1991, 1, 1)
    api_db.commit()
    data.update(
        digest=review.json()["digest"],
        expiry=(organization_today() + timedelta(days=365)).isoformat(),
    )
    result = client.post("/api/v1/expiry/renew", data=data, files=files)
    assert result.status_code == 409
    assert result.json()["error"]["code"] == "RENEWAL_CHANGED"
    api_db.refresh(employee)
    assert employee.uae_id_expiry == old
    assert not vault_service.list_tree(employee.id).folders["uae_id"]


def test_reject_mismatch_and_stale_or_invalid_dates(batch, api_db):
    client, employee, _ = batch
    today = organization_today()
    data = {
        "employee_id": employee.id,
        "kind": "passport",
        "previous": employee.passport_expiry.isoformat(),
    }
    wrong = scan("Resident Identity Card 784-1990-1234567-0")
    for kind, code in [("passport", "RENEWAL_KIND"), ("uae_id", "RENEWAL_IDENTITY")]:
        result = client.post("/api/v1/expiry/review", data={**data, "kind": kind}, files=wrong)
        assert result.json()["error"]["code"] == code
    files = scan("A passport without a readable machine zone")
    review = client.post("/api/v1/expiry/review", data=data, files=files)
    data.update(digest=review.json()["digest"], expiry=today.isoformat(), passport_no="A123456")
    assert client.post("/api/v1/expiry/renew", data=data, files=files).status_code == 422
    data["expiry"] = (today + timedelta(days=90)).isoformat()
    employee.status = "Resigned"
    api_db.commit()
    assert client.post("/api/v1/expiry/renew", data=data, files=files).status_code == 409
    employee.status = "Active"
    employee.passport_expiry = today
    api_db.commit()
    assert client.post("/api/v1/expiry/renew", data=data, files=files).status_code == 409
    data["previous"] = today.isoformat()
    assert client.post("/api/v1/expiry/review", data=data, files=files).status_code == 409
    assert not vault_service.list_tree(employee.id).folders["passport"]


@pytest.mark.parametrize(
    "denied", ["expiry.view", "employees.edit", "employees.vault.manage", "documents.scan"]
)
def test_both_steps_require_each_permission(batch, api_db, denied):
    client, employee, user = batch
    api_db.add(UserPermission(user_id=user.id, capability=denied, effect="deny"))
    api_db.commit()
    data = dict(
        employee_id=employee.id,
        kind="passport",
        previous=employee.passport_expiry.isoformat(),
        digest="unused",
        expiry="2036-01-01",
    )
    for action in ("review", "renew"):
        response = client.post(f"/api/v1/expiry/{action}", data=data, files=scan("private"))
        assert response.status_code == 403


def test_failed_commit_removes_only_new_file(batch, api_db, monkeypatch):
    client, employee, _ = batch
    old = employee.passport_expiry
    files = scan("A passport without a readable machine zone")
    data = dict(employee_id=employee.id, kind="passport", previous=old.isoformat())
    review = client.post("/api/v1/expiry/review", data=data, files=files)
    vault_service.save_upload(employee.id, "passport", "G1234.pdf", b"previous")
    data.update(
        digest=review.json()["digest"],
        expiry=(organization_today() + timedelta(days=365)).isoformat(),
        passport_no="B12345678",
    )

    def fail():
        raise OSError("full disk")

    monkeypatch.setattr(api_db, "commit", fail)
    with pytest.raises(OSError, match="full disk"):
        client.post("/api/v1/expiry/renew", data=data, files=files)
    api_db.refresh(employee)
    assert employee.passport_expiry == old
    assert employee.passport_no == "OLD" and employee.passport_no_source is None
    assert [e.filename for e in vault_service.list_tree(employee.id).folders["passport"]] == [
        "G1234.pdf"
    ]
