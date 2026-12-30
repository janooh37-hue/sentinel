"""Consistent, restorable backups of the GSSG data directory.

The SQLite DB runs in WAL mode (``db/session.py``), so a plain file copy can be
torn -- uncheckpointed pages live in the ``-wal`` sidecar. We use the SQLite
**online-backup API** (``sqlite3.Connection.backup``) which produces a
transactionally consistent copy even while the service is writing. The record
file trees under ``data_dir`` are copied with ``shutil.copytree``.

Pure module: ``create_backup`` / ``prune_backups`` take explicit paths and never
read global settings, so they unit-test against a temp data dir. The CLI prunes
completed automatic backups before allocating the next copy, then enforces the
final retention count after success. The CLI resolves settings once and
hands the paths in.
The deployment CLI inspects revisions read-only and keeps DB-only migration
checkpoints in a separate retention namespace, never in scheduled history.
``--database-only`` is the nightly job: a checked copy of the database alone, in
``backups/nightly``. Scheduled copies stop before they would fill the disk that
the running service writes to.

Run (also via scripts/backup-db.ps1):
    venv/Scripts/python.exe -X utf8 -m app.services.backup_service
    venv/Scripts/python.exe -X utf8 -m app.services.backup_service --keep 30
    venv/Scripts/python.exe -X utf8 -m app.services.backup_service --dest D:/gssg-backups
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import sqlite3
import sys
import tempfile
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import TypedDict

log = logging.getLogger(__name__)

# Record file trees under data_dir to back up. Excludes logs/ (noise),
# backups/ (would recurse), and cache/ (regenerable thumbnails).
# scan_inbox is pending intake, not a record tree; after a restore re-intake
# anything that had not yet reached a durable record.
_FILE_SUBDIRS: tuple[str, ...] = (
    "vault",
    "book_attachments",
    "ledger_attachments",
    "signatures",
    "output",
    "leave_certificates",
    "training_certificates",
    "book_packages",
    "signature_artifacts",
    "book_templates",
    "vehicle_files",
    "vehicle_photos",
    "armory_files",
    "permit_documents",
    "approval_signatures",
    "store_files",
    # Word drafts that were not filed yet exist nowhere else.
    "editing",
)

_BACKUP_PREFIX = "gssg-backup-"
_DEFAULT_KEEP = 14
_NIGHTLY_KEEP = 7
# Left free after a scheduled copy: an update stages a whole second version here.
_RESERVED_BYTES = 3 * 1024**3
# The scheduled task is stopped after two hours, so an older partial copy is dead.
_ABANDONED_AFTER = timedelta(hours=2)
_TIMESTAMP_FMT = "%Y%m%d-%H%M%S"


class DatabaseState(TypedDict):
    database: str
    current_revisions: list[str]


class MigrationState(DatabaseState):
    database_exists: bool
    candidate_revisions: list[str]
    migration_needed: bool


def _open_db_read_only(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)


def _read_revisions(connection: sqlite3.Connection) -> list[str]:
    has_version = connection.execute(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='alembic_version'"
    ).fetchone()
    revisions: list[str] = []
    if has_version:
        revisions = [
            str(row[0]) for row in connection.execute("SELECT version_num FROM alembic_version")
        ]
    if (
        not revisions
        and connection.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' AND name != 'alembic_version' LIMIT 1"
        ).fetchone()
    ):
        raise ValueError("existing schema has no recorded Alembic revision")
    return sorted(revisions)


def _migration_state(data_dir: Path, project_root: Path) -> MigrationState:
    from alembic.script import ScriptDirectory

    script = ScriptDirectory(str(project_root / "backend" / "app" / "db" / "migrations"))
    candidate = script.get_heads()
    if len(candidate) != 1:
        raise ValueError("candidate code must have exactly one Alembic head")
    db_path = data_dir / "gssg.db"
    exists = db_path.exists()
    revisions: list[str] = []
    if exists:
        with closing(_open_db_read_only(db_path)) as connection:
            revisions = _read_revisions(connection)
    if revisions != candidate and revisions:
        known = {revision.revision for revision in script.walk_revisions()}
        if len(set(revisions)) != len(revisions) or not set(revisions) <= known:
            raise ValueError("existing Alembic revisions are not in the candidate history")
    return {
        "database": str(db_path),
        "database_exists": exists,
        "current_revisions": revisions,
        "candidate_revisions": candidate,
        "migration_needed": revisions != candidate,
    }


def _create_verified_copy(state: DatabaseState, dest: Path, *, keep: int = 3) -> Path:
    dest.mkdir(parents=True, exist_ok=True)
    pending = Path(tempfile.mkdtemp(prefix=".pending-", dir=dest))
    name = (
        f"{_BACKUP_PREFIX}{datetime.now(UTC):%Y%m%d-%H%M%S-%f}-"
        f"{pending.name.removeprefix('.pending-')}"
    )
    root = dest / name
    try:
        source = Path(state["database"])
        source_identity = source.stat()
        db = pending / "gssg.db"
        _copy_db(source, db)
        with closing(_open_db_read_only(db)) as connection:
            if _read_revisions(connection) != state["current_revisions"]:
                raise ValueError("database revision changed during checkpoint")
            if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise ValueError("database checkpoint failed SQLite quick_check")
        if not os.path.samestat(source_identity, source.stat()):
            raise ValueError("database file changed during checkpoint")
        (pending / "migration-state.json").write_text(json.dumps(state), encoding="utf-8")
        pending.rename(root)
    finally:
        if pending.exists():
            shutil.rmtree(pending)
    # Retain old recovery points until the new copy is complete.
    prune_backups(dest, keep=keep)
    return root


def _database_bytes(connection: sqlite3.Connection) -> int:
    """Size of a copy, counting committed pages that are still in the WAL."""
    pages: int = connection.execute("PRAGMA page_count").fetchone()[0]
    page_size: int = connection.execute("PRAGMA page_size").fetchone()[0]
    return pages * page_size


def _tree_bytes(root: Path) -> int:
    return sum(path.stat().st_size for path in root.rglob("*") if path.is_file())


def _require_space(dest: Path, needed: int) -> None:
    """Refuse a copy that would leave the disk without room for the service."""
    volume = next(path for path in (dest, *dest.parents) if path.exists())
    free = shutil.disk_usage(volume).free
    if free - needed < _RESERVED_BYTES:
        raise OSError(
            f"not enough disk space: the copy needs {needed // 1024**2} MB, {free // 1024**2} MB "
            f"is free and {_RESERVED_BYTES // 1024**2} MB must stay free"
        )


def _remove_abandoned(dest: Path) -> None:
    """Free the space of copies that a power cut or a kill left unfinished."""
    cutoff = (datetime.now(UTC) - _ABANDONED_AFTER).timestamp()
    for partial in dest.glob(".pending-*"):
        if partial.stat().st_mtime < cutoff:
            shutil.rmtree(partial)


def _nightly_copy(data_dir: Path, *, keep: int) -> Path:
    # Read without the code's own migration history: a copy is most needed when
    # the database and the installed version disagree.
    source = data_dir / "gssg.db"
    with closing(_open_db_read_only(source)) as connection:
        state: DatabaseState = {
            "database": str(source),
            "current_revisions": _read_revisions(connection),
        }
        needed = _database_bytes(connection)
    dest = data_dir / "backups" / "nightly"
    _remove_abandoned(dest)
    _require_space(dest, needed)
    return _create_verified_copy(state, dest, keep=keep)


def _require_full_copy_space(data_dir: Path, dest: Path, *, keep: int) -> None:
    needed = sum(_tree_bytes(data_dir / name) for name in _FILE_SUBDIRS)
    if (data_dir / "gssg.db").is_file():
        with closing(_open_db_read_only(data_dir / "gssg.db")) as connection:
            needed += _database_bytes(connection)
    reclaimed = sum(_tree_bytes(old) for old in _completed_backups(dest)[keep:])
    _require_space(dest, needed - reclaimed)


def _copy_db(src_db: Path, dest_db: Path) -> None:
    """Copy a SQLite DB consistently via the online-backup API (WAL-safe)."""
    with closing(_open_db_read_only(src_db)) as src, closing(sqlite3.connect(dest_db)) as dst:
        src.backup(dst)


def create_backup(data_dir: Path, dest_dir: Path, *, now: datetime | None = None) -> Path:
    """Write a timestamped, restorable backup of ``data_dir`` under ``dest_dir``.

    Returns the backup-root directory. The DB is copied via the online-backup
    API; each present file subtree is copied with ``copytree``. Missing pieces
    (fresh install) are skipped, not errors.
    """
    # datetime.now() is intentionally local wall-clock (not UTC) so backup folder
    # names match the server operator's local time; prune_backups sorts by name.
    stamp = (now or datetime.now()).strftime(_TIMESTAMP_FMT)
    backup_root = dest_dir / f"{_BACKUP_PREFIX}{stamp}"
    backup_root.mkdir(parents=True, exist_ok=False)

    try:
        src_db = data_dir / "gssg.db"
        if src_db.is_file():
            _copy_db(src_db, backup_root / "gssg.db")
            log.info("backup: copied gssg.db via online-backup API")
        else:
            log.warning("backup: no gssg.db at %s -- skipping DB copy", src_db)

        for name in _FILE_SUBDIRS:
            src_tree = data_dir / name
            if src_tree.is_dir():
                shutil.copytree(src_tree, backup_root / name)
                log.info("backup: copied tree %s", name)
    except Exception:
        # Remove the partial backup dir so a failed run leaves no half-written
        # artefact that looks like a valid backup on the next prune pass.
        shutil.rmtree(backup_root, ignore_errors=True)
        raise

    log.info("backup: wrote %s", backup_root)
    return backup_root


def _completed_backups(dest_dir: Path) -> list[Path]:
    """Backup dirs under ``dest_dir``, newest first."""
    if not dest_dir.is_dir():
        return []
    return sorted(
        (p for p in dest_dir.iterdir() if p.is_dir() and p.name.startswith(_BACKUP_PREFIX)),
        key=lambda p: p.name,
        reverse=True,
    )


def prune_backups(dest_dir: Path, *, keep: int = _DEFAULT_KEEP) -> list[Path]:
    """Delete all but the ``keep`` newest automatic backup dirs.

    The CLI calls this once before a copy with ``keep - 1`` so the new copy has
    room to become the newest retained recovery point. ``keep=0`` is therefore
    valid for that pre-copy step, while callers must use a positive final
    retention count. A backup directory is considered completed once
    ``create_backup`` returns; failed copies remove their own directory.

    Sorts by directory name -- the ``YYYYMMDD-HHMMSS`` stamp is chronological, so
    no mtime reliance. Returns the list of deleted backup roots.
    """
    if keep < 0:
        raise ValueError(f"keep must be non-negative, got {keep}")
    stale = _completed_backups(dest_dir)[keep:]
    for old in stale:
        shutil.rmtree(old)
        log.info("backup: pruned %s", old.name)
    return stale


def run_cli(argv: list[str] | None = None) -> int:
    """Prune, create, then prune again. Returns a process exit code."""
    parser = argparse.ArgumentParser(description="Create a consistent GSSG backup, then prune.")
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=None,
        help="source data dir (default: GSSG_DATA_DIR / settings)",
    )
    parser.add_argument(
        "--dest",
        type=Path,
        default=None,
        help="backup destination (default: <data_dir>/backups/auto)",
    )
    parser.add_argument(
        "--keep",
        type=int,
        default=None,
        help=f"completed backups to retain (default {_DEFAULT_KEEP}; {_NIGHTLY_KEEP} nightly)",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--migration-state", action="store_true", help="inspect SQLite read-only")
    mode.add_argument(
        "--migration-checkpoint",
        action="store_true",
        help="checkpoint SQLite if migration is pending",
    )
    mode.add_argument(
        "--deploy-snapshot",
        action="store_true",
        help="always copy and check SQLite, apart from the migration checkpoints",
    )
    mode.add_argument(
        "--database-only",
        action="store_true",
        help="nightly job: copy and check SQLite alone, in backups/nightly",
    )
    args = parser.parse_args(argv)
    keep: int = args.keep if args.keep is not None else _DEFAULT_KEEP
    if args.database_only and args.keep is None:
        keep = _NIGHTLY_KEEP
    if keep <= 0:
        parser.error("--keep must be positive")

    from app.config import PROJECT_ROOT, Settings

    # The installed service and Alembic run from PROJECT_ROOT. The scheduled
    # backup wrapper runs from backend/, but relative config still means the
    # service's data directory, not backend/data.
    configured_data_dir = args.data_dir if args.data_dir is not None else Settings().data_dir
    data_dir = (PROJECT_ROOT / configured_data_dir).resolve()
    if args.migration_state or args.migration_checkpoint or args.deploy_snapshot:
        if args.dest is not None:
            parser.error("deployment modes use their own checkpoint destination")
        try:
            state = _migration_state(data_dir, PROJECT_ROOT)
            checkpoint = None
            if args.deploy_snapshot and state["database_exists"]:
                checkpoint = _create_verified_copy(state, data_dir / "backups" / "pre-switch").name
            elif (
                args.migration_checkpoint and state["database_exists"] and state["migration_needed"]
            ):
                checkpoint = _create_verified_copy(
                    state, data_dir / "backups" / "deploy-checkpoints"
                ).name
        except (ValueError, OSError, sqlite3.Error) as exc:
            detail = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
            print(f"migration state unknown or checkpoint incomplete: {detail}", file=sys.stderr)
            return 1
        print(json.dumps({**state, "checkpoint": checkpoint}))
        return 0

    if args.database_only:
        if args.dest is not None:
            parser.error("the nightly copy uses its own destination")
        try:
            root = _nightly_copy(data_dir, keep=keep)
        except (ValueError, OSError, sqlite3.Error) as exc:
            print(f"nightly backup FAILED: {exc}", file=sys.stderr)
            return 1
        print(f"nightly backup OK: {root}")
        return 0

    dest = args.dest if args.dest is not None else data_dir / "backups" / "auto"
    try:
        _require_full_copy_space(data_dir, dest, keep=keep - 1)
        # Free one full-copy's worth of space before allocation. The surviving
        # completed backups remain available if this copy fails.
        pruned = prune_backups(dest, keep=keep - 1)
        root = create_backup(data_dir, dest)
        pruned.extend(prune_backups(dest, keep=keep))
    except Exception as exc:  # top-level CLI guard; log + nonzero exit
        log.exception("backup failed: %s", exc)
        print(f"backup FAILED: {exc}", file=sys.stderr)
        return 1

    print(f"backup OK: {root}")
    print(f"pruned {len(pruned)} old backup(s); kept {keep}")
    return 0


if __name__ == "__main__":
    raise SystemExit(run_cli())
