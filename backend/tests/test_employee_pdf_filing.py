"""Regression tests for employee profile PDF filing (`profile_pdfs` vault kind)."""

from __future__ import annotations

import base64
import io
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, unquote

import pymupdf
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.config import get_settings
from app.db.models import Employee, User, UserPermission
from app.db.session import get_db
from app.main import create_app
from app.services import employee_id_change_service, vault_service


def _make_pdf_bytes(label: str = "Sample") -> bytes:
    """Create a real, valid single-page PDF in memory."""
    doc = pymupdf.open()
    try:
        page = doc.new_page()
        page.insert_text((72, 72), label)
        return doc.tobytes()
    finally:
        doc.close()


def _user(db: Session, role: str, email: str) -> User:
    u = User(email=email, password_hash="x", role=role, status="active")
    db.add(u)
    db.commit()
    db.refresh(u)
    return u


def _employee(db: Session, emp_id: str = "G1001") -> Employee:
    e = Employee(id=emp_id, name_en="Salem Ali", name_ar="سالم علي")
    db.add(e)
    db.commit()
    db.refresh(e)
    return e


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


@pytest.fixture
def isolated_vault(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    data_dir = tmp_path / "data"
    (data_dir / "logs").mkdir(parents=True, exist_ok=True)
    (data_dir / "vault").mkdir(parents=True, exist_ok=True)
    settings = get_settings()
    monkeypatch.setattr(settings, "data_dir", data_dir)
    return data_dir / "vault"


def test_profile_pdf_persistence_scope_and_download(api_db: Session, isolated_vault: Path) -> None:
    mgr = _user(api_db, "manager", "mgr-pdf@x.ae")
    viewer = _user(api_db, "operator", "viewer-pdf@x.ae")
    emp = _employee(api_db, "G1101")

    # Seed historical/legacy files in other vault buckets; none may leak into profile_pdfs.
    legacy_pdf = _make_pdf_bytes("Legacy other")
    vault_service.save_upload(emp.id, "other", "legacy_other.pdf", legacy_pdf)
    vault_service.save_upload(emp.id, "uae_id", "legacy_id.pdf", legacy_pdf)
    vault_service.save_upload(emp.id, "leaves", "legacy_leave.pdf", legacy_pdf)
    vault_service.save_upload(emp.id, "violations", "legacy_violation.pdf", legacy_pdf)

    # Existing kinds still accept non-PDF images unchanged.
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
    mgr_client = _client(api_db, mgr)
    r_png = mgr_client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "uae_id"},
        files={"file": ("id_scan.png", io.BytesIO(png_bytes), "image/png")},
    )
    assert r_png.status_code == 201
    assert r_png.json()["filename"] == "id_scan.png"

    # Upload a profile PDF with an English edited name.
    pdf_bytes = _make_pdf_bytes("Medical fit")
    r_up = mgr_client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs", "document_name": "Annual Medical Certificate"},
        files={"file": ("scan_001.pdf", io.BytesIO(pdf_bytes), "application/pdf")},
    )
    assert r_up.status_code == 201
    body = r_up.json()
    assert body["kind"] == "profile_pdfs"
    assert body["filename"] == "Annual Medical Certificate.pdf"
    assert body["is_pdf"] is True
    assert body["size_bytes"] == len(pdf_bytes)

    stored = (
        isolated_vault / emp.id / "documents" / "profile_pdfs" / "Annual Medical Certificate.pdf"
    )
    assert stored.is_file()
    assert stored.read_bytes() == pdf_bytes

    # Viewer (employees.view, no employees.vault.manage) can list, preview, and download.
    viewer_client = _client(api_db, viewer)
    r_tree = viewer_client.get(f"/api/v1/employees/{emp.id}/vault")
    assert r_tree.status_code == 200
    folders = r_tree.json()["folders"]
    assert [e["filename"] for e in folders["profile_pdfs"]] == ["Annual Medical Certificate.pdf"]
    assert [e["filename"] for e in folders["other"]] == ["legacy_other.pdf"]

    r_prev = viewer_client.get(
        f"/api/v1/employees/{emp.id}/vault/profile_pdfs/Annual Medical Certificate.pdf/preview"
    )
    assert r_prev.status_code == 200
    assert r_prev.headers["content-type"] == "image/png"
    assert r_prev.content.startswith(b"\x89PNG\r\n\x1a\n")

    r_dl = viewer_client.get(
        f"/api/v1/employees/{emp.id}/vault/profile_pdfs/Annual Medical Certificate.pdf/download"
    )
    assert r_dl.status_code == 200
    assert r_dl.content == pdf_bytes
    assert "Annual Medical Certificate.pdf" in unquote(r_dl.headers.get("content-disposition", ""))

    r_b64 = viewer_client.get(
        f"/api/v1/employees/{emp.id}/vault/profile_pdfs/Annual Medical Certificate.pdf/download?encoding=base64"
    )
    assert r_b64.status_code == 200
    assert base64.b64decode(r_b64.text) == pdf_bytes


