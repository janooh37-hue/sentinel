"""Migration 0132 creates the App feedback tables exactly as the models declare them."""

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from app.db.base import Base
from app.db.models import FeedbackSolution, FeedbackSubmission

ROOT = Path(__file__).resolve().parents[2]
REVISION = "0132_feedback"
PARENT = "0131_vehicle_movement_evidence"
TABLES = (
    "feedback_submissions",
    "feedback_events",
    "feedback_relations",
    "feedback_briefs",
    "feedback_saved_replies",
)


def _shape(engine: Engine, tables: tuple[str, ...] = TABLES) -> dict[str, object]:
    inspector = inspect(engine)
    return {
        table: (
            [
                (c["name"], str(c["type"]), c["nullable"], c["default"])
                for c in inspector.get_columns(table)
            ],
            sorted(
                (i["name"], tuple(i["column_names"]), i["unique"])
                for i in inspector.get_indexes(table)
            ),
            sorted(
                (u["name"], tuple(u["column_names"]))
                for u in inspector.get_unique_constraints(table)
            ),
            sorted((c["name"], c["sqltext"]) for c in inspector.get_check_constraints(table)),
            sorted(
                (tuple(f["constrained_columns"]), f["referred_table"], f["options"].get("ondelete"))
                for f in inspector.get_foreign_keys(table)
            ),
            # AUTOINCREMENT keeps ids, and so FB- refs, from ever being reused.
            "AUTOINCREMENT" in _ddl(engine, table),
        )
        for table in tables
    }


def _ddl(engine: Engine, table: str) -> str:
    with engine.connect() as connection:
        return str(
            connection.exec_driver_sql(
                "SELECT sql FROM sqlite_master WHERE name = ?", (table,)
            ).scalar_one()
        )


def test_feedback_migration_matches_models_and_downgrades(tmp_path: Path) -> None:
    url = f"sqlite:///{(tmp_path / 'feedback.db').as_posix()}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, PARENT)
    command.upgrade(config, REVISION)

    migrated = create_engine(url)
    declared = create_engine(f"sqlite:///{(tmp_path / 'models.db').as_posix()}")
    try:
        Base.metadata.create_all(declared, tables=[Base.metadata.tables[t] for t in TABLES])
        assert _shape(migrated) == _shape(declared)

        command.downgrade(config, PARENT)
        assert set(TABLES).isdisjoint(inspect(migrated).get_table_names())
        command.upgrade(config, REVISION)
        assert set(TABLES) <= set(inspect(migrated).get_table_names())
    finally:
        migrated.dispose()
        declared.dispose()


def test_solution_migration_does_not_publish_or_remove_existing_feedback(tmp_path: Path) -> None:
    url = f"sqlite:///{(tmp_path / 'feedback.db').as_posix()}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    solutions_revision = "0133_feedback_solutions"
    command.upgrade(config, REVISION)
    migrated = create_engine(url)
    declared = create_engine("sqlite://")
    try:
        with Session(migrated) as db:
            # Plain SQL: the model maps ``users`` columns that later revisions add.
            submitter_id = (
                db.connection()
                .exec_driver_sql(
                    "INSERT INTO users(email,password_hash) VALUES('employee@example.test','x')"
                )
                .lastrowid
            )
            submission = FeedbackSubmission(
                submitter_user_id=submitter_id,
                kind="help_question",
                summary="Private title",
                body="Private message",
                status="resolved",
                route_pattern="/leaves",
                ui_language="en",
            )
            db.add(submission)
            db.commit()
            sid = submission.id

        command.upgrade(config, solutions_revision)
        table = FeedbackSolution.__tablename__
        Base.metadata.create_all(declared, tables=[FeedbackSolution.__table__])
        assert _shape(migrated, (table,)) == _shape(declared, (table,))
        with Session(migrated) as db:
            assert db.scalars(select(FeedbackSolution)).all() == []
            db.add(
                FeedbackSolution(
                    id=2**52,
                    submission_id=sid,
                    question_en="A general question?",
                    question_ar="سؤال عام؟",
                    answer_en="A general answer.",
                    answer_ar="إجابة عامة.",
                    published=True,
                )
            )
            db.commit()

        command.downgrade(config, REVISION)
        assert not inspect(migrated).has_table(table)
        with Session(migrated) as db:
            original = db.get(FeedbackSubmission, sid)
            assert original is not None
            assert (original.body, original.status) == ("Private message", "resolved")

        command.upgrade(config, solutions_revision)
        with Session(migrated) as db:
            assert db.scalars(select(FeedbackSolution)).all() == []
    finally:
        migrated.dispose()
        declared.dispose()
