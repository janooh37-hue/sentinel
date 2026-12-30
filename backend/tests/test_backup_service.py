"""Behavioral coverage for automatic backup allocation and retention."""

import json
import os
import shutil
import sqlite3
from contextlib import closing
from datetime import datetime, timedelta, tzinfo
from pathlib import Path

import pytest

from app.config import PROJECT_ROOT
from app.services import backup_service


def _completed_backup(dest: Path, stamp: str) -> Path:
    root = dest / f"gssg-backup-{stamp}"
    root.mkdir(parents=True)
    (root / "completed.marker").write_text("ok", encoding="utf-8")
    return root


def test_create_backup_collision_preserves_completed_root(tmp_path):
    data_dir = tmp_path / "data"
    dest = data_dir / "backups" / "auto"
    data_dir.mkdir()
    (data_dir / "gssg.db").write_bytes(b"source")
    existing = _completed_backup(dest, "20260921-020000")

    with pytest.raises(FileExistsError):
        backup_service.create_backup(
            data_dir,
            dest,
            now=datetime(2026, 9, 21, 2, 0, 0),
        )

    assert existing.is_dir()
    assert (existing / "completed.marker").read_text(encoding="utf-8") == "ok"


def _backup_names(dest: Path) -> set[str]:
    return {path.name for path in dest.iterdir() if path.is_dir()}