def test_profile_pdf_download_supports_single_range_with_arabic_name(
    api_db: Session, isolated_vault: Path
) -> None:
    mgr = _user(api_db, "manager", "mgr-range@x.ae")
    emp = _employee(api_db, "G1103")
    client = _client(api_db, mgr)
    pdf = _make_pdf_bytes("Range")
    saved = vault_service.save_upload(
        emp.id, "profile_pdfs", "Range Scan.pdf", pdf, document_name="شهادة طبية 50%"
    )
    url = f"/api/v1/employees/{emp.id}/vault/profile_pdfs/{quote(saved.filename, safe='')}/download"

    r = client.get(url, headers={"Range": "bytes=0-3"})
    assert r.status_code == 206
    assert r.content == pdf[:4]
    assert r.headers["content-range"] == f"bytes 0-3/{len(pdf)}"

    full = client.get(url, headers={"Range": "bytes=0-1,3-4"})
    assert full.status_code == 200
    assert full.content == pdf


def test_manage_filed_pdf_without_overwriting_another_file(
    api_db: Session, isolated_vault: Path
) -> None:
    employee = _employee(api_db)
    manager = _client(api_db, _user(api_db, "manager", "manage@x.ae"))
    viewer = _client(api_db, _user(api_db, "operator", "view@x.ae"))
    pdf = _make_pdf_bytes("Original")
    other = _make_pdf_bytes("Other")
    vault_service.save_upload(employee.id, "profile_pdfs", "A.pdf", pdf)
    vault_service.save_upload(employee.id, "profile_pdfs", "B.pdf", other)
    base = f"/api/v1/employees/{employee.id}/vault"
    source = f"{base}/profile_pdfs/A.pdf"
    target = f"{base}/profile_pdfs/شهادة.pdf"
    body = {"document_name": "شهادة.pdf.pdf"}
    assert viewer.patch(source, json=body).status_code == 403
    assert viewer.delete(source).status_code == 403
    assert manager.patch(f"{base}/other/A.pdf", json=body).status_code in (404, 405)
    for invalid in ("../escape", "  ", ".pdf", "NUL", "a" * 241):
        assert manager.patch(source, json={"document_name": invalid}).status_code == 422
    assert manager.patch(source, json={"document_name": "B"}).status_code == 409
    assert manager.patch(source, json=body).status_code == 204
    assert manager.get(f"{source}/download").status_code == 404
    assert manager.get(f"{target}/download").content == pdf
    assert manager.delete(target).status_code == 204
    assert manager.get(f"{target}/download").status_code == 404
    assert manager.get(f"{base}/profile_pdfs/B.pdf/download").content == other


def test_editable_document_names_en_arabic_extension_blank_and_multifile(
    api_db: Session, isolated_vault: Path
) -> None:
    mgr = _user(api_db, "manager", "mgr-names@x.ae")
    emp = _employee(api_db, "G1102")
    client = _client(api_db, mgr)
    pdf = _make_pdf_bytes("Naming")

    cases = [
        ("orig_en.pdf", "Training Certificate", "Training Certificate.pdf"),
        ("orig_ar.pdf", "تعهد موقّع", "تعهد موقّع.pdf"),
        ("orig_ext_lower.pdf", "Clearance Letter.pdf", "Clearance Letter.pdf"),
        ("orig_ext_upper.pdf", "Safety Brief.PDF", "Safety Brief.pdf"),
        ("orig_ext_double.pdf", "Policy Ack.pdf.pdf", "Policy Ack.pdf"),
        ("Keep Original.pdf", "   ", "Keep Original.pdf"),
        ("Keep Bare Ext.pdf", " .pdf ", "Keep Bare Ext.pdf"),
        ("Keep Untouched.PDF", "Keep Untouched", "Keep Untouched.PDF"),
    ]
    for orig_name, doc_name, expected in cases:
        r = client.post(
            f"/api/v1/employees/{emp.id}/vault/upload",
            data={"kind": "profile_pdfs", "document_name": doc_name},
            files={"file": (orig_name, io.BytesIO(pdf), "application/pdf")},
        )
        assert r.status_code == 201, f"failed for {orig_name!r} -> {doc_name!r}: {r.text}"
        assert r.json()["filename"] == expected
        assert (isolated_vault / emp.id / "documents" / "profile_pdfs" / expected).is_file()

    # Refetch verifies every stored name persists cleanly.
    r_tree = client.get(f"/api/v1/employees/{emp.id}/vault")
    assert r_tree.status_code == 200
    listed = {e["filename"] for e in r_tree.json()["folders"]["profile_pdfs"]}
    assert listed == {expected for _, _, expected in cases}


