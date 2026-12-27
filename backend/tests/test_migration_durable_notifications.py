"""0153 adds claim times, message keys and retry state, and takes them away again."""

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

_ADDED = {
    "outbound_messages": {"claimed_at", "idempotency_key"},
    "group_announcements": {"idempotency_key"},
    "group_announcement_sends": {"claimed_at", "attempts", "next_retry_at"},
}
_PREVIOUS = "0152_uniform_shared_drawings"


def _config(url: str) -> Config:
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def test_upgrade_keeps_old_rows_and_downgrade_removes_the_columns(tmp_path, monkeypatch):
    url = f"sqlite:///{tmp_path / 'm.db'}"
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    config = _config(url)
    command.upgrade(config, _PREVIOUS)
    engine = create_engine(url)

    def columns(table: str) -> set[str]:
        return {c["name"] for c in inspect(engine).get_columns(table)}

    def indexes(table: str) -> set[str]:
        return {i["name"] for i in inspect(engine).get_indexes(table)}

    before = {table: (columns(table), indexes(table)) for table in _ADDED}
    with engine.begin() as db:
        db.execute(
            text(
                "INSERT INTO group_announcement_sends "
                "(announcement_id, group_id, group_name, status, created_at) "
                "VALUES (1, 'g', 'G', 'failed', '2026-01-01 00:00:00')"
            )
        )

    command.upgrade(config, "0153_durable_notifications")
    for table, added in _ADDED.items():
        assert columns(table) == before[table][0] | added
        assert all(
            c["nullable"] for c in inspect(engine).get_columns(table) if c["name"] in added
        )
    assert "ux_outbound_messages_idempotency_key" in indexes("outbound_messages")
    assert "ux_group_announcements_idempotency_key" in indexes("group_announcements")
    insert = text(
        "INSERT INTO group_announcements (attachment_kind, created_at, idempotency_key) "
        "VALUES ('none', '2026-01-01 00:00:00', :key)"
    )
    with engine.begin() as db:
        db.execute(insert, [{"key": None}, {"key": None}, {"key": "k"}])
    with engine.connect() as db:
        try:
            db.execute(insert, {"key": "k"})
        except Exception as exc:
            assert "UNIQUE" in str(exc)
        else:
            raise AssertionError("a second row took the same key")

    command.downgrade(config, _PREVIOUS)
    for table in _ADDED:
        assert (columns(table), indexes(table)) == before[table]
    with engine.connect() as db:
        assert db.scalar(text("SELECT status FROM group_announcement_sends")) == "failed"
    engine.dispose()
