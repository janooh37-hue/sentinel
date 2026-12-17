"""Vault upload + listing + thumbnail rendering.

This is the security-sensitive layer (PRD §13: "File upload paths
sanitized — no traversal"). Three hard rules:

1. **Filename sanitization.** We never trust the client-supplied name. We
   take only ``Path(name).name`` and run it through :func:`_safe_filename`
   so traversal sequences (``..``, absolute paths, leading slashes) are
   stripped before the name is joined with a vault subfolder.

2. **Kind whitelist.** Only the five canonical kinds in
   :data:`VAULT_KINDS` are accepted. Unknown kinds get a 400 instead of
   falling back to ``other`` like the file-system module does — services
   are stricter than the underlying ``Vault`` for the same defense-in-depth
   reason.

3. **Resolved-path containment.** After the join we resolve and assert that
   the resulting path sits under the employee's vault root, so symlink
   traversal or path-confusing edge cases (CVE-ish) get caught here even
   if step (1) regresses.

PDF thumbs go through PyMuPDF (``pymupdf``); we render page 1 at 144 DPI to a
PNG and cache the result under ``<data_dir>/cache/thumbs/<sha1>.png``. The
cache key is the source file's stat (size + mtime), so editing the PDF in
place invalidates the cache automatically.
"""

from __future__ import annotations

import hashlib
import logging
import os
import shutil
from datetime import datetime
from pathlib import Path
from typing import Final, get_args

import pymupdf  # PyMuPDF
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.constants import ALLOWED_DOC_EXTS, DOC_CATEGORY_PROFILE_PDFS
from app.core.uploads import UNSAFE_FILENAME_CHARS, clean_filename, has_signature
from app.core.vault_manager import Vault
from app.db.models import Employee, LedgerEntry, VaultFile
from app.schemas.vault_file import VaultEntry, VaultKind, VaultTree

log = logging.getLogger(__name__)

VAULT_KINDS: Final[tuple[VaultKind, ...]] = get_args(VaultKind)
PROFILE_PDF_KIND: Final[VaultKind] = "profile_pdfs"
_PROFILE_PDF_EXTS: Final[frozenset[str]] = frozenset({".pdf"})
_MAX_FILENAME_UTF8_BYTES: Final[int] = 240
_WINDOWS_RESERVED_NAMES: Final[frozenset[str]] = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)

# Hard upload cap. Keeps a single upload from filling disk and matches v3's
# silent assumption that scanned PDFs stay under this size.
MAX_UPLOAD_BYTES: Final[int] = 25 * 1024 * 1024  # 25 MiB
PDF_THUMB_DPI: Final[int] = 144
PDF_THUMB_FORMAT: Final[str] = "png"


def _safe_filename(raw: str) -> str:
    """Strip directory components and forbidden chars from ``raw``.

    Empty results (e.g. user uploaded ``../..``) raise — there's no sane
    default name to fall back to.
    """
    # ``Path(...).name`` also drops a Windows drive prefix (``C:name``) on the
    # production host before the shared cleaner replaces unsafe characters.
    candidate = Path(raw.replace("\\", "/").rsplit("/", 1)[-1]).name
    cleaned = clean_filename(candidate).strip(". ")
    if not cleaned:
        raise ValidationFailedError("VAULT_BAD_FILENAME", "Filename is empty or invalid", raw=raw)
    return cleaned


def _vault() -> Vault:
    return Vault(get_settings().vault_dir)


def _ensure_kind(kind: str) -> VaultKind:
    if kind not in VAULT_KINDS:
        raise ValidationFailedError(
            "VAULT_BAD_KIND",
            f"Unknown vault folder {kind!r}",
            allowed=list(VAULT_KINDS),
        )
    return kind


def _reject_upload_only_kind(kind: VaultKind) -> None:
    if kind == PROFILE_PDF_KIND:
        raise ValidationFailedError(
            "VAULT_KIND_UPLOAD_ONLY",
            f"Vault folder {kind!r} is reserved for direct uploads",
            kind=kind,
            allowed=[k for k in VAULT_KINDS if k != PROFILE_PDF_KIND],
        )


def _has_path_traversal(raw: str) -> bool:
    """Reject path separators, NUL bytes, and dot-only path components."""
    if "/" in raw or "\\" in raw or "\x00" in raw:
        return True
    stripped = raw.strip()
    return stripped in {".", ".."} or (bool(stripped) and set(stripped) == {"."})