def test_invalid_non_pdf_empty_oversize_and_traversal_rejected(
    api_db: Session, isolated_vault: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = _user(api_db, "manager", "mgr-invalid@x.ae")
    emp = _employee(api_db, "G1103")
    client = _client(api_db, mgr)
    valid_pdf = _make_pdf_bytes("Real")

    # 1. Non-PDF extension with non-PDF bytes.
    r_txt = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("notes.txt", io.BytesIO(b"plain text"), "text/plain")},
    )
    assert r_txt.status_code == 422
    assert r_txt.json()["error"]["code"] == "VAULT_PDF_ONLY"

    # 2. Cannot rename a non-PDF into a PDF (even if bytes are valid PDF!).
    r_rename_nonpdf = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs", "document_name": "Disguised.pdf"},
        files={"file": ("notes.txt", io.BytesIO(valid_pdf), "text/plain")},
    )
    assert r_rename_nonpdf.status_code == 422
    assert r_rename_nonpdf.json()["error"]["code"] == "VAULT_PDF_ONLY"

    # 3. Fake .pdf extension with non-PDF bytes.
    r_fake = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("fake.pdf", io.BytesIO(b"not a pdf at all"), "application/pdf")},
    )
    assert r_fake.status_code == 422
    assert r_fake.json()["error"]["code"] == "VAULT_INVALID_PDF"

    # 4. Corrupt %PDF- header with invalid PDF body.
    r_corrupt = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("corrupt.pdf", io.BytesIO(b"%PDF-1.4\nnot valid xref"), "application/pdf")},
    )
    assert r_corrupt.status_code == 422
    assert r_corrupt.json()["error"]["code"] == "VAULT_INVALID_PDF"

    # 5. Empty file.
    r_empty = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("empty.pdf", io.BytesIO(b""), "application/pdf")},
    )
    assert r_empty.status_code == 422
    assert r_empty.json()["error"]["code"] == "VAULT_EMPTY_FILE"

    # 6. Directory traversal in document_name and original filename.
    for bad_name in ("../escape", "..\\escape", "nested/file", "..", "..."):
        r_bad = client.post(
            f"/api/v1/employees/{emp.id}/vault/upload",
            data={"kind": "profile_pdfs", "document_name": bad_name},
            files={"file": ("ok.pdf", io.BytesIO(valid_pdf), "application/pdf")},
        )
        assert r_bad.status_code == 422, f"expected 422 for {bad_name!r}, got {r_bad.status_code}"
        assert r_bad.json()["error"]["code"] == "VAULT_BAD_FILENAME"

    r_bad_orig = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("../../escape.pdf", io.BytesIO(valid_pdf), "application/pdf")},
    )
    assert r_bad_orig.status_code == 422
    assert r_bad_orig.json()["error"]["code"] == "VAULT_BAD_FILENAME"

    # 7. Download traversal blocked.
    vault_service.save_upload(emp.id, "other", "secret.pdf", valid_pdf)
    r_dl_trav = client.get(
        f"/api/v1/employees/{emp.id}/vault/profile_pdfs/..%2Fother%2Fsecret.pdf/download"
    )
    assert r_dl_trav.status_code == 422
    assert r_dl_trav.json()["error"]["code"] == "VAULT_BAD_FILENAME"

    # 8. Oversize limit enforced with bounded read (monkeypatch cap to small size).
    monkeypatch.setattr(vault_service, "MAX_UPLOAD_BYTES", 64)
    r_big = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("big.pdf", io.BytesIO(valid_pdf), "application/pdf")},
    )
    assert r_big.status_code == 422
    assert r_big.json()["error"]["code"] == "VAULT_FILE_TOO_LARGE"
    assert r_big.json()["error"]["details"]["size"] == 65  # bounded read stopped at limit + 1

    # Confirm nothing was written into profile_pdfs.
    profile_dir = isolated_vault / emp.id / "documents" / "profile_pdfs"
    assert not profile_dir.exists() or list(profile_dir.iterdir()) == []


