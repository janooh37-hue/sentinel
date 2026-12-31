"""Renewals board stages, lazy renewals, missing dates and stage changes."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy import text as sql_text
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.errors import ConflictError, NotFoundError
from app.core.clock import organization_today
from app.db.base import Base
from app.db.models import AuditLog, Employee, ExpiryFollowup, User, UserPermission
from app.db.session import get_db
from app.main import create_app
from app.services import expiry_board_service
from tests.conftest import make_user

_TODAY = date(2026, 12, 30)


def _at(day: date, hour: int = 10) -> datetime:
    return datetime.combine(day, time(hour=hour))


def _employee(
    db: Session,
    employee_id: str,
    *,
    status: str = "Active",
    uae: date | None = None,
    passport: date | None = None,
    name: str | None = None,
    contact: str | None = None,
    msg_language: str = "ar",
) -> Employee:
    employee = Employee(
        id=employee_id,
        name_en=name or f"Employee {employee_id}",
        name_ar=f"موظف {employee_id}",
        status=status,
        uae_id_expiry=uae,
        passport_expiry=passport,
        contact=contact,
        msg_language=msg_language,
    )
    db.add(employee)
    db.commit()
    return employee


def _followup(
    db: Session,
    user_id: int,
    employee_id: str,
    doc_type: str,
    expiry_date: date,
    *,
    stage: str = "told",
    stage_since: datetime | None = None,
    closed_at: datetime | None = None,
) -> ExpiryFollowup:
    now = stage_since or _at(_TODAY)
    row = ExpiryFollowup(
        employee_id=employee_id,
        doc_type=doc_type,
        expiry_date=expiry_date,
        stage=stage,
        stage_since=now,
        updated_by_user_id=user_id,
        created_at=now,
        updated_at=now,
        closed_at=closed_at,
    )
    db.add(row)
    db.commit()
    return row


def _grant(db: Session, user_id: int, capability: str, effect: str = "grant") -> None:
    db.add(UserPermission(user_id=user_id, capability=capability, effect=effect))
    db.commit()
    user = db.get(User, user_id)
    if user is not None:
        user._effective_caps_cache = None


def _client(db: Session, user) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def test_board_stages_message_and_missing_dates(db_session: Session) -> None:
    user = make_user(db_session, role="manager")
    _employee(
        db_session,
        "G1",
        uae=_TODAY + timedelta(days=10),
        contact="0501234567",
        msg_language="ar",
    )
    _employee(
        db_session,
        "G2",
        status="Loaned",
        passport=_TODAY + timedelta(days=20),
        contact="",
        msg_language="en",
    )
    _employee(
        db_session,
        "G3",
        status="Resigned",
        uae=_TODAY + timedelta(days=5),
        passport=_TODAY + timedelta(days=5),
    )
    _followup(
        db_session,
        user.id,
        "G1",
        "uae_id",
        _TODAY + timedelta(days=10),
        stage="told",
        stage_since=_at(_TODAY - timedelta(days=9)),
    )
    _followup(
        db_session,
        user.id,
        "G2",
        "passport",
        _TODAY + timedelta(days=20),
        stage="with_authority",
        stage_since=_at(_TODAY - timedelta(days=2)),
    )

    out = expiry_board_service.board(db_session, today=_TODAY, within=90)

    by_key = {(card.employee_id, card.doc_type): card for card in out.items}
    assert set(by_key) == {("G1", "uae_id"), ("G2", "passport")}
    g1 = by_key[("G1", "uae_id")]
    assert (g1.stage, g1.days_remaining, g1.no_news_days) == ("told", 10, 9)
    assert g1.message_language == "ar"
    assert "صلاحية هويتك الإماراتية" in g1.message_text
    assert "09/01/2027" in g1.message_text
    assert g1.has_usable_phone is True
    g2 = by_key[("G2", "passport")]
    assert (g2.stage, g2.days_remaining, g2.no_news_days) == ("with_authority", 20, 2)
    assert g2.message_language == "en"
    assert "Your passport expires on 19/01/2027" in g2.message_text
    assert g2.has_usable_phone is False
    assert {(item.employee_id, item.doc_type) for item in out.missing} == {
        ("G1", "passport"),
        ("G2", "uae_id"),
    }
    assert all(item.employee_id != "G3" for item in out.missing)


def test_changed_expiry_closes_into_renewed_for_30_days(db_session: Session) -> None:
    user = make_user(db_session, role="manager")
    old = _TODAY + timedelta(days=5)
    employee = _employee(db_session, "G10", uae=old)
    row = _followup(
        db_session,
        user.id,
        "G10",
        "uae_id",
        old,
        stage="with_authority",
        stage_since=_at(_TODAY - timedelta(days=12)),
    )
    new_expiry = _TODAY + timedelta(days=365)
    changed_at = _at(_TODAY - timedelta(days=3))
    employee.uae_id_expiry = new_expiry
    employee.updated_at = changed_at
    db_session.commit()

    out = expiry_board_service.board(db_session, today=_TODAY, within=90)

    card = next(card for card in out.items if card.employee_id == "G10")
    assert card.stage == "renewed"
    assert card.expiry_date == new_expiry
    assert card.days_remaining == 365
    db_session.refresh(row)
    assert row.closed_at == changed_at

    row.closed_at = _at(_TODAY - timedelta(days=31))
    db_session.commit()
    out = expiry_board_service.board(db_session, today=_TODAY, within=90)
    assert all(card.employee_id != "G10" for card in out.items)


def test_a_corrected_date_is_not_a_renewal_and_a_short_one_shows_once(db_session: Session) -> None:
    user = make_user(db_session, role="manager")
    old = _TODAY + timedelta(days=40)
    earlier = _employee(db_session, "G11", uae=old)
    short = _employee(db_session, "G12", uae=old)
    for employee_id in ("G11", "G12"):
        _followup(db_session, user.id, employee_id, "uae_id", old)
    earlier.uae_id_expiry = _TODAY + timedelta(days=4)
    short.uae_id_expiry = _TODAY + timedelta(days=60)
    # Fixed times: the board below is read on a fixed day.
    earlier.updated_at = short.updated_at = _at(_TODAY)
    db_session.commit()

    out = expiry_board_service.board(db_session, today=_TODAY, within=90)

    assert [(c.employee_id, c.stage) for c in out.items] == [
        ("G11", "needs_action"),
        ("G12", "needs_action"),
    ]
    # Outside the chosen window only a real renewal is left to show.
    near = expiry_board_service.board(db_session, today=_TODAY, within=1)
    assert [(c.employee_id, c.stage) for c in near.items] == [("G12", "renewed")]


def test_a_document_nobody_moved_still_shows_as_renewed(db_session: Session) -> None:
    employee = _employee(db_session, "G13", passport=_TODAY + timedelta(days=10))
    expiry_board_service.sync_followups(
        db_session, today=_TODAY, now=_at(_TODAY - timedelta(days=5))
    )
    assert [c.stage for c in expiry_board_service.board(db_session, today=_TODAY).items] == [
        "needs_action"
    ]

    employee.passport_expiry = _TODAY + timedelta(days=1800)
    employee.updated_at = _at(_TODAY - timedelta(days=1))
    db_session.commit()

    for within in (90, 3650):
        out = expiry_board_service.board(db_session, today=_TODAY, within=within)
        assert [(c.employee_id, c.stage) for c in out.items] == [("G13", "renewed")]


@pytest.mark.parametrize(
    ("doc_type", "days", "language", "text"),
    [
        (
            "passport",
            -3,
            "ar",
            "عزيزي موظف G1،\nانتهت صلاحية جواز سفرك بتاريخ 27/12/2026.\n"  # noqa: RUF001
            "يرجى تجديده وإحضار النسخة الجديدة إلى مكتب الإدارة.\n"
            "إدارة مركز الإصلاح والتأهيل بالوثبة",
        ),
        (
            "uae_id",
            9,
            "en",
            "Dear Employee G1,\nYour Emirates ID expires on 08/01/2027.\n"
            "Please start the renewal and bring the new copy to the administration office.\n"
            "Al Wathba Rehabilitation Centre",
        ),
    ],
)
def test_the_message_names_the_employee_and_is_signed(
    db_session: Session, doc_type: str, days: int, language: str, text: str
) -> None:
    field = "uae" if doc_type == "uae_id" else "passport"
    _employee(db_session, "G1", msg_language=language, **{field: _TODAY + timedelta(days=days)})
    (card,) = expiry_board_service.board(db_session, today=_TODAY).items
    assert card.message_text == text


def test_the_board_opens_while_another_writer_is_busy(tmp_path: Path) -> None:
    engine = create_engine(
        f"sqlite:///{(tmp_path / 'busy.db').as_posix()}", connect_args={"timeout": 0}
    )
    with engine.connect() as conn:
        conn.exec_driver_sql("PRAGMA journal_mode=WAL")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        _employee(db, "G1", uae=_TODAY + timedelta(days=5))
    with Session(engine) as writer, Session(engine) as db:
        writer.execute(sql_text("BEGIN IMMEDIATE"))
        assert [c.employee_id for c in expiry_board_service.board(db, today=_TODAY).items] == ["G1"]
        writer.rollback()
        expiry_board_service.board(db, today=_TODAY)
        assert db.scalars(select(ExpiryFollowup.employee_id)).all() == ["G1"]
    engine.dispose()


def test_two_people_moving_one_card_cannot_both_succeed(tmp_path: Path) -> None:
    engine = create_engine(
        f"sqlite:///{(tmp_path / 'race.db').as_posix()}", connect_args={"timeout": 10}
    )
    Base.metadata.create_all(engine)
    expiry = organization_today() + timedelta(days=10)
    with Session(engine) as db:
        make_user(db, role="manager")
        _employee(db, "G20", uae=expiry)
        db.commit()
    start = threading.Barrier(2)

    def move(stage: str) -> str:
        with Session(engine) as db:
            user = db.scalars(select(User)).one()
            start.wait()
            try:
                expiry_board_service.change_stage(
                    db,
                    user=user,
                    employee_id="G20",
                    doc_type="uae_id",
                    expiry_date=expiry,
                    seen_stage="needs_action",
                    stage=stage,  # type: ignore[arg-type]
                )
            except ConflictError:
                return "conflict"
            return stage

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(move, ("told", "with_authority")))
    assert results.count("conflict") == 1
    with Session(engine) as db:
        assert db.scalars(select(ExpiryFollowup.stage)).all() == [
            next(r for r in results if r != "conflict")
        ]
    engine.dispose()


def test_missing_dates_returns_every_working_employee_without_cutting(
    db_session: Session,
) -> None:
    for index in range(120):
        _employee(db_session, f"G{1000 + index}")

    out = expiry_board_service.board(db_session, today=_TODAY, within=90)

    assert len(out.missing) == 240
    assert {item.employee_id for item in out.missing} == {
        f"G{1000 + index}" for index in range(120)
    }


def test_stage_change_creates_and_moves_back_with_audit(db_session: Session) -> None:
    user = make_user(db_session, role="manager")
    expiry = _TODAY + timedelta(days=10)
    _employee(db_session, "G20", uae=expiry)

    created = expiry_board_service.change_stage(
        db_session,
        user=user,
        employee_id="G20",
        doc_type="uae_id",
        expiry_date=expiry,
        seen_stage="needs_action",
        stage="told",
    )
    assert created.stage == "told" and created.stage_since is not None
    row = db_session.scalar(select(ExpiryFollowup))
    assert row is not None and row.stage == "told" and row.updated_by_user_id == user.id

    with_authority = expiry_board_service.change_stage(
        db_session,
        user=user,
        employee_id="G20",
        doc_type="uae_id",
        expiry_date=expiry,
        seen_stage="told",
        stage="with_authority",
    )
    assert with_authority.stage == "with_authority"
    back = expiry_board_service.change_stage(
        db_session,
        user=user,
        employee_id="G20",
        doc_type="uae_id",
        expiry_date=expiry,
        seen_stage="with_authority",
        stage="told",
    )
    assert back.stage == "told"

    removed = expiry_board_service.change_stage(
        db_session,
        user=user,
        employee_id="G20",
        doc_type="uae_id",
        expiry_date=expiry,
        seen_stage="told",
        stage="needs_action",
    )
    assert removed.stage == "needs_action"
    # The document is still followed, so that its renewal is noticed.
    assert db_session.scalars(select(ExpiryFollowup.stage)).all() == ["needs_action"]
    audit = list(
        db_session.scalars(
            select(AuditLog).where(AuditLog.action == "expiry_followup_stage").order_by(AuditLog.id)
        )
    )
    assert len(audit) == 4
    assert audit[0].entity_type == "employee" and audit[0].entity_id == "G20"
    assert '"from": "needs_action", "to": "told"' in (audit[0].payload or "")
    assert audit[-1].actor == user.employee_id or audit[-1].actor == user.email


def test_stage_change_refuses_stale_date_stage_or_status(db_session: Session) -> None:
    user = make_user(db_session, role="manager")
    expiry = _TODAY + timedelta(days=10)
    employee = _employee(db_session, "G30", uae=expiry)
    _followup(db_session, user.id, "G30", "uae_id", expiry, stage="told")

    with pytest.raises(ConflictError) as stale_stage:
        expiry_board_service.change_stage(
            db_session,
            user=user,
            employee_id="G30",
            doc_type="uae_id",
            expiry_date=expiry,
            seen_stage="needs_action",
            stage="with_authority",
        )
    assert stale_stage.value.code == "EXPIRY_STAGE_CHANGED"

    with pytest.raises(ConflictError) as stale_date:
        expiry_board_service.change_stage(
            db_session,
            user=user,
            employee_id="G30",
            doc_type="uae_id",
            expiry_date=expiry - timedelta(days=1),
            seen_stage="told",
            stage="with_authority",
        )
    assert stale_date.value.code == "EXPIRY_CHANGED"

    employee.status = "Resigned"
    db_session.commit()
    with pytest.raises(ConflictError) as inactive:
        expiry_board_service.change_stage(
            db_session,
            user=user,
            employee_id="G30",
            doc_type="uae_id",
            expiry_date=expiry,
            seen_stage="told",
            stage="with_authority",
        )
    assert inactive.value.code == "EXPIRY_CHANGED"

    with pytest.raises(NotFoundError):
        expiry_board_service.change_stage(
            db_session,
            user=user,
            employee_id="G404",
            doc_type="uae_id",
            expiry_date=expiry,
            seen_stage="needs_action",
            stage="told",
        )


def test_board_and_stage_api_permissions_and_conflict(api_db: Session) -> None:
    expiry = _TODAY + timedelta(days=20)
    _employee(api_db, "G40", uae=expiry)
    _employee(api_db, "G41", uae=expiry)
    viewer = make_user(api_db, role="operator", email="viewer@x.ae")
    editor = make_user(api_db, role="operator", email="editor@x.ae")
    _grant(api_db, editor.id, "employees.edit")
    denied = make_user(api_db, role="operator", email="denied@x.ae")
    _grant(api_db, denied.id, "expiry.view", "deny")

    board_response = _client(api_db, viewer).get("/api/v1/expiry/board?within=90")
    assert board_response.status_code == 200, board_response.text
    body = board_response.json()
    assert {card["employee_id"] for card in body["items"]} >= {"G40", "G41"}

    denied_board = _client(api_db, denied).get("/api/v1/expiry/board")
    assert denied_board.status_code == 403

    payload = {
        "employee_id": "G40",
        "doc_type": "uae_id",
        "expiry_date": expiry.isoformat(),
        "seen_stage": "needs_action",
        "stage": "told",
    }
    no_edit = _client(api_db, viewer).put("/api/v1/expiry/stage", json=payload)
    assert no_edit.status_code == 403
    assert no_edit.json()["error"]["details"]["capability"] == "employees.edit"

    denied_edit = _client(api_db, denied).put("/api/v1/expiry/stage", json=payload)
    assert denied_edit.status_code == 403

    ok = _client(api_db, editor).put("/api/v1/expiry/stage", json=payload)
    assert ok.status_code == 200, ok.text
    assert ok.json()["stage"] == "told"
    assert (
        api_db.scalar(select(AuditLog.id).where(AuditLog.action == "expiry_followup_stage"))
        is not None
    )
    conflict = _client(api_db, editor).put(
        "/api/v1/expiry/stage",
        json={**payload, "seen_stage": "needs_action", "stage": "with_authority"},
    )
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "EXPIRY_STAGE_CHANGED"