def _strip_pdf_suffixes(raw: str) -> str:
    stem = raw.strip()
    while stem.lower().endswith(".pdf"):
        stem = stem[:-4].strip()
    return stem


def _resolve_profile_pdf_filename(original_filename: str, document_name: str | None) -> str:
    """Validate original PDF filename and optional operator-chosen document name.

    - Rejects path separators, ``..`` traversal, and non-PDF original filenames
      (a non-PDF cannot be renamed into a PDF).
    - Leaves the original filename untouched when ``document_name`` is blank,
      whitespace, just ``.pdf``, or matches the original stem.
    - Keeps ``.pdf`` automatic without doubling ``.pdf.pdf``.
    """
    if not original_filename or _has_path_traversal(original_filename):
        raise ValidationFailedError(
            "VAULT_BAD_FILENAME",
            "Filename is empty or contains invalid path characters",
            raw=original_filename,
        )
    safe_orig = _safe_filename(original_filename)
    if Path(safe_orig).suffix.lower() != ".pdf":
        raise ValidationFailedError(
            "VAULT_PDF_ONLY",
            "Only PDF files are allowed",
            allowed=[".pdf"],
        )
    orig_stem = _strip_pdf_suffixes(safe_orig)
    if not orig_stem or orig_stem.split(".")[0].upper() in _WINDOWS_RESERVED_NAMES:
        raise ValidationFailedError(
            "VAULT_BAD_FILENAME", "Filename is empty or invalid", raw=original_filename
        )

    if document_name is None or not document_name.strip():
        chosen = safe_orig
    else:
        if _has_path_traversal(document_name):
            raise ValidationFailedError(
                "VAULT_BAD_FILENAME",
                "Document name contains invalid path characters",
                raw=document_name,
            )
        cleaned = UNSAFE_FILENAME_CHARS.sub("_", document_name).strip()
        stem = _strip_pdf_suffixes(cleaned)
        if not stem:
            # Bare ".pdf" / ".PDF" (or repeated ".pdf.pdf") with nothing before it behaves like blank.
            if cleaned.lower().endswith(".pdf") and not cleaned.lower().replace(".pdf", "").strip():
                chosen = safe_orig
            else:
                raise ValidationFailedError(
                    "VAULT_BAD_FILENAME",
                    "Document name is empty or invalid",
                    raw=document_name,
                )
        else:
            stem = stem.strip(". ")
            if not stem or stem.split(".")[0].upper() in _WINDOWS_RESERVED_NAMES:
                raise ValidationFailedError(
                    "VAULT_BAD_FILENAME",
                    "Document name is empty or invalid",
                    raw=document_name,
                )
            chosen = safe_orig if stem == orig_stem else f"{stem}.pdf"

    if len(chosen.encode("utf-8")) > _MAX_FILENAME_UTF8_BYTES:
        raise ValidationFailedError(
            "VAULT_FILENAME_TOO_LONG",
            "Document name is too long",
            max_bytes=_MAX_FILENAME_UTF8_BYTES,
        )
    return chosen


def _validate_pdf_bytes(data: bytes) -> None:
    """Confirm ``data`` has PDF magic bytes and parses as a readable PDF."""
    if not has_signature(".pdf", data):
        raise ValidationFailedError(
            "VAULT_INVALID_PDF",
            "Uploaded file is not a valid PDF document",
        )
    try:
        with pymupdf.open(stream=data, filetype="pdf") as doc:
            if doc.needs_pass or doc.page_count < 1:
                raise ValidationFailedError(
                    "VAULT_INVALID_PDF",
                    "Uploaded PDF must be readable and contain at least one page",
                )
    except ValidationFailedError:
        raise
    except (pymupdf.EmptyFileError, pymupdf.FileDataError, RuntimeError) as exc:
        raise ValidationFailedError(
            "VAULT_INVALID_PDF",
            "Uploaded file is not a valid PDF document",
        ) from exc