def test_collision_handling_sequential_and_concurrent_never_overwrites(
    api_db: Session, isolated_vault: Path
) -> None:
    mgr = _user(api_db, "manager", "mgr-collide@x.ae")
    emp = _employee(api_db, "G1104")
    client = _client(api_db, mgr)

    pdf1 = _make_pdf_bytes("First copy")
    pdf2 = _make_pdf_bytes("Second copy")

    r1 = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs", "document_name": "Contract"},
        files={"file": ("a.pdf", io.BytesIO(pdf1), "application/pdf")},
    )
    r2 = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs", "document_name": "Contract"},
        files={"file": ("b.pdf", io.BytesIO(pdf2), "application/pdf")},
    )
    assert r1.status_code == 201 and r2.status_code == 201
    assert r1.json()["filename"] == "Contract.pdf"
    assert r2.json()["filename"] == "Contract_1.pdf"

    profile_dir = isolated_vault / emp.id / "documents" / "profile_pdfs"
    assert (profile_dir / "Contract.pdf").read_bytes() == pdf1
    assert (profile_dir / "Contract_1.pdf").read_bytes() == pdf2

    # Concurrent uploads targeting the exact same name must never overwrite each other.
    payloads = [_make_pdf_bytes(f"Concurrent payload {i}") for i in range(10)]

    def _upload(data: bytes) -> str:
        entry = vault_service.save_upload(
            emp.id, "profile_pdfs", "batch.pdf", data, document_name="Concurrent"
        )
        return entry.filename

    with ThreadPoolExecutor(max_workers=10) as pool:
        filenames = list(pool.map(_upload, payloads))

    assert len(set(filenames)) == 10
    saved_bytes = {(profile_dir / name).read_bytes() for name in filenames}
    assert saved_bytes == set(payloads)


def test_access_gates_for_viewer_and_denied_users(api_db: Session, isolated_vault: Path) -> None:
    emp = _employee(api_db, "G1105")
    pdf = _make_pdf_bytes("Gate check")
    vault_service.save_upload(emp.id, "profile_pdfs", "policy.pdf", pdf)

    # Viewer (operator) cannot upload, can list/download.
    viewer = _user(api_db, "operator", "viewer-gate@x.ae")
    vc = _client(api_db, viewer)
    r_up = vc.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs"},
        files={"file": ("new.pdf", io.BytesIO(pdf), "application/pdf")},
    )
    assert r_up.status_code == 403
    assert r_up.json()["error"]["details"]["capability"] == "employees.vault.manage"
    assert vc.get(f"/api/v1/employees/{emp.id}/vault").status_code == 200
    assert (
        vc.get(f"/api/v1/employees/{emp.id}/vault/profile_pdfs/policy.pdf/download").status_code
        == 200
    )

    # User explicitly denied employees.view cannot list, preview, or download.
    no_view = _user(api_db, "operator", "noview@x.ae")
    api_db.add(UserPermission(user_id=no_view.id, capability="employees.view", effect="deny"))
    api_db.commit()
    nvc = _client(api_db, no_view)
    assert nvc.get(f"/api/v1/employees/{emp.id}/vault").status_code == 403
    assert (
        nvc.get(f"/api/v1/employees/{emp.id}/vault/profile_pdfs/policy.pdf/preview").status_code
        == 403
    )
    assert (
        nvc.get(f"/api/v1/employees/{emp.id}/vault/profile_pdfs/policy.pdf/download").status_code
        == 403
    )

    # Missing employee returns 404.
    mgr = _user(api_db, "manager", "mgr-404@x.ae")
    mc = _client(api_db, mgr)
    assert mc.get("/api/v1/employees/G9999/vault").status_code == 404
    assert (
        mc.post(
            "/api/v1/employees/G9999/vault/upload",
            data={"kind": "profile_pdfs"},
            files={"file": ("a.pdf", io.BytesIO(pdf), "application/pdf")},
        ).status_code
        == 404
    )