def test_cli_prunes_before_copy_and_keeps_final_recovery_points(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    dest = data_dir / "backups" / "auto"
    data_dir.mkdir()
    with sqlite3.connect(data_dir / "gssg.db") as connection:
        connection.execute("CREATE TABLE marker (value TEXT)")

    for stamp in ("20260917-020000", "20260918-020000", "20260919-020000", "20260920-020000"):
        _completed_backup(dest, stamp)

    observed_completed_before_copy: list[int] = []
    original_copy_db = backup_service._copy_db

    def observe_copy(source: Path, destination: Path) -> None:
        observed_completed_before_copy.append(len(_backup_names(dest) - {destination.parent.name}))
        original_copy_db(source, destination)

    monkeypatch.setattr(backup_service, "_copy_db", observe_copy)
    assert (
        backup_service.run_cli(["--data-dir", str(data_dir), "--dest", str(dest), "--keep", "3"])
        == 0
    )

    names = _backup_names(dest)
    assert len(names) == 3
    assert {"gssg-backup-20260919-020000", "gssg-backup-20260920-020000"} <= names
    assert (dest / "gssg-backup-20260917-020000").exists() is False
    assert (dest / "gssg-backup-20260918-020000").exists() is False

    assert observed_completed_before_copy == [2]


def test_cli_failure_keeps_completed_backups_and_removes_partial_copy(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    dest = data_dir / "backups" / "auto"
    data_dir.mkdir()
    sqlite3.connect(data_dir / "gssg.db").close()
    for stamp in ("20260917-020000", "20260918-020000", "20260919-020000", "20260920-020000"):
        _completed_backup(dest, stamp)

    attempted_root: list[Path] = []

    def fail_copy(_source: Path, destination: Path) -> None:
        attempted_root.append(destination.parent)
        raise OSError("disk full")

    monkeypatch.setattr(backup_service, "_copy_db", fail_copy)

    assert (
        backup_service.run_cli(["--data-dir", str(data_dir), "--dest", str(dest), "--keep", "3"])
        == 1
    )

    assert _backup_names(dest) == {
        "gssg-backup-20260919-020000",
        "gssg-backup-20260920-020000",
    }
    assert attempted_root
    assert attempted_root[0].exists() is False


def test_backup_restores_referenced_durable_files_without_keys(tmp_path):
    data = tmp_path / "source"
    data.mkdir()
    payloads = {
        "book_packages/book.pdf": b"%PDF-1.7 synthetic signed book",
        "signature_artifacts/source.png": b"synthetic retained signature source",
        "book_templates/custom.docx": b"synthetic custom template",
        "vehicle_files/evidence.jpg": b"synthetic vehicle attachment",
        "armory_files/signed.pdf": b"synthetic signed paper",
        "training_certificates/certificate.pdf": b"synthetic training certificate",
        "vehicle_photos/car.jpg": b"synthetic vehicle photo",
        "permit_documents/id.jpg": b"synthetic permit identity copy",
        "approval_signatures/signature.png": b"synthetic approval signature",
        "store_files/note.pdf": b"synthetic delivery note",
        "editing/draft.docx": b"synthetic unfiled draft",
    }
    for name, payload in payloads.items():
        file = data / name
        file.parent.mkdir()
        file.write_bytes(payload)
    (data / ".email_key").write_text("must not be copied")
    (data / ".vapid_key").write_text("must not be copied")
    with sqlite3.connect(data / "gssg.db") as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.execute("CREATE TABLE alembic_version (version_num TEXT NOT NULL)")
        db.execute("INSERT INTO alembic_version VALUES ('fixture_revision')")
        db.execute("CREATE TABLE record (id INTEGER PRIMARY KEY)")
        db.execute("CREATE TABLE attachment (record_id REFERENCES record(id), path TEXT)")
        db.execute("INSERT INTO record VALUES (1)")
        db.executemany("INSERT INTO attachment VALUES (1, ?)", [(name,) for name in payloads])
        db.commit()
        backup = backup_service.create_backup(data, tmp_path / "backups")
    db.close()

    restored = shutil.copytree(backup, tmp_path / "restored")
    with sqlite3.connect(restored / "gssg.db") as db:
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [
            ("fixture_revision",)
        ]
        references = [name for (name,) in db.execute("SELECT path FROM attachment")]
        assert set(references) == set(payloads)
        for name in references:
            assert (restored / name).read_bytes() == payloads[name]
    db.close()
    assert not (restored / ".email_key").exists()
    assert not (restored / ".vapid_key").exists()


def test_migration_state_does_not_create_a_db(tmp_path, capsys):
    data = tmp_path / "missing"
    assert backup_service.run_cli(["--migration-state", "--data-dir", str(data)]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["migration_needed"] is True
    assert result["database_exists"] is False
    assert len(result["candidate_revisions"]) == 1
    assert not data.exists()


@pytest.mark.parametrize("explicit", [False, True])
def test_backup_and_migration_state_use_the_project_root(tmp_path, monkeypatch, capsys, explicit):
    monkeypatch.chdir(tmp_path)
    if explicit:
        monkeypatch.setenv("GSSG_DATA_DIR", "unused-env-data")
        options = ["--data-dir", "relative-backup-fixture"]
    else:
        monkeypatch.setenv("GSSG_DATA_DIR", "relative-backup-fixture")
        options = []
    assert backup_service.run_cli(["--migration-state", *options]) == 0
    result = json.loads(capsys.readouterr().out)
    assert Path(result["database"]) == PROJECT_ROOT / "relative-backup-fixture" / "gssg.db"
    assert not (tmp_path / "relative-backup-fixture").exists()


def test_migration_checkpoint_keeps_scheduled_history_even_on_failure(
    tmp_path, monkeypatch, capsys
):
    data = tmp_path / "data"
    scheduled = data / "backups" / "auto"
    for day in range(10, 17):
        _completed_backup(scheduled, f"202609{day}-020000")
    history = _backup_names(scheduled)

    db_path = data / "gssg.db"
    with sqlite3.connect(db_path) as db:
        db.execute("CREATE TABLE alembic_version (version_num TEXT NOT NULL)")
        db.execute("INSERT INTO alembic_version VALUES ('0001')")
    db.close()
    arguments = ["--migration-checkpoint", "--data-dir", str(data)]
    assert backup_service.run_cli(arguments) == 0
    result = json.loads(capsys.readouterr().out)
    checkpoint = data / "backups" / "deploy-checkpoints" / result["checkpoint"]
    with sqlite3.connect(checkpoint / "gssg.db") as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [("0001",)]
    db.close()
    assert _backup_names(scheduled) == history

    def fail_copy(_source, _destination):
        raise OSError("synthetic checkpoint failure")

    monkeypatch.setattr(backup_service, "_copy_db", fail_copy)
    assert backup_service.run_cli(arguments) == 1
    assert checkpoint.is_dir()
    assert _backup_names(checkpoint.parent) == {checkpoint.name}
    assert _backup_names(scheduled) == history


def test_deploy_snapshot_copies_without_a_pending_migration_or_pruning_checkpoints(
    tmp_path, capsys
):
    checkpoints = tmp_path / "backups" / "deploy-checkpoints"
    for day in range(10, 13):
        _completed_backup(checkpoints, f"202609{day}-020000")
    history = _backup_names(checkpoints)
    arguments = ["--data-dir", str(tmp_path)]
    with sqlite3.connect(tmp_path / "gssg.db") as db:
        db.execute("CREATE TABLE alembic_version (version_num TEXT NOT NULL)")
        db.execute("INSERT INTO alembic_version VALUES ('0001')")
        db.commit()
        assert backup_service.run_cli(["--migration-state", *arguments]) == 0
        head = json.loads(capsys.readouterr().out)["candidate_revisions"][0]
        db.execute("UPDATE alembic_version SET version_num = ?", (head,))
    db.close()

    for _ in range(4):
        assert backup_service.run_cli(["--deploy-snapshot", *arguments]) == 0
        result = json.loads(capsys.readouterr().out)
    assert result["migration_needed"] is False
    snapshots = tmp_path / "backups" / "pre-switch"
    assert len(_backup_names(snapshots)) == 3
    with sqlite3.connect(snapshots / result["checkpoint"] / "gssg.db") as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [(head,)]
    db.close()
    assert _backup_names(checkpoints) == history


def test_migration_state_fails_closed_on_unrecognized_schema(tmp_path, capsys):
    with sqlite3.connect(tmp_path / "gssg.db") as db:
        db.execute("CREATE TABLE alembic_version (version_num TEXT NOT NULL)")
        db.execute("INSERT INTO alembic_version VALUES ('not_in_candidate')")
    db.close()
    assert backup_service.run_cli(["--migration-state", "--data-dir", str(tmp_path)]) == 1
    assert "state unknown" in capsys.readouterr().err


def _seed_database(data: Path, revision: str = "a_newer_version") -> None:
    data.mkdir(exist_ok=True)
    with sqlite3.connect(data / "gssg.db") as db:
        db.execute("CREATE TABLE alembic_version (version_num TEXT NOT NULL)")
        db.execute("INSERT INTO alembic_version VALUES (?)", (revision,))
    db.close()


class _October(datetime):
    @classmethod
    def now(cls, tz: tzinfo | None = None) -> datetime:
        return datetime(2026, 10, 1, 22, 30, tzinfo=tz)


def test_nightly_copies_only_the_database_and_keeps_a_week(tmp_path, monkeypatch):
    monkeypatch.setattr(backup_service, "datetime", _October)
    # The revision is unknown to this code: the night after a rollback still counts.
    _seed_database(tmp_path)
    (tmp_path / "vault").mkdir()
    (tmp_path / "vault" / "passport.pdf").write_bytes(b"synthetic")
    nightly = tmp_path / "backups" / "nightly"
    for day in range(1, 9):
        _completed_backup(nightly, f"202609{day:02d}-020000-000000-x")
    snapshots = tmp_path / "backups" / "pre-switch"
    _completed_backup(snapshots, "20260901-020000-000000-x")

    assert backup_service.run_cli(["--database-only", "--data-dir", str(tmp_path)]) == 0

    names = sorted(_backup_names(nightly))
    assert len(names) == 7
    assert "gssg-backup-20260902-020000-000000-x" not in names
    newest = nightly / names[-1]
    assert not (newest / "vault").exists()
    with sqlite3.connect(newest / "gssg.db") as db:
        assert db.execute("SELECT version_num FROM alembic_version").fetchall() == [
            ("a_newer_version",)
        ]
    db.close()
    assert len(_backup_names(snapshots)) == 1


@pytest.mark.parametrize("options", [["--database-only"], ["--keep", "2"]])
def test_a_scheduled_copy_never_fills_the_disk(tmp_path, monkeypatch, capsys, options):
    _seed_database(tmp_path)
    history = tmp_path / "backups" / ("nightly" if "--database-only" in options else "auto")
    for day in (1, 2):
        _completed_backup(history, f"2026090{day}-020000")
    before = _backup_names(history)
    usage = shutil.disk_usage(tmp_path)
    monkeypatch.setattr(
        backup_service.shutil,
        "disk_usage",
        lambda _path: usage._replace(free=backup_service._RESERVED_BYTES),
    )

    assert backup_service.run_cli([*options, "--data-dir", str(tmp_path)]) == 1

    assert _backup_names(history) == before
    assert "not enough disk space" in capsys.readouterr().err


@pytest.mark.parametrize("options", [["--database-only"], []])
def test_the_space_check_counts_changes_still_in_the_wal(tmp_path, monkeypatch, capsys, options):
    with closing(sqlite3.connect(tmp_path / "gssg.db")) as live:
        live.execute("PRAGMA journal_mode = WAL")
        live.execute("PRAGMA wal_autocheckpoint = 0")
        live.execute("CREATE TABLE alembic_version (version_num TEXT NOT NULL)")
        live.execute("INSERT INTO alembic_version VALUES ('0001')")
        live.execute("CREATE TABLE blob (data BLOB)")
        live.execute("INSERT INTO blob VALUES (zeroblob(2097152))")
        live.commit()
        on_disk = (tmp_path / "gssg.db").stat().st_size
        assert on_disk < 2**20
        usage = shutil.disk_usage(tmp_path)
        free = backup_service._RESERVED_BYTES + 2**20
        monkeypatch.setattr(
            backup_service.shutil, "disk_usage", lambda _path: usage._replace(free=free)
        )

        assert backup_service.run_cli([*options, "--data-dir", str(tmp_path)]) == 1

    assert "not enough disk space" in capsys.readouterr().err


def test_nightly_clears_a_copy_cut_off_by_a_power_failure_but_not_a_running_one(tmp_path):
    _seed_database(tmp_path)
    nightly = tmp_path / "backups" / "nightly"
    dead, running = nightly / ".pending-dead", nightly / ".pending-running"
    for partial in (dead, running):
        partial.mkdir(parents=True)
        (partial / "gssg.db").write_bytes(b"partial")
    three_hours_ago = (datetime.now() - timedelta(hours=3)).timestamp()
    os.utime(dead, (three_hours_ago, three_hours_ago))

    assert backup_service.run_cli(["--database-only", "--data-dir", str(tmp_path)]) == 0

    assert not dead.exists()
    assert running.is_dir()