def _write_exclusive_collision_safe(target_dir: Path, safe_name: str, data: bytes) -> Path:
    """Atomically create a new file in ``target_dir`` without ever overwriting.

    Uses ``O_CREAT | O_EXCL`` so concurrent requests for the same filename
    receive distinct ``stem.ext``, ``stem_1.ext``, ``stem_2.ext``, ... paths.
    """
    resolved_dir = target_dir.resolve()
    stem = Path(safe_name).stem
    ext = Path(safe_name).suffix
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0)
    attempt = 0
    while True:
        name = safe_name if attempt == 0 else f"{stem}_{attempt}{ext}"
        candidate = target_dir / name
        if candidate.resolve().parent != resolved_dir:
            raise AppError(
                "VAULT_PATH_ESCAPE",
                "Resolved upload path escaped the vault folder",
                http_status=500,
            )
        try:
            fd = os.open(candidate, flags, 0o644)
        except FileExistsError:
            attempt += 1
            continue
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
        except BaseException:
            candidate.unlink(missing_ok=True)
            raise
        return candidate


def _kind_dir(vault: Vault, g_number: str, kind: VaultKind) -> Path:
    """Compute and contain the exact expected bucket directory without creating folders.

    Rejects path traversal in ``g_number`` and any symlinked path segment from the
    employee root down to the bucket folder, even if the symlink target lies inside
    the same vault root (another employee or another bucket).
    """
    if not g_number or _has_path_traversal(g_number):
        raise AppError(
            "VAULT_PATH_ESCAPE",
            "Resolved vault path escaped the vault root",
            http_status=400,
        )
    try:
        normalized = Vault.normalize_g_number(g_number)
    except ValueError as exc:
        raise AppError(
            "VAULT_PATH_ESCAPE",
            "Resolved vault path escaped the vault root",
            http_status=400,
        ) from exc
    if _has_path_traversal(normalized):
        raise AppError(
            "VAULT_PATH_ESCAPE",
            "Resolved vault path escaped the vault root",
            http_status=400,
        )

    root = vault.root.resolve()
    rel_bucket = vault.folder_path(normalized, kind).relative_to(vault.root)
    expected_emp = root / normalized
    expected_bucket = root / rel_bucket
    if expected_emp.parent != root or expected_emp not in expected_bucket.parents:
        raise AppError(
            "VAULT_PATH_ESCAPE",
            "Resolved vault path escaped the vault root",
            http_status=400,
        )

    cursor = root
    for part in rel_bucket.parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise AppError(
                "VAULT_PATH_ESCAPE",
                "Vault path may not follow symbolic links",
                http_status=400,
            )

    if expected_bucket.resolve() != expected_bucket:
        raise AppError(
            "VAULT_PATH_ESCAPE",
            "Resolved vault path did not match expected bucket",
            http_status=400,
        )
    return expected_bucket


def list_tree(g_number: str) -> VaultTree:
    """Walk the employee's vault folders and return one entry per file."""
    vault = _vault()
    folders: dict[VaultKind, list[VaultEntry]] = {}
    for kind in VAULT_KINDS:
        target = _kind_dir(vault, g_number, kind)
        allowed_exts = _PROFILE_PDF_EXTS if kind == DOC_CATEGORY_PROFILE_PDFS else ALLOWED_DOC_EXTS
        entries: list[VaultEntry] = []
        if target.is_dir():
            for p in sorted(target.iterdir()):
                resolved = p.resolve()
                if resolved.parent != target or not resolved.is_file():
                    continue
                if p.suffix.lower() not in allowed_exts:
                    continue
                stat = resolved.stat()
                entries.append(
                    VaultEntry(
                        filename=p.name,
                        kind=kind,
                        size_bytes=stat.st_size,
                        modified=datetime.fromtimestamp(stat.st_mtime),
                        is_pdf=p.suffix.lower() == ".pdf",
                    )
                )
        folders[kind] = entries
    return VaultTree(employee_id=g_number, folders=folders)