def test_employee_id_correction_preserves_profile_pdfs(
    api_db: Session, isolated_vault: Path
) -> None:
    admin = _user(api_db, "admin", "admin-rename@x.ae")
    emp = _employee(api_db, "G1106")
    pdf = _make_pdf_bytes("Before rename")
    vault_service.save_upload(emp.id, "profile_pdfs", "cert.pdf", pdf, document_name="Safety Cert")

    preview = employee_id_change_service.preview(api_db, "G1106", "G2106")
    vault_impact = next(item for item in preview.impact if item.key == "vault_files")
    assert vault_impact.count >= 1

    employee_id_change_service.change(api_db, admin, "G1106", "G2106", "Correct G-number typo")

    tree = vault_service.list_tree("G2106")
    assert [e.filename for e in tree.folders["profile_pdfs"]] == ["Safety Cert.pdf"]
    assert (
        isolated_vault / "G2106" / "documents" / "profile_pdfs" / "Safety Cert.pdf"
    ).read_bytes() == pdf


def test_import_paths_reject_profile_pdfs_and_preserve_legacy_kinds(
    api_db: Session, isolated_vault: Path
) -> None:
    from app.api.errors import ValidationFailedError
    from app.db.models import VaultFile

    emp = _employee(api_db, "G1107")
    pdf = _make_pdf_bytes("Imported scan")

    with pytest.raises(ValidationFailedError) as exc_bytes:
        vault_service.import_bytes(
            api_db,
            employee_id=emp.id,
            kind="profile_pdfs",
            filename="scan.pdf",
            data=pdf,
        )
    assert exc_bytes.value.code == "VAULT_KIND_UPLOAD_ONLY"
    assert not (isolated_vault / emp.id).exists()

    with pytest.raises(ValidationFailedError) as exc_ledger:
        vault_service.import_from_ledger_attachment(
            api_db,
            entry_id=999999,
            attachment_index=0,
            employee_id=emp.id,
            kind="profile_pdfs",
        )
    assert exc_ledger.value.code == "VAULT_KIND_UPLOAD_ONLY"
    assert not (isolated_vault / emp.id).exists()
    assert api_db.query(VaultFile).filter_by(employee_id=emp.id).count() == 0

    # Legacy kinds still import normally.
    row = vault_service.import_bytes(
        api_db,
        employee_id=emp.id,
        kind="other",
        filename="scan.pdf",
        data=pdf,
    )
    assert row.kind == "other"
    assert row.filename == "scan.pdf"
    assert (isolated_vault / emp.id / "documents" / "other" / "scan.pdf").is_file()