def save_upload(
    g_number: str,
    kind: str,
    filename: str,
    data: bytes,
    *,
    document_name: str | None = None,
) -> VaultEntry:
    """Persist an uploaded file into the employee's vault."""
    typed_kind = _ensure_kind(kind)
    if len(data) == 0:
        raise ValidationFailedError("VAULT_EMPTY_FILE", "Uploaded file is empty")
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValidationFailedError(
            "VAULT_FILE_TOO_LARGE",
            f"File exceeds {MAX_UPLOAD_BYTES} bytes",
            max_bytes=MAX_UPLOAD_BYTES,
            size=len(data),
        )

    if typed_kind == PROFILE_PDF_KIND:
        safe_name = _resolve_profile_pdf_filename(filename, document_name)
        _validate_pdf_bytes(data)
        ext = ".pdf"
    else:
        safe_name = _safe_filename(filename)
        ext = Path(safe_name).suffix.lower()
        if ext not in ALLOWED_DOC_EXTS:
            raise ValidationFailedError(
                "VAULT_BAD_EXTENSION",
                f"File type {ext!r} is not allowed",
                allowed=sorted(ALLOWED_DOC_EXTS),
            )

    vault = _vault()
    target_dir = _kind_dir(vault, g_number, typed_kind)
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = _write_exclusive_collision_safe(target_dir, safe_name, data)
    stat = dest.stat()
    log.info("vault upload: %s/%s -> %s (%d bytes)", g_number, typed_kind, dest.name, stat.st_size)
    return VaultEntry(
        filename=dest.name,
        kind=typed_kind,
        size_bytes=stat.st_size,
        modified=datetime.fromtimestamp(stat.st_mtime),
        is_pdf=ext == ".pdf",
    )


def resolve_file(g_number: str, kind: str, filename: str) -> Path:
    """Resolve a vault file path. Raises 404 if missing, 422 if traversal."""
    typed_kind = _ensure_kind(kind)
    if not filename or _has_path_traversal(filename):
        raise ValidationFailedError(
            "VAULT_BAD_FILENAME",
            "Filename contains invalid path characters",
            raw=filename,
        )
    safe_name = _safe_filename(filename)
    vault = _vault()
    kind_dir = _kind_dir(vault, g_number, typed_kind)
    target = kind_dir / safe_name
    resolved = target.resolve()
    if resolved.parent != kind_dir or vault.root.resolve() not in resolved.parents:
        raise AppError("VAULT_PATH_ESCAPE", "Resolved path escaped the vault root", http_status=400)
    if typed_kind == PROFILE_PDF_KIND and (
        resolved.suffix.lower() != ".pdf" or target.is_symlink() or safe_name != filename
    ):
        raise NotFoundError(
            "VAULT_FILE_NOT_FOUND",
            f"File {safe_name!r} not found in {typed_kind!r}",
            employee_id=g_number,
            kind=typed_kind,
            filename=safe_name,
        )
    if not resolved.is_file():
        raise NotFoundError(
            "VAULT_FILE_NOT_FOUND",
            f"File {safe_name!r} not found in {typed_kind!r}",
            employee_id=g_number,
            kind=typed_kind,
            filename=safe_name,
        )
    return resolved


def rename_profile_pdf(g_number: str, filename: str, document_name: str) -> None:
    """Change only a direct upload's name, preserving its contents and filing date."""
    source = resolve_file(g_number, PROFILE_PDF_KIND, filename)
    if not _strip_pdf_suffixes(document_name):
        raise ValidationFailedError("VAULT_BAD_FILENAME", "Enter a document name")
    name = _resolve_profile_pdf_filename(source.name, document_name)
    if name == source.name:
        return
    destination = source.with_name(name)
    try:
        if os.name == "nt":
            # Windows rename refuses existing targets and supports case-only changes.
            source.rename(destination)
        else:
            # POSIX rename would silently overwrite an existing document.
            destination.hardlink_to(source)
            try:
                source.unlink()
            except OSError:
                destination.unlink()
                raise
    except FileExistsError as exc:
        raise ConflictError("VAULT_NAME_TAKEN", "A PDF already has that name") from exc
    except OSError as exc:
        raise AppError("VAULT_RENAME_FAILED", "Could not rename this PDF", http_status=500) from exc


def delete_file(db: Session, g_number: str, kind: str, filename: str) -> None:
    path = resolve_file(g_number, kind, filename)
    if not Vault.delete_file(path):
        raise NotFoundError(
            "VAULT_FILE_NOT_FOUND",
            f"File {path.name!r} not found",
            employee_id=g_number,
            filename=path.name,
        )
    # Keep the DB in sync with disk: drop any VaultFile row that tracked this
    # file (imported-from-ledger files persist a row; uploads don't). Without
    # this the row orphans and later 404s when its path is dereferenced.
    rel_to_vault = path.relative_to(_vault().root.resolve()).as_posix()
    db.query(VaultFile).filter(
        VaultFile.employee_id == g_number,
        VaultFile.path == rel_to_vault,
    ).delete(synchronize_session=False)
    db.commit()


# --- PDF thumbnails ---------------------------------------------------------


def _thumb_cache_dir() -> Path:
    d = get_settings().data_dir / "cache" / "thumbs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _thumb_cache_key(pdf_path: Path) -> str:
    """Hash size + mtime + absolute path → cache key.

    Editing the PDF in place changes mtime, which invalidates the cache; the
    absolute path means two employees with same-named files don't collide.
    """
    stat = pdf_path.stat()
    fingerprint = f"{pdf_path.resolve()}|{stat.st_size}|{stat.st_mtime_ns}"
    return hashlib.sha1(fingerprint.encode("utf-8"), usedforsecurity=False).hexdigest()


def render_pdf_thumbnail(pdf_path: Path) -> Path:
    """Render page 1 of ``pdf_path`` to a PNG and cache the result."""
    if pdf_path.suffix.lower() != ".pdf":
        raise ValidationFailedError(
            "VAULT_NOT_A_PDF",
            "Thumbnail preview is only available for PDF files",
            filename=pdf_path.name,
        )

    cache_path = _thumb_cache_dir() / f"{_thumb_cache_key(pdf_path)}.{PDF_THUMB_FORMAT}"
    if cache_path.exists():
        return cache_path

    with pymupdf.open(pdf_path) as doc:
        if doc.page_count == 0:
            raise ValidationFailedError(
                "VAULT_EMPTY_PDF", "PDF has no pages", filename=pdf_path.name
            )
        page = doc.load_page(0)
        zoom = PDF_THUMB_DPI / 72.0
        matrix = pymupdf.Matrix(zoom, zoom)
        pix = page.get_pixmap(matrix=matrix, alpha=False)
        pix.save(cache_path)
    return cache_path


def preview_image_for(g_number: str, kind: str, filename: str) -> Path:
    """Return a PNG path suitable for ``FileResponse``.

    PDFs go through :func:`render_pdf_thumbnail`; PNG/JPEG inputs are
    returned as-is (the route's ``FileResponse`` handles the streaming).
    """
    src = resolve_file(g_number, kind, filename)
    ext = src.suffix.lower()
    if ext == ".pdf":
        return render_pdf_thumbnail(src)
    if ext in {".png", ".jpg", ".jpeg"}:
        return src
    raise ValidationFailedError(
        "VAULT_PREVIEW_UNSUPPORTED",
        f"No preview generator for {ext!r}",
        filename=src.name,
    )