def test_read_paths_do_not_mkdir_and_block_symlink_redirects(
    api_db: Session, isolated_vault: Path, tmp_path: Path
) -> None:
    from app.api.errors import AppError, NotFoundError
    from app.core.vault_manager import Vault

    # 1. GET/list_tree and resolve_file on a fresh employee create ZERO folders on disk.
    emp = _employee(api_db, "G1201")
    viewer = _user(api_db, "operator", "viewer-nomkdir@x.ae")
    r = _client(api_db, viewer).get(f"/api/v1/employees/{emp.id}/vault")
    assert r.status_code == 200
    assert all(entries == [] for entries in r.json()["folders"].values())
    assert not (isolated_vault / emp.id).exists()

    with pytest.raises(NotFoundError):
        vault_service.resolve_file(emp.id, "profile_pdfs", "missing.pdf")
    assert not (isolated_vault / emp.id).exists()

    # Vault.path preserves its folder-creation semantics for direct callers.
    ensured = Vault(isolated_vault).path("G1209", "other")
    assert ensured.is_dir()

    # 2. Symlinked employee directory redirecting to another employee in the same vault root.
    other_emp_dir = isolated_vault / "G1203" / "documents" / "profile_pdfs"
    other_emp_dir.mkdir(parents=True)
    pdf = _make_pdf_bytes("Other employee secret")
    (other_emp_dir / "secret.pdf").write_bytes(pdf)
    (isolated_vault / "G1202").symlink_to(isolated_vault / "G1203", target_is_directory=True)

    with pytest.raises(AppError) as exc_emp_link:
        vault_service.list_tree("G1202")
    assert exc_emp_link.value.code == "VAULT_PATH_ESCAPE"
    with pytest.raises(AppError) as exc_emp_res:
        vault_service.resolve_file("G1202", "profile_pdfs", "secret.pdf")
    assert exc_emp_res.value.code == "VAULT_PATH_ESCAPE"
    with pytest.raises(AppError) as exc_emp_up:
        vault_service.save_upload("G1202", "profile_pdfs", "x.pdf", pdf)
    assert exc_emp_up.value.code == "VAULT_PATH_ESCAPE"

    # 3. Symlinked bucket folder redirecting to another bucket in the same employee.
    g1204_docs = isolated_vault / "G1204" / "documents"
    (g1204_docs / "other").mkdir(parents=True)
    (g1204_docs / "other" / "legacy.pdf").write_bytes(pdf)
    (g1204_docs / "profile_pdfs").symlink_to(g1204_docs / "other", target_is_directory=True)

    with pytest.raises(AppError) as exc_bucket_link:
        vault_service.list_tree("G1204")
    assert exc_bucket_link.value.code == "VAULT_PATH_ESCAPE"
    with pytest.raises(AppError) as exc_bucket_res:
        vault_service.resolve_file("G1204", "profile_pdfs", "legacy.pdf")
    assert exc_bucket_res.value.code == "VAULT_PATH_ESCAPE"

    # 4. Symlinked files inside profile_pdfs pointing outside that folder are excluded from listing
    #    and rejected on resolve_file, while real files in the folder remain accessible.
    g1205_profile = isolated_vault / "G1205" / "documents" / "profile_pdfs"
    g1205_other = isolated_vault / "G1205" / "documents" / "other"
    g1205_profile.mkdir(parents=True)
    g1205_other.mkdir(parents=True)
    (g1205_other / "secret.pdf").write_bytes(pdf)
    outside_pdf = tmp_path / "outside.pdf"
    outside_pdf.write_bytes(pdf)
    (g1205_profile / "real.pdf").write_bytes(pdf)
    (g1205_profile / "cross_bucket.pdf").symlink_to(g1205_other / "secret.pdf")
    (g1205_profile / "outside_link.pdf").symlink_to(outside_pdf)

    tree = vault_service.list_tree("G1205")
    assert [e.filename for e in tree.folders["profile_pdfs"]] == ["real.pdf"]
    assert vault_service.resolve_file("G1205", "profile_pdfs", "real.pdf").is_file()
    for linked_name in ("cross_bucket.pdf", "outside_link.pdf"):
        with pytest.raises(AppError) as exc_file_link:
            vault_service.resolve_file("G1205", "profile_pdfs", linked_name)
        assert exc_file_link.value.code == "VAULT_PATH_ESCAPE"


def test_consecutive_dots_in_legacy_and_profile_filenames_still_readable(
    api_db: Session, isolated_vault: Path
) -> None:
    mgr = _user(api_db, "manager", "mgr-dots@x.ae")
    emp = _employee(api_db, "G1206")
    client = _client(api_db, mgr)
    pdf = _make_pdf_bytes("Double dot filename")

    # Legacy kind accepts and serves harmless consecutive-dot filenames.
    saved_legacy = vault_service.save_upload(emp.id, "other", "Contract..v2.pdf", pdf)
    assert saved_legacy.filename == "Contract..v2.pdf"
    r_dl = client.get(f"/api/v1/employees/{emp.id}/vault/other/Contract..v2.pdf/download")
    assert r_dl.status_code == 200
    assert r_dl.content == pdf

    # profile_pdfs also supports harmless consecutive dots while still rejecting traversal.
    r_up = client.post(
        f"/api/v1/employees/{emp.id}/vault/upload",
        data={"kind": "profile_pdfs", "document_name": "Memo...final"},
        files={"file": ("scan.pdf", io.BytesIO(pdf), "application/pdf")},
    )
    assert r_up.status_code == 201
    assert r_up.json()["filename"] == "Memo...final.pdf"
    r_dl2 = client.get(f"/api/v1/employees/{emp.id}/vault/profile_pdfs/Memo...final.pdf/download")
    assert r_dl2.status_code == 200
    assert r_dl2.content == pdf