def import_from_ledger_attachment(
    db: Session,
    *,
    entry_id: int,
    attachment_index: int,
    employee_id: str,
    kind: str,
) -> VaultFile:
    """Copy a ledger attachment into an employee's vault and persist a row.

    Copy semantics (not move): the originating ledger entry keeps its
    attachment on disk so the email still renders correctly. ``kind`` is
    validated against :data:`VAULT_KINDS` and the destination is contained
    under the vault root.
    """
    typed_kind = _ensure_kind(kind)
    _reject_upload_only_kind(typed_kind)

    employee = db.get(Employee, employee_id)
    if employee is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {employee_id!r} does not exist",
            employee_id=employee_id,
        )

    entry = db.get(LedgerEntry, entry_id)
    if entry is None or entry.deleted_at is not None:
        raise NotFoundError(
            "LEDGER_ENTRY_NOT_FOUND",
            f"Ledger entry {entry_id} does not exist",
            id=entry_id,
        )

    paths = list(entry.attachment_paths or [])
    if attachment_index < 0 or attachment_index >= len(paths):
        raise ValidationFailedError(
            "LEDGER_BAD_ATTACHMENT_INDEX",
            "Attachment index is out of range",
            attachment_index=attachment_index,
            attachment_count=len(paths),
        )

    rel_path = paths[attachment_index]
    data_dir = get_settings().data_dir.resolve()
    source = (data_dir / rel_path).resolve()
    if data_dir not in source.parents:
        raise AppError(
            "LEDGER_PATH_ESCAPE",
            "Resolved source path escaped the data directory",
            http_status=400,
        )
    if not source.is_file():
        raise NotFoundError(
            "LEDGER_ATTACHMENT_FILE_MISSING",
            "Attachment file is missing from disk",
            attachment_index=attachment_index,
        )

    vault = _vault()
    target_dir = _kind_dir(vault, employee_id, typed_kind)
    target_dir.mkdir(parents=True, exist_ok=True)
    safe_name = _safe_filename(source.name)
    dest = Vault.collision_safe_name(target_dir, safe_name)

    dest_resolved_parent = dest.parent.resolve()
    if (
        vault.root.resolve() not in dest_resolved_parent.parents
        and dest_resolved_parent != vault.root.resolve()
    ):
        raise AppError(
            "VAULT_PATH_ESCAPE",
            "Resolved destination path escaped the vault root",
            http_status=500,
        )

    shutil.copy2(source, dest)
    size_bytes = dest.stat().st_size
    rel_to_vault = dest.resolve().relative_to(vault.root.resolve()).as_posix()

    row = VaultFile(
        employee_id=employee_id,
        kind=typed_kind,
        filename=dest.name,
        path=rel_to_vault,
        size_bytes=size_bytes,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    log.info(
        "ledger->vault: entry=%d idx=%d -> %s/%s (%d bytes)",
        entry_id,
        attachment_index,
        employee_id,
        typed_kind,
        size_bytes,
    )
    return row


def import_bytes(
    db: Session, *, employee_id: str, kind: str, filename: str, data: bytes
) -> VaultFile:
    """Write ``data`` into the employee vault AND persist a ``VaultFile`` row.

    Mirrors ``save_upload``'s validation/containment but creates the DB row (which
    ``save_upload`` does not). Used by the Scan Inbox to file an employee document.
    """
    typed_kind = _ensure_kind(kind)
    _reject_upload_only_kind(typed_kind)
    if len(data) == 0:
        raise ValidationFailedError("VAULT_EMPTY_FILE", "Uploaded file is empty")
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValidationFailedError(
            "VAULT_FILE_TOO_LARGE",
            f"File exceeds {MAX_UPLOAD_BYTES} bytes",
            max_bytes=MAX_UPLOAD_BYTES,
            size=len(data),
        )
    safe_name = _safe_filename(filename)
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_DOC_EXTS:
        raise ValidationFailedError(
            "VAULT_BAD_EXTENSION",
            f"File type {ext!r} is not allowed",
            allowed=sorted(ALLOWED_DOC_EXTS),
        )
    employee = db.get(Employee, employee_id)
    if employee is None:
        raise NotFoundError("EMPLOYEE_NOT_FOUND", f"No employee {employee_id!r}")

    vault = _vault()
    target_dir = _kind_dir(vault, employee_id, typed_kind)
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = _write_exclusive_collision_safe(target_dir, safe_name, data)
    dest_resolved = dest.resolve()
    rel_to_vault = dest_resolved.relative_to(vault.root.resolve()).as_posix()

    row = VaultFile(
        employee_id=employee_id,
        kind=typed_kind,
        filename=dest.name,
        path=rel_to_vault,
        size_bytes=dest.stat().st_size,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    log.info(
        "vault import_bytes: %s/%s -> %s (%d bytes)",
        employee_id,
        typed_kind,
        dest.name,
        dest.stat().st_size,
    )
    return row


def delete_vault_file(db: Session, vault_file_id: int) -> None:
    """Delete a VaultFile row and its on-disk file (UNDO of import_bytes)."""
    row = db.get(VaultFile, vault_file_id)
    if row is None:
        return
    abs_path = (_vault().root / row.path).resolve()
    db.delete(row)
    db.commit()
    try:
        if abs_path.is_file():
            abs_path.unlink()
    except OSError:
        log.warning("delete_vault_file: could not unlink %s", abs_path)


__all__ = [
    "MAX_UPLOAD_BYTES",
    "PROFILE_PDF_KIND",
    "VAULT_KINDS",
    "delete_file",
    "delete_vault_file",
    "import_bytes",
    "import_from_ledger_attachment",
    "list_tree",
    "preview_image_for",
    "rename_profile_pdf",
    "render_pdf_thumbnail",
    "resolve_file",
    "save_upload",
]
