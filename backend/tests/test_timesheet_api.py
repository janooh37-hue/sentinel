"""Routes, capability gates, and the freeze-on-download contract."""

from __future__ import annotations

import io
import logging
from dataclasses import fields
from datetime import date
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.api.errors import NotFoundError
from app.api.v1 import timesheet as timesheet_api
from app.core import timesheet_xlsx
from app.core.constants import ARABIC_MONTHS
from app.db import session as session_mod
from app.db.models import (
    Absence,
    AuditLog,
    Base,
    Employee,
    Leave,
    TimesheetDesignation,
    TimesheetPeriod,
    TimesheetRosterAssignment,
    TimesheetSnapshotRow,
    TimesheetStartAck,
    User,
    UserPermission,
)
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.schemas.timesheet import TimesheetRosterAssignmentWrite, TimesheetStartAckRequest
from app.services import perm_service
from app.services import timesheet_service as svc

XLSX_PREFIX = "application/vnd.openxmlformats-officedocument.spreadsheetml"


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    db_file = tmp_path / "timesheet.db"
    eng = create_engine(
        f"sqlite:///{db_file}", future=True, connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    svc.seed_designations(db)  # metadata.create_all skips the migration seed
    try:
        yield db
    finally:
        db.close()


@pytest.fixture()
def db_session(api_db) -> Session:
    """Shadow the conftest fixture so the client and the seeds share one DB."""
    return api_db


def _client_for(api_db: Session, role: str, email: str) -> TestClient:
    user = User(email=email, password_hash="x", role=role, status="active")
    api_db.add(user)
    api_db.commit()
    api_db.refresh(user)
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app, raise_server_exceptions=True)
    client.user_id = user.id  # type: ignore[attr-defined]
    return client


@pytest.fixture()
def client(api_db) -> TestClient:
    """A manager: `timesheet.view` (inherited) + `timesheet.edit`."""
    return _client_for(api_db, "manager", "mgr@x.ae")


@pytest.fixture()
def viewer_client(api_db) -> TestClient:
    """An operator: `timesheet.view` only — the read-only half of the page."""
    return _client_for(api_db, "operator", "ops@x.ae")


def _guard(db: Session) -> None:
    designation = db.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db.add(
        Employee(
            id="G1001",
            name_en="TEST GUARD",
            nationality="الإمارات",
            doj=date(2020, 1, 1),
        )
    )
    db.add(
        TimesheetRosterAssignment(
            employee_id="G1001",
            designation_id=designation.id,
            effective_from=date(2026, 1, 1),
        )
    )
    db.commit()


def _driver(db: Session) -> None:
    designation = db.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    db.add(
        Employee(
            id="G2000",
            name_en="TEST DRIVER",
            nationality="الإمارات",
            doj=date(2020, 1, 1),
        )
    )
    db.add(
        TimesheetRosterAssignment(
            employee_id="G2000",
            designation_id=designation.id,
            effective_from=date(2026, 1, 1),
        )
    )
    db.commit()


def _add_assignment(
    db: Session,
    employee_id: str,
    designation_id: int | None,
    effective_from: date = date(2026, 1, 1),
) -> None:
    db.add(
        TimesheetRosterAssignment(
            employee_id=employee_id,
            designation_id=designation_id,
            effective_from=effective_from,
        )
    )


# --------------------------------------------------------------------------- #
# the grid
# --------------------------------------------------------------------------- #


def test_get_returns_the_grid(client, db_session):
    _guard(db_session)
    body = client.get("/api/v1/timesheet/2026/7").json()
    assert body["days_in_month"] == 31
    assert body["post_count"] == 249
    assert body["rows"][0]["employee_id"] == "G1001"
    assert body["rows"][0]["codes"][0] == "P"


def test_the_grid_response_loses_no_field(client, db_session):
    """Every ``MonthGrid`` and ``GridRow`` field reaches the page.

    Asserted against the dataclasses, so a field added to the service and
    forgotten in the schema fails here instead of silently disabling a feature.
    """

    _guard(db_session)
    client.put(
        "/api/v1/timesheet/2026/7/cell",
        json={"employee_id": "G1001", "day": 9, "code": "AB", "note": "no show"},
    )
    body = client.get("/api/v1/timesheet/2026/7").json()

    grid_fields = {f.name for f in fields(svc.MonthGrid)}
    row_fields = {f.name for f in fields(svc.GridRow)}
    assert len(grid_fields) == 11 and len(row_fields) == 16
    assert set(body) == grid_fields
    row = body["rows"][0]
    assert set(row) == row_fields
    assert row["designation_id"] == db_session.query(TimesheetRosterAssignment).one().designation_id
    assert row["joined_day"] is None
    assert row["left_day"] is None
    assert row["start_confirmed"] is False


def test_notes_serialise_with_string_keys(client, db_session):
    """``dict[int, str]`` in Python; the page indexes it as ``notes[String(day)]``."""

    _guard(db_session)
    client.put(
        "/api/v1/timesheet/2026/7/cell",
        json={"employee_id": "G1001", "day": 9, "code": "AB", "note": "no show"},
    )
    notes = client.get("/api/v1/timesheet/2026/7").json()["rows"][0]["notes"]
    assert notes == {"9": "no show"}
    assert [type(key) for key in notes] == [str]


def test_a_warning_may_name_someone_with_no_row(client, db_session):
    """``warnings`` and ``removed`` are top-level, never nested in a row."""

    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db_session.add(
        Employee(
            id="G1002",
            name_en="GONE GUARD",
            nationality="الإمارات",
            doj=date(2020, 1, 1),
            end_date=date(2026, 6, 20),
            status="Active",
        )
    )
    _add_assignment(db_session, "G1002", designation.id)
    db_session.commit()

    body = client.get("/api/v1/timesheet/2026/7").json()
    assert [row["employee_id"] for row in body["rows"]] == []
    warning = next(item for item in body["warnings"] if item["kind"] == "departed_but_active")
    assert warning["employee_id"] == "G1002"
    assert set(warning) == {
        "employee_id",
        "kind",
        "detail",
        "count",
        "suggested_post_count",
        "leave_id",
    }
    assert warning["count"] is None
    assert warning["suggested_post_count"] is None
    assert warning["leave_id"] is None
    removed = body["removed"][0]
    assert set(removed) == {f.name for f in fields(svc.Removed)}
    assert (removed["employee_id"], removed["last_day"], removed["month"], removed["year"]) == (
        "G1002",
        20,
        6,
        2026,
    )
    assert (removed["designation_id"], removed["designation_en"], removed["designation_ar"]) == (
        designation.id,
        designation.name_en,
        designation.name_ar,
    )


def test_grid_returns_the_overflow_fix_and_the_live_leave_id(client, db_session):
    _guard(db_session)
    leave = Leave(
        employee_id="G1001",
        leave_type="Unknown",
        start_date=date(2026, 7, 1),
        end_date=date(2026, 7, 1),
        days=1,
        status="Approved",
    )
    db_session.add(leave)
    db_session.commit()

    grid = client.get("/api/v1/timesheet/2026/7").json()
    (blocking,) = grid["blocking"]
    assert blocking["kind"] == "stat_overflow"
    assert blocking["suggested_post_count"] == 0
    assert blocking["detail"] == "1 leave day does not fit below the line. Set the post count to 0."
    (warning,) = grid["warnings"]
    assert warning["kind"] == "unknown_leave"
    assert warning["leave_id"] == leave.id


def test_an_impossible_month_is_refused_not_a_500(client):
    assert client.get("/api/v1/timesheet/2026/13").status_code == 422
    assert client.get("/api/v1/timesheet/2026/0").status_code == 422


def test_the_drivers_sheet_is_its_own_grid(client, db_session):
    _guard(db_session)
    _driver(db_session)
    assert [r["employee_id"] for r in client.get("/api/v1/timesheet/2026/7").json()["rows"]] == [
        "G1001"
    ]
    body = client.get("/api/v1/timesheet/2026/7?sheet=drivers").json()
    assert [r["employee_id"] for r in body["rows"]] == ["G2000"]
    assert body["sheet"] == "drivers"


# --------------------------------------------------------------------------- #
# editing
# --------------------------------------------------------------------------- #


def test_put_cell_marks_absence(client, db_session):
    _guard(db_session)
    response = client.put(
        "/api/v1/timesheet/2026/7/cell",
        json={"employee_id": "G1001", "day": 9, "code": "AB", "note": "no show"},
    )
    assert response.status_code == 200
    assert client.get("/api/v1/timesheet/2026/7").json()["rows"][0]["codes"][8] == "AB"


def test_a_cell_edit_records_who_made_it(client, db_session):
    _guard(db_session)
    response = client.put(
        "/api/v1/timesheet/2026/7/cell",
        json={"employee_id": "G1001", "day": 14, "code": "AB"},
    )
    assert response.status_code == 200
    body = response.json()
    row = next(row for row in body["rows"] if row["employee_id"] == "G1001")
    assert row["edits"]["14"]["by"] == "mgr@x.ae"
    assert db_session.query(Absence).one().created_by == client.user_id
    audit = db_session.query(AuditLog).filter_by(action="timesheet.cell_set").one()
    assert audit.actor == "mgr@x.ae"


def test_a_bad_cell_code_answers_with_the_service_error(client, db_session):
    _guard(db_session)
    response = client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "ZZ"}
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "TIMESHEET_BAD_CODE"


def test_a_cell_edit_for_an_unknown_employee_is_a_404(client, db_session):
    _guard(db_session)
    response = client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G9998", "day": 9, "code": "AB"}
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"


def test_patch_sets_the_post_count(client, db_session):
    _guard(db_session)
    response = client.patch("/api/v1/timesheet/2026/7", json={"post_count": 0})
    assert response.status_code == 200
    assert response.json()["post_count"] == 0
    row = response.json()["rows"][0]
    assert row["stat_block"] == 2
    assert row["stat_codes"][0] == "P"


def test_leave_that_does_not_fit_below_the_line_blocks_export_and_close(client, db_session):
    _guard(db_session)  # the only row: post count 1 leaves no block 2 at all
    db_session.add(
        Leave(
            employee_id="G1001",
            leave_type="Annual Leave",
            start_date=date(2026, 7, 1),
            end_date=date(2026, 7, 3),
            days=3,
            status="Approved",
        )
    )
    db_session.commit()
    grid = client.patch("/api/v1/timesheet/2026/7", json={"post_count": 1}).json()
    assert grid["blocking"] == [
        {
            "employee_id": "",
            "kind": "stat_overflow",
            "detail": "3 leave days do not fit below the line. Set the post count to 0.",
            "count": 3,
            "suggested_post_count": 0,
            "leave_id": None,
        }
    ]

    for response in (
        client.get("/api/v1/timesheet/2026/7/export?variant=statistics"),
        client.post("/api/v1/timesheet/2026/7/close"),
    ):
        assert response.status_code == 422
        assert response.json()["error"]["details"]["blocking"] == [
            {
                "sheet": "main",
                "employee_id": "",
                "kind": "stat_overflow",
                "detail": "3 leave days do not fit below the line. Set the post count to 0.",
                "count": 3,
            }
        ]
    assert db_session.query(TimesheetSnapshotRow).count() == 0


def test_a_closed_month_rejects_a_cell_edit(client, db_session):
    _guard(db_session)
    client.get("/api/v1/timesheet/2026/7/export")
    response = client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
    )
    assert response.status_code == 409


def test_reopen_unlocks_it(client, db_session):
    _guard(db_session)
    client.get("/api/v1/timesheet/2026/7/export")
    assert client.post("/api/v1/timesheet/2026/7/reopen").status_code == 200
    assert (
        client.put(
            "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
        ).status_code
        == 200
    )


def test_close_and_reopen_record_the_actor(client, db_session):
    _guard(db_session)
    body = client.post("/api/v1/timesheet/2026/7/close").json()
    assert body["closed_at"] is not None
    assert body["closed_by"] == "mgr@x.ae"
    period = db_session.query(TimesheetPeriod).one()
    assert period.closed_by == client.user_id
    client.post("/api/v1/timesheet/2026/7/reopen")
    db_session.refresh(period)
    assert period.closed_at is None
    assert period.reopened_by == client.user_id


# --------------------------------------------------------------------------- #
# the starting-point acknowledgement
# --------------------------------------------------------------------------- #


def test_start_ack_is_204_idempotent_and_records_the_actor(client, db_session):
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db_session.add(
        Employee(
            id="G7176",
            name_en="NEW GUARD",
            nationality="الإمارات",
            doj=date(2026, 7, 14),
        )
    )
    _add_assignment(db_session, "G7176", designation.id)
    db_session.commit()

    first = client.post("/api/v1/timesheet/2026/7/start-ack", json={"employee_id": "G7176"})
    assert first.status_code == 204
    assert first.content == b""
    assert (
        client.post("/api/v1/timesheet/2026/7/start-ack", json={"employee_id": "G7176"}).status_code
        == 204
    )
    ack = db_session.query(TimesheetStartAck).one()
    assert ack.acked_by == client.user_id
    row = client.get("/api/v1/timesheet/2026/7").json()["rows"][0]
    assert row["start_confirmed"] is True
    assert row["joined_day"] == 14


def test_start_ack_is_allowed_on_a_closed_month(client, db_session):
    """Refusing it after the close would strand the flag forever."""

    _guard(db_session)
    client.get("/api/v1/timesheet/2026/7/export")
    assert client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is not None
    assert (
        client.post("/api/v1/timesheet/2026/7/start-ack", json={"employee_id": "G1001"}).status_code
        == 204
    )
    assert db_session.query(TimesheetStartAck).count() == 1


def test_start_ack_for_an_unknown_employee_is_a_404(client, db_session):
    _guard(db_session)
    response = client.post("/api/v1/timesheet/2026/7/start-ack", json={"employee_id": "G9999"})
    assert response.status_code == 404
    # The service's code, not Starlette's HTTP_404: a bare status assertion here
    # passes against a route that does not exist at all.
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"
    assert db_session.query(TimesheetStartAck).count() == 0


def test_start_ack_for_someone_off_the_roster_is_a_404(client, db_session):
    """Stored, it would render ``start_confirmed`` over a start nobody accepted.

    ``acknowledge_start`` only checks that the employee exists and
    ``timesheet_start_acks`` has no foreign key, so the roster clause has to be
    enforced on the way in.
    """

    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db_session.add(
        Employee(
            id="G3000",
            name_en="FUTURE GUARD",
            nationality="الإمارات",
            doj=date(2026, 9, 1),  # exists, but not on July's roster
        )
    )
    _add_assignment(db_session, "G3000", designation.id)
    db_session.commit()

    response = client.post("/api/v1/timesheet/2026/7/start-ack", json={"employee_id": "G3000"})
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_ON_SHEET"
    assert db_session.query(TimesheetStartAck).count() == 0
    # …and he is accepted for the month he does join.
    assert (
        client.post("/api/v1/timesheet/2026/9/start-ack", json={"employee_id": "G3000"}).status_code
        == 204
    )


# --------------------------------------------------------------------------- #
# the workbooks
# --------------------------------------------------------------------------- #


def test_export_returns_an_xlsx_with_an_rfc5987_arabic_filename(client, db_session):
    _guard(db_session)
    response = client.get("/api/v1/timesheet/2026/7/export?variant=attendance")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith(XLSX_PREFIX)
    disposition = response.headers["content-disposition"]
    assert disposition.startswith("attachment;")
    assert "filename*=UTF-8''" in disposition  # a bare filename= raises on latin-1
    assert quote("كشف حضور") in disposition
    assert client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is not None


@pytest.mark.parametrize("variant", ["attendance", "statistics"])
def test_loaned_employee_is_excluded_from_list_and_export(client, db_session, variant):
    _guard(db_session)
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db_session.add(
        Employee(
            id="G1002",
            name_en="LOANED GUARD",
            status="Active",
            nationality="الإمارات",
            doj=date(2020, 1, 1),
        )
    )
    _add_assignment(db_session, "G1002", designation.id)
    db_session.commit()
    previous = client.get("/api/v1/timesheet/2026/6").json()
    assert {row["employee_id"] for row in previous["rows"]} == {"G1001", "G1002"}

    db_session.get(Employee, "G1002").status = "Loaned"
    db_session.commit()
    for month in (6, 7):
        body = client.get(f"/api/v1/timesheet/2026/{month}").json()
        assert [row["employee_id"] for row in body["rows"]] == ["G1001"]
        assert body["removed"] == []

    response = client.get(f"/api/v1/timesheet/2026/7/export?variant={variant}")
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    sheet = workbook.active
    employee_ids = {row[0] for row in sheet.iter_rows(min_col=2, max_col=2, values_only=True)}
    assert "G1001" in employee_ids
    assert "G1002" not in employee_ids
    assert db_session.query(TimesheetSnapshotRow).filter_by(employee_id="G1002").count() == 0


def test_the_statistics_variant_is_a_second_workbook(client, db_session):
    _guard(db_session)
    response = client.get("/api/v1/timesheet/2026/7/export?variant=statistics")
    assert response.status_code == 200
    assert "X-Timesheet-Draft" not in response.headers
    assert quote("الاحصائية شهر") in response.headers["content-disposition"]


def test_an_unknown_variant_is_refused(client, db_session):
    _guard(db_session)
    assert client.get("/api/v1/timesheet/2026/7/export?variant=nonsense").status_code == 422


def test_force_is_rejected_for_attendance_without_sealing(client, db_session):
    _guard(db_session)

    response = client.get("/api/v1/timesheet/2026/7/export?variant=attendance&force=true")

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "TIMESHEET_FORCE_STATISTICS_ONLY"
    assert client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is None


def test_force_is_a_boolean_query_and_still_seals_a_clean_month(client, db_session):
    _guard(db_session)
    export = "/api/v1/timesheet/2026/7/export?variant=statistics"

    assert client.get(f"{export}&force=invalid").status_code == 422
    assert client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is None
    response = client.get(f"{export}&force=true")
    assert response.status_code == 200
    assert "X-Timesheet-Draft" not in response.headers
    assert client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is not None


def test_force_on_a_blocked_sealed_snapshot_does_not_mark_it_as_a_draft(client, db_session, caplog):
    _guard(db_session)
    month = "/api/v1/timesheet/2026/7"
    closed = client.post(f"{month}/close").json()["closed_at"]
    assert closed is not None

    # A historical snapshot can already be sealed with an incomplete row.
    snapshot = db_session.query(TimesheetSnapshotRow).one()
    snapshot.designation_en = snapshot.designation_ar = None
    db_session.commit()
    assert [issue["kind"] for issue in client.get(month).json()["blocking"]] == ["no_designation"]

    with caplog.at_level(logging.INFO, logger="app.api.v1.timesheet"):
        response = client.get(f"{month}/export?variant=statistics&force=true")

    assert response.status_code == 200
    assert "X-Timesheet-Draft" not in response.headers
    assert "Statistics draft downloaded" not in caplog.text
    assert client.get(month).json()["closed_at"] == closed


def test_closing_a_sealed_month_with_a_blocked_snapshot_is_refused_and_keeps_the_seal(
    client, db_session
):
    _guard(db_session)
    month = "/api/v1/timesheet/2026/7"
    closed = client.post(f"{month}/close").json()["closed_at"]
    snapshot = db_session.query(TimesheetSnapshotRow).one()
    snapshot.designation_en = snapshot.designation_ar = None
    db_session.commit()

    response = client.post(f"{month}/close")

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "TIMESHEET_BLOCKED"
    assert client.get(month).json()["closed_at"] == closed


@pytest.mark.parametrize(
    ("kind", "export_sheet"),
    [
        ("no_designation", "main"),
        ("no_nationality", "drivers"),
        ("stat_overflow", "main"),
        pytest.param("no_nationality", "main", id="blocked-other-sheet"),
    ],
)
def test_force_returns_a_statistics_draft_for_a_blocked_month(
    client, db_session, caplog, kind, export_sheet
):
    _guard(db_session)
    month = "/api/v1/timesheet/2026/7"
    blocked_sheet = "main"
    if kind == "no_designation":
        assignment = (
            db_session.query(TimesheetRosterAssignment).filter_by(employee_id="G1001").one()
        )
        assignment.designation_id = None
        db_session.commit()
    elif kind == "no_nationality":
        _driver(db_session)
        db_session.get(Employee, "G2000").nationality = "غير معروف"
        db_session.commit()
        blocked_sheet = "drivers"
    else:
        db_session.add(
            Leave(
                employee_id="G1001",
                leave_type="Annual Leave",
                start_date=date(2026, 7, 1),
                end_date=date(2026, 7, 3),
                days=3,
                status="Approved",
            )
        )
        db_session.commit()
        assert client.patch(month, json={"post_count": 1}).status_code == 200

    blocked_grid = client.get(f"{month}?sheet={blocked_sheet}").json()
    assert [issue["kind"] for issue in blocked_grid["blocking"]] == [kind]
    export = f"{month}/export?variant=statistics&sheet={export_sheet}"
    refused = client.get(export)
    assert refused.status_code == 422
    assert refused.json()["error"]["code"] == "TIMESHEET_BLOCKED"

    logger = "app.api.v1.timesheet"
    with caplog.at_level(logging.INFO, logger=logger):
        response = client.get(f"{export}&force=true")

    assert response.status_code == 200
    assert response.headers.get("X-Timesheet-Draft") == "true"
    assert response.headers["content-type"] == f"{XLSX_PREFIX}.sheet"
    workbook = load_workbook(io.BytesIO(response.content))
    sheet = workbook.active
    employee_id = "G2000" if export_sheet == "drivers" else "G1001"
    assert any(
        row[0] == employee_id for row in sheet.iter_rows(min_col=2, max_col=2, values_only=True)
    )
    workbook.close()
    assert client.get(f"{month}?sheet={export_sheet}").json()["closed_at"] is None

    (message,) = [
        record.getMessage()
        for record in caplog.records
        if record.name == logger and record.levelno == logging.INFO
    ]
    assert f"user_id={client.user_id}" in message.split()
    assert "2026-07" in message
    assert "blocking_count=1" in message.split()
    assert all(row["name_en"] not in message for row in blocked_grid["rows"])


def test_export_blocks_when_an_employee_has_no_designation(client, db_session):
    db_session.add(
        Employee(id="G9999", name_en="Nobody", nationality="الإمارات", doj=date(2020, 1, 1))
    )
    db_session.commit()
    response = client.get("/api/v1/timesheet/2026/7/export")
    assert response.status_code == 422
    assert "no_designation" in response.text
    assert db_session.query(TimesheetPeriod).count() == 0  # a refused download freezes nothing


def test_export_preflights_both_sheets_before_sealing(client, db_session):
    """A clean requested sheet must not seal a different blocked sheet."""

    _guard(db_session)
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    db_session.add(
        Employee(
            id="G2000",
            name_en="UNKNOWN NATIONALITY DRIVER",
            nationality="غير معروف",  # India is a real catalog country now
            doj=date(2020, 1, 1),
        )
    )
    _add_assignment(db_session, "G2000", designation.id)
    db_session.commit()

    response = client.get("/api/v1/timesheet/2026/7/export")
    assert response.status_code == 422
    assert response.json()["error"]["message"] == (
        "Fix the blocking issues on the following sheet(s) before downloading: drivers."
    )
    blocking = response.json()["error"]["details"]["blocking"]
    assert {issue["sheet"] for issue in blocking} == {"drivers"}
    assert all(issue["kind"] == "no_nationality" for issue in blocking)
    assert db_session.query(TimesheetPeriod).count() == 0
    assert db_session.query(TimesheetSnapshotRow).count() == 0

    close = client.post("/api/v1/timesheet/2026/7/close")
    assert close.status_code == 422
    assert {issue["sheet"] for issue in close.json()["error"]["details"]["blocking"]} == {"drivers"}
    assert db_session.query(TimesheetPeriod).count() == 0
    assert db_session.query(TimesheetSnapshotRow).count() == 0


# --- the seal against a month edited while its workbook renders --------------
#
# ``render`` is wrapped so a second session on the same database file commits
# between the preflight read and the seal: the window the workbook renders in.

_RENDER = timesheet_xlsx.render


@pytest.fixture()
def other(db_session) -> Session:
    """A second connection to the client's database file."""
    with Session(bind=db_session.get_bind(), autoflush=False, expire_on_commit=False) as db:
        yield db


def _cells(payload: bytes) -> list[tuple[object, ...]]:
    workbook = load_workbook(io.BytesIO(payload))
    try:
        return list(workbook.active.iter_rows(values_only=True))
    finally:
        workbook.close()


def _sealed_cells(db: Session, variant: str) -> list[tuple[object, ...]]:
    """The main workbook the persisted snapshot renders to, read on a fresh session."""
    with Session(bind=db.get_bind()) as fresh:
        grid = svc.build_month(fresh, 2026, 7, sheet="main")
        assert grid.closed_at is not None
        return _cells(_RENDER(grid, variant=variant))


def _unsealed(db: Session) -> bool:
    return (
        db.query(TimesheetSnapshotRow).count() == 0
        and db.query(TimesheetPeriod).filter(TimesheetPeriod.closed_at.isnot(None)).count() == 0
    )


def _render_then(monkeypatch, after) -> list[bytes]:
    """Call ``after(n)`` once the n-th workbook has rendered; return every render."""
    rendered: list[bytes] = []

    def render(grid, *, variant, **paper):
        payload = _RENDER(grid, variant=variant, **paper)
        rendered.append(payload)
        after(len(rendered))
        return payload

    monkeypatch.setattr(timesheet_xlsx, "render", render)
    return rendered


def _annual_leave(employee_id: str, first: int, last: int) -> Leave:
    return Leave(
        employee_id=employee_id,
        leave_type="Annual Leave",
        start_date=date(2026, 7, first),
        end_date=date(2026, 7, last),
        days=last - first + 1,
        status="Approved",
    )


def _statistics_month(db: Session) -> None:
    """Three guards and a driver, one post, and leave below the line to pack."""
    designations = {d.name_en: d.id for d in db.query(TimesheetDesignation).all()}
    for employee_id, designation in (
        ("G1001", "Security Guard"),
        ("G1002", "Security Guard"),
        ("G1003", "Security Guard"),
        ("G2000", "Driver"),
    ):
        db.add(
            Employee(
                id=employee_id,
                name_en=f"NAME {employee_id}",
                nationality="الإمارات",
                doj=date(2020, 1, 1),
            )
        )
        _add_assignment(db, employee_id, designations[designation])
    db.add(_annual_leave("G1003", 1, 3))
    db.commit()
    svc.set_post_count(db, 2026, 7, 1)


def _add_driver_leave(db: Session) -> None:
    db.add(_annual_leave("G2000", 10, 12))  # carried below Main's line
    db.commit()


_EDITS_WHILE_RENDERING = {
    "cell": ("attendance", lambda db: svc.set_cell(db, 2026, 7, "G1001", 5, "X")),
    "post_count": ("statistics", lambda db: svc.set_post_count(db, 2026, 7, 2)),
    "carried_leave": ("statistics", _add_driver_leave),
}


@pytest.mark.parametrize("edit", list(_EDITS_WHILE_RENDERING))
def test_an_edit_while_the_workbook_renders_is_in_both_the_download_and_the_seal(
    client, db_session, other, monkeypatch, edit
):
    _statistics_month(db_session)
    variant, apply = _EDITS_WHILE_RENDERING[edit]
    rendered = _render_then(monkeypatch, lambda n: apply(other) if n == 1 else None)

    response = client.get(f"/api/v1/timesheet/2026/7/export?variant={variant}")

    assert response.status_code == 200
    assert _cells(response.content) == _sealed_cells(db_session, variant)
    assert _cells(response.content) != _cells(rendered[0])  # the edit reached the workbook


def test_a_block_on_the_other_sheet_while_rendering_seals_nothing(
    client, db_session, other, monkeypatch
):
    _guard(db_session)
    _driver(db_session)

    def block_the_driver(n: int) -> None:
        other.get(Employee, "G2000").nationality = "غير معروف"
        other.commit()

    _render_then(monkeypatch, block_the_driver)

    response = client.get("/api/v1/timesheet/2026/7/export")

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "TIMESHEET_BLOCKED"
    assert {i["sheet"] for i in response.json()["error"]["details"]["blocking"]} == {"drivers"}
    assert _unsealed(db_session)


def test_a_download_that_loses_the_seal_returns_the_winning_workbook(
    client, db_session, other, monkeypatch
):
    _guard(db_session)
    winner = User(email="winner@x.ae", password_hash="x", role="manager", status="active")
    other.add(winner)
    other.commit()

    def edit_and_seal(n: int) -> None:
        if n == 1:
            svc.set_cell(other, 2026, 7, "G1001", 5, "X")
            svc.close_month(other, 2026, 7, user_id=winner.id)

    rendered = _render_then(monkeypatch, edit_and_seal)

    response = client.get("/api/v1/timesheet/2026/7/export")

    assert response.status_code == 200
    assert "X-Timesheet-Draft" not in response.headers
    with Session(bind=db_session.get_bind()) as fresh:
        assert fresh.query(TimesheetPeriod).one().closed_by == winner.id  # the first seal owns it
    assert _cells(response.content) == _sealed_cells(db_session, "attendance")
    assert _cells(response.content) != _cells(rendered[0])


@pytest.mark.parametrize("failing_render", [1, 2])
def test_a_failed_render_seals_nothing(client, db_session, other, monkeypatch, failing_render):
    _guard(db_session)
    calls: list[int] = []

    def render(grid, *, variant, **paper):
        calls.append(1)
        if len(calls) == failing_render:
            raise RuntimeError("render failed")
        payload = _RENDER(grid, variant=variant, **paper)
        svc.set_cell(other, 2026, 7, "G1001", 5, "X")  # the seal must render again
        return payload

    monkeypatch.setattr(timesheet_xlsx, "render", render)

    with pytest.raises(RuntimeError, match="render failed"):
        client.get("/api/v1/timesheet/2026/7/export")

    assert _unsealed(db_session)


def test_a_month_that_never_settles_is_refused_rather_than_sealed(
    client, db_session, other, monkeypatch
):
    _guard(db_session)
    rendered = _render_then(
        monkeypatch, lambda n: svc.set_cell(other, 2026, 7, "G1001", 5, "X" if n % 2 else None)
    )

    response = client.get("/api/v1/timesheet/2026/7/export")

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "TIMESHEET_CHANGED"
    assert len(rendered) == 3
    assert _unsealed(db_session)


def test_single_employee_export(client, db_session):
    _guard(db_session)
    response = client.get("/api/v1/timesheet/employee/G1001/2026/7/export")
    assert response.status_code == 200
    assert "filename*=UTF-8''" in response.headers["content-disposition"]


def test_individual_attendance_keeps_the_roster_position_and_edited_codes(
    viewer_client, db_session
):
    ranks = {row.name_en: row.id for row in db_session.query(TimesheetDesignation)}
    for employee_id, designation, employee_status in (
        ("g01001", "Security Guard", "Active"),  # same numeric key as G1001, entered first
        ("G2", "Security Guard", "Active"),
        ("G9000", "Prisons Director", "Active"),
        ("G1", "Security Guard", "Loaned"),
    ):
        db_session.add(
            Employee(
                id=employee_id, name_en=employee_id, nationality="India", status=employee_status
            )
        )
        _add_assignment(db_session, employee_id, ranks[designation])
    _guard(db_session)
    _driver(db_session)
    target = db_session.get(Employee, "G1001")
    target.doj, target.end_date = date(2026, 7, 4), date(2026, 7, 27)
    db_session.add(_annual_leave("G1001", 6, 8))
    db_session.add(Absence(employee_id="G1001", date=date(2026, 7, 9)))
    db_session.commit()
    svc.set_cell(db_session, 2026, 7, "G1001", 8, "X")

    response = viewer_client.get("/api/v1/timesheet/employee/G1001/2026/7/export")

    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    try:
        sheet = workbook.active
        assert (sheet["A6"].value, sheet["B6"].value) == (4, "G1001")
        assert [sheet[f"{column}6"].value for column in ("F", "I", "K", "M", "N", "AG")] == [
            "NG",
            "P",
            "AL",
            "X",
            "AB",
            "-",
        ]
    finally:
        workbook.close()


def test_a_sealed_employee_export_uses_frozen_values_even_after_going_on_loan(client, db_session):
    _guard(db_session)
    svc.close_month(db_session, 2026, 7)
    target = db_session.get(Employee, "G1001")
    target.name_en, target.status = "RENAMED GUARD", "Loaned"
    db_session.add(_annual_leave("G1001", 1, 1))
    db_session.commit()

    response = client.get("/api/v1/timesheet/employee/G1001/2026/7/export")

    assert response.status_code == 200
    assert (
        quote(f"كشف حضور TEST GUARD {ARABIC_MONTHS[6]}") in response.headers["content-disposition"]
    )
    workbook = load_workbook(io.BytesIO(response.content))
    try:
        assert (workbook.active["C6"].value, workbook.active["F6"].value) == ("TEST GUARD", "P")
    finally:
        workbook.close()


def test_a_backdated_move_still_routes_a_sealed_extract_to_the_effective_sheet(client, db_session):
    _guard(db_session)
    svc.close_month(db_session, 2026, 7)
    driver = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    move = TimesheetRosterAssignmentWrite(employee_id="G1001", designation_id=driver.id)
    svc.set_roster_assignments(db_session, 2026, 6, [move], actor_id=None)

    response = client.get("/api/v1/timesheet/employee/G1001/2026/7/export")

    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_ON_SHEET"


def test_the_employee_export_freezes_nothing(client, db_session):
    _guard(db_session)
    client.get("/api/v1/timesheet/employee/G1001/2026/7/export")
    assert client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is None


def test_the_employee_export_finds_a_driver_on_his_own_sheet(client, db_session):
    _driver(db_session)
    response = client.get("/api/v1/timesheet/employee/G2000/2026/7/export")
    assert response.status_code == 200
    assert load_workbook(io.BytesIO(response.content)).worksheets[0]["B6"].value == "G2000"


def test_employee_export_uses_the_requested_month_assignment(client, db_session):
    _guard(db_session)
    july = client.get("/api/v1/timesheet/employee/G1001/2026/7/export")
    assert load_workbook(io.BytesIO(july.content)).worksheets[0]["B6"].value == "G1001"

    driver = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    _add_assignment(db_session, "G1001", driver.id, date(2026, 8, 1))
    db_session.commit()
    august = client.get("/api/v1/timesheet/employee/G1001/2026/8/export")
    assert load_workbook(io.BytesIO(august.content)).worksheets[0]["B6"].value == "G1001"


def test_two_month_export_resolves_each_month_sheet_after_assignment_change(client, db_session):
    _guard(db_session)
    driver = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    _add_assignment(db_session, "G1001", driver.id, date(2026, 8, 1))
    db_session.commit()

    response = client.get("/api/v1/timesheet/employee/G1001/2026/8/export?months=2")
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    assert workbook.sheetnames == ["JUL", "AUG"]
    assert (workbook["JUL"]["B6"].value, workbook["JUL"]["E6"].value) == ("G1001", "Security Guard")
    assert (workbook["AUG"]["B6"].value, workbook["AUG"]["E6"].value) == ("G1001", "Driver")


def test_two_months_are_one_workbook_earlier_sheet_first(client, db_session):
    _guard(db_session)
    response = client.get("/api/v1/timesheet/employee/G1001/2026/7/export?months=2")
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    assert workbook.sheetnames == ["JUN", "JUL"]
    assert workbook["JUN"]["B6"].value == "G1001"
    assert workbook["JUL"]["B6"].value == "G1001"
    # The name carries the LATER month, which is the month of departure.
    disposition = response.headers["content-disposition"]
    assert quote(f"كشف حضور TEST GUARD {ARABIC_MONTHS[6]}") in disposition
    assert quote(ARABIC_MONTHS[5]) not in disposition


def test_two_months_step_back_over_the_december_boundary(client, db_session):
    _guard(db_session)
    response = client.get("/api/v1/timesheet/employee/G1001/2027/1/export?months=2")
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    assert workbook.sheetnames == ["DEC", "JAN"]
    assert workbook["DEC"]["D4"].value == "For the Month of :DEC-2026"
    assert workbook["JAN"]["D4"].value == "For the Month of :JAN-2027"


def test_the_handover_span_of_someone_who_left_last_month(client, db_session):
    """The case ``months=2`` exists for, asked from the month Task 10 is on.

    He finished in June, so July has no row for him. ``render_single_span``
    tolerates that by design, and the file takes the earlier month's name — an
    eager ``filename_for_single`` on the later grid 404s the whole download.
    """

    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db_session.add(
        Employee(
            id="G4000",
            name_en="LEFT GUARD",
            nationality="الإمارات",
            doj=date(2020, 1, 1),
            end_date=date(2026, 6, 20),
        )
    )
    _add_assignment(db_session, "G4000", designation.id)
    db_session.commit()

    response = client.get("/api/v1/timesheet/employee/G4000/2026/7/export?months=2")
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content))
    assert workbook.sheetnames == ["JUN", "JUL"]
    assert workbook["JUN"]["B6"].value == "G4000"
    assert workbook["JUL"]["B6"].value is None
    assert (
        quote(f"كشف حضور LEFT GUARD {ARABIC_MONTHS[5]}")
        in (response.headers["content-disposition"])
    )


def test_a_span_that_misses_both_months_still_404s(client, db_session):
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    db_session.add(
        Employee(
            id="G5000",
            name_en="LATER GUARD",
            nationality="الإمارات",
            doj=date(2026, 10, 1),
        )
    )
    _add_assignment(db_session, "G5000", designation.id)
    db_session.commit()

    response = client.get("/api/v1/timesheet/employee/G5000/2026/7/export?months=2")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_ON_SHEET"


@pytest.mark.parametrize("months", [0, 3, 12])
def test_months_outside_one_and_two_is_refused(client, db_session, months):
    _guard(db_session)
    response = client.get(f"/api/v1/timesheet/employee/G1001/2026/7/export?months={months}")
    assert response.status_code == 422


def test_the_employee_export_404s_for_someone_off_the_sheet(client, db_session):
    _guard(db_session)
    unknown = client.get("/api/v1/timesheet/employee/G9999/2026/7/export")
    assert unknown.status_code == 404
    # The service's code, not Starlette's HTTP_404, which a missing route returns.
    assert unknown.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"

    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    db_session.add(
        Employee(
            id="G3000",
            name_en="LATER GUARD",
            nationality="الإمارات",
            doj=date(2026, 9, 1),  # employed, but not in July
        )
    )
    _add_assignment(db_session, "G3000", designation.id)
    db_session.commit()
    off_roster = client.get("/api/v1/timesheet/employee/G3000/2026/7/export")
    assert off_roster.status_code == 404
    assert off_roster.json()["error"]["code"] == "EMPLOYEE_NOT_ON_SHEET"


@pytest.fixture()
def wal_sessions(tmp_path):
    """A reader and a writer on one WAL database file, the production journal mode."""
    engine = create_engine(f"sqlite:///{tmp_path / 'wal.db'}")
    attach_sqlite_pragmas(engine)
    Base.metadata.create_all(engine)
    with (
        Session(engine, autoflush=False, expire_on_commit=False) as reader,
        Session(engine, autoflush=False, expire_on_commit=False) as writer,
    ):
        svc.seed_designations(reader)
        _guard(reader)
        yield reader, writer
    engine.dispose()


@pytest.mark.parametrize("months", [1, 2])
def test_a_reopen_while_the_employee_export_reads_the_seal_returns_the_sealed_sheet(
    wal_sessions, monkeypatch, months
):
    reader, writer = wal_sessions
    viewer = User(email="viewer@x.ae", password_hash="x", role="operator", status="active")
    svc.close_month(writer, 2026, 7)
    writer.add(_annual_leave("G1001", 1, 1))
    writer.commit()

    def export() -> list[list[tuple[object, ...]]]:
        response = timesheet_api.export_employee("G1001", 2026, 7, reader, viewer, months=months)
        workbook = load_workbook(io.BytesIO(response.body))
        try:
            return [list(sheet.iter_rows(values_only=True)) for sheet in workbook.worksheets]
        finally:
            workbook.close()

    sealed = export()
    read_period = svc._period
    reopened: list[bool] = []

    def period_then_reopen(db, year, month):
        period = read_period(db, year, month)
        if db is reader and period is not None and period.closed_at is not None and not reopened:
            svc.reopen_month(writer, year, month)
            reopened.append(True)
        return period

    monkeypatch.setattr(svc, "_period", period_then_reopen)

    assert export() == sealed
    assert reopened
    assert export() != sealed  # a new snapshot sees the live leave after the reopen


def _move_to_drivers_after_the_lookup(monkeypatch, writer: Session) -> list[str]:
    """Commit G1001's Main→Drivers move on ``writer`` right after a route picks his sheet."""

    employee_and_designation = svc._employee_and_designation_on
    looked_up: list[str] = []

    def lookup_then_move(db, month_start, employee_id):
        employee, designation = employee_and_designation(db, month_start, employee_id)
        if not looked_up:
            driver = writer.query(TimesheetDesignation).filter_by(name_en="Driver").one()
            move = TimesheetRosterAssignmentWrite(employee_id=employee_id, designation_id=driver.id)
            svc.set_roster_assignments(writer, 2026, 7, [move], actor_id=None)
            looked_up.append(designation.sheet)
        return employee, designation

    monkeypatch.setattr(svc, "_employee_and_designation_on", lookup_then_move)
    return looked_up


def _on_sheet(db: Session, sheet: str) -> list[str]:
    return [row.employee_id for row in svc.build_month(db, 2026, 7, sheet=sheet).rows]


def test_a_roster_move_while_a_start_ack_checks_the_roster_still_saves_it(
    wal_sessions, monkeypatch
):
    reader, writer = wal_sessions
    moved = _move_to_drivers_after_the_lookup(monkeypatch, writer)

    def ack(employee_id: str) -> int:
        payload = TimesheetStartAckRequest(employee_id=employee_id)
        return timesheet_api.acknowledge_start(2026, 7, payload, reader, User()).status_code

    assert ack("G1001") == 204
    assert moved == ["main"]
    assert (_on_sheet(writer, "main"), _on_sheet(writer, "drivers")) == ([], ["G1001"])
    assert [a.employee_id for a in writer.query(TimesheetStartAck)] == ["G1001"]

    # Someone truly off the month, or unknown, is still refused, with nothing held.
    writer.add(Employee(id="G3000", name_en="LATER", nationality="الإمارات", doj=date(2026, 9, 1)))
    writer.commit()
    for employee_id, code in (("G3000", "EMPLOYEE_NOT_ON_SHEET"), ("G9999", "EMPLOYEE_NOT_FOUND")):
        with pytest.raises(NotFoundError) as refused:
            ack(employee_id)
        assert refused.value.code == code
        assert not reader.in_transaction()
    assert writer.query(TimesheetStartAck).count() == 1


@pytest.mark.parametrize("months", [1, 2])
def test_a_roster_move_while_the_employee_export_reads_keeps_his_sheet(
    wal_sessions, monkeypatch, months
):
    reader, writer = wal_sessions
    viewer = User(email="viewer@x.ae", password_hash="x", role="operator", status="active")

    def export() -> list[list[tuple[object, ...]]]:
        response = timesheet_api.export_employee("G1001", 2026, 7, reader, viewer, months=months)
        workbook = load_workbook(io.BytesIO(response.body))
        try:
            return [list(sheet.iter_rows(values_only=True)) for sheet in workbook.worksheets]
        finally:
            workbook.close()

    before = export()
    moved = _move_to_drivers_after_the_lookup(monkeypatch, writer)

    assert export() == before
    assert moved == ["main"]
    assert _on_sheet(writer, "drivers") == ["G1001"]  # the move landed


# --------------------------------------------------------------------------- #
# the designation catalog
# --------------------------------------------------------------------------- #


def test_designations_list_and_reorder(client):
    body = client.get("/api/v1/timesheet/designations").json()
    assert len(body) == 16
    assert [d["rank_order"] for d in body] == list(range(1, 17))
    assert body[0]["name_en"] == "Prisons Director"
    assert body[-1]["sheet"] == "drivers"
    ids = [d["id"] for d in body]
    assert (
        client.put(
            "/api/v1/timesheet/designations/order", json={"ids": [ids[1], ids[0], *ids[2:]]}
        ).status_code
        == 200
    )
    assert client.get("/api/v1/timesheet/designations").json()[0]["name_en"] == "Ass. Director"
    assert (
        client.put("/api/v1/timesheet/designations/order", json={"ids": ids[:5]}).status_code == 422
    )


def test_designation_create_normalizes_names_and_rename_preserves_catalog_fields(
    client, db_session
):
    created = client.post(
        "/api/v1/timesheet/designations",
        json={"name_en": " Relief Supervisor ", "name_ar": " مشرف بديل ", "sheet": "main"},
    )
    assert created.status_code == 200
    body = created.json()
    assert (body["name_en"], body["name_ar"], body["system_key"]) == (
        "Relief Supervisor",
        "مشرف بديل",
        None,
    )
    assert body["rank_order"] == 17

    renamed = client.patch(
        f"/api/v1/timesheet/designations/{body['id']}",
        json={"name_en": " Relief Duty Supervisor ", "name_ar": " مشرف مناوب بديل "},
    )
    assert renamed.status_code == 200
    assert renamed.json()["name_en"] == "Relief Duty Supervisor"
    assert renamed.json()["name_ar"] == "مشرف مناوب بديل"
    assert renamed.json()["rank_order"] == 17
    assert renamed.json()["sheet"] == "main"
    assert renamed.json()["system_key"] is None

    duplicate = client.post(
        "/api/v1/timesheet/designations",
        json={"name_en": " security guard ", "name_ar": "حارس آخر", "sheet": "main"},
    )
    assert duplicate.status_code == 422
    assert duplicate.json()["error"]["code"] == "DESIGNATION_NAME_DUPLICATE"


def test_roster_put_upserts_effective_assignment_and_allows_explicit_null(client, db_session):
    _guard(db_session)
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    response = client.put(
        "/api/v1/timesheet/2026/8/roster",
        json={"assignments": [{"employee_id": "G1001", "designation_id": designation.id}]},
    )
    assert response.status_code == 204
    row = (
        db_session.query(TimesheetRosterAssignment)
        .filter_by(employee_id="G1001", effective_from=date(2026, 8, 1))
        .one()
    )
    assert (row.designation_id, row.assigned_by) == (designation.id, client.user_id)

    cleared = client.put(
        "/api/v1/timesheet/2026/8/roster",
        json={"assignments": [{"employee_id": "G1001", "designation_id": None}]},
    )
    assert cleared.status_code == 204
    db_session.refresh(row)
    assert row.designation_id is None


def test_roster_duplicate_employee_is_atomic(client, db_session):
    _guard(db_session)
    before = [
        (row.employee_id, row.effective_from, row.designation_id)
        for row in db_session.query(TimesheetRosterAssignment).all()
    ]
    response = client.put(
        "/api/v1/timesheet/2026/8/roster",
        json={
            "assignments": [
                {"employee_id": "G1001", "designation_id": 1},
                {"employee_id": "G1001", "designation_id": None},
            ]
        },
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "ROSTER_DUPLICATE_EMPLOYEE"
    db_session.rollback()
    assert [
        (row.employee_id, row.effective_from, row.designation_id)
        for row in db_session.query(TimesheetRosterAssignment).all()
    ] == before


def test_roster_unknown_employee_is_atomic(client, db_session):
    _guard(db_session)
    before = db_session.query(TimesheetRosterAssignment).count()
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    response = client.put(
        "/api/v1/timesheet/2026/8/roster",
        json={
            "assignments": [
                {"employee_id": "G1001", "designation_id": designation.id},
                {"employee_id": "G9999", "designation_id": designation.id},
            ]
        },
    )
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"
    db_session.rollback()
    assert db_session.query(TimesheetRosterAssignment).count() == before


def test_roster_inactive_designation_is_atomic(client, db_session):
    _guard(db_session)
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    designation.active = False
    db_session.commit()
    before = db_session.query(TimesheetRosterAssignment).count()
    response = client.put(
        "/api/v1/timesheet/2026/8/roster",
        json={"assignments": [{"employee_id": "G1001", "designation_id": designation.id}]},
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "DESIGNATION_INACTIVE"
    db_session.rollback()
    assert db_session.query(TimesheetRosterAssignment).count() == before


def test_roster_closed_month_is_atomic(client, db_session):
    _guard(db_session)
    client.get("/api/v1/timesheet/2026/8/export")
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    before = db_session.query(TimesheetRosterAssignment).count()
    response = client.put(
        "/api/v1/timesheet/2026/8/roster",
        json={"assignments": [{"employee_id": "G1001", "designation_id": designation.id}]},
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "TIMESHEET_CLOSED"
    db_session.rollback()
    assert db_session.query(TimesheetRosterAssignment).count() == before


# --------------------------------------------------------------------------- #
# the capability gates
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        (
            "POST",
            "/api/v1/timesheet/designations",
            {"name_en": "New", "name_ar": "جديد", "sheet": "main"},
        ),
        ("PATCH", "/api/v1/timesheet/designations/1", {"name_en": "Renamed", "name_ar": "معدل"}),
        (
            "PUT",
            "/api/v1/timesheet/2026/7/roster",
            {"assignments": [{"employee_id": "G1001", "designation_id": 1}]},
        ),
        ("PUT", "/api/v1/timesheet/designations/order", {"ids": [1]}),
        ("PUT", "/api/v1/timesheet/2026/7/cell", {"employee_id": "G1001", "day": 9, "code": "AB"}),
        ("PATCH", "/api/v1/timesheet/2026/7", {"post_count": 100}),
        ("POST", "/api/v1/timesheet/2026/7/close", None),
        ("POST", "/api/v1/timesheet/2026/7/reopen", None),
        ("POST", "/api/v1/timesheet/2026/7/start-ack", {"employee_id": "G1001"}),
        ("GET", "/api/v1/timesheet/2026/7/export", None),
    ],
)
def test_view_only_is_refused_every_edit_route(viewer_client, db_session, method, path, body):
    """The month export included: downloading it freezes the month."""

    _guard(db_session)
    response = viewer_client.request(method, path, json=body)
    assert response.status_code == 403
    assert response.json()["error"]["details"]["capability"] == "timesheet.edit"
    assert db_session.query(TimesheetPeriod).count() == 0


def test_view_only_reads_the_grid_and_takes_one_employee_home(viewer_client, db_session):
    _guard(db_session)
    assert viewer_client.get("/api/v1/timesheet/2026/7").status_code == 200
    assert viewer_client.get("/api/v1/timesheet/designations").status_code == 200
    assert viewer_client.get("/api/v1/timesheet/employee/G1001/2026/7/export").status_code == 200
    assert viewer_client.get("/api/v1/timesheet/2026/7").json()["closed_at"] is None


@pytest.mark.parametrize(
    "path",
    [
        "/api/v1/timesheet/2026/7",
        "/api/v1/timesheet/designations",
        "/api/v1/timesheet/employee/G1001/2026/7/export",
    ],
)
def test_denying_view_closes_all_three_read_routes(viewer_client, db_session, path):
    """A refusal, not an admission: a 200 for an operator also passes with the
    ``require_capability("timesheet.view")`` dependency deleted.

    ``require_capability`` keeps the capability in a closure cell with nothing to
    introspect, so the gate is proven by taking the capability away —
    ``perm_service`` resolves role defaults plus grants minus denies.
    """

    _guard(db_session)
    db_session.add(
        UserPermission(user_id=viewer_client.user_id, capability="timesheet.view", effect="deny")
    )
    db_session.commit()
    response = viewer_client.get(path)
    assert response.status_code == 403
    assert response.json()["error"]["details"]["capability"] == "timesheet.view"


# --------------------------------------------------------------------------- #
# the absence supersede hook
# --------------------------------------------------------------------------- #


@pytest.fixture()
def generation_env(db_session, tmp_path, monkeypatch):
    """The two-line isolation every generation test uses.

    Unstubbed, ``generate_document`` drives Word COM through
    ``_pdf_executor.convert_docx_to_pdf`` (a 120 s process-pool wait); see
    ``backend/tests/test_document_generation_included_papers.py:33-63``.
    """

    from app.config import Settings
    from app.db.models import BookCategory
    from app.services import document_service

    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda p: None)
    db_session.add(BookCategory(id="HR", prefix="HR"))  # FK on Book.category_id
    db_session.commit()
    return document_service


def _sick_certificate(document_service, db, day=9):
    return document_service.generate_document(
        db,  # the only positional parameter
        employee_id="G1001",
        template_id="Leave Application Form",
        fields={
            "leave_type": "Sick Leave",
            "start_date": f"2026-07-{day:02d}",
            "end_date": f"2026-07-{day:02d}",
            "total_days": 1,
        },
        commit=True,
    )


def test_a_sick_leave_clears_the_absence_once_approved(client, db_session, generation_env):
    """Drives the real creation path — a hand-inserted Leave would not exercise the hook."""

    _guard(db_session)
    client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
    )
    assert db_session.query(Absence).count() == 1
    result = _sick_certificate(generation_env, db_session)
    assert result.leave_id is not None
    assert result.superseded_absences == []
    assert db_session.query(Absence).count() == 1
    _approve(db_session, result.book_id)
    assert db_session.query(Absence).count() == 0
    assert client.get("/api/v1/timesheet/2026/7").json()["rows"][0]["codes"][8] == "SL "


def test_a_reissued_certificate_supersedes_once_approved(client, db_session, generation_env):
    """A re-issue takes the rejected record's leave over; its approval clears the absence."""

    _guard(db_session)
    first = _sick_certificate(generation_env, db_session)
    admin = User(email="rejecter@test.ae", password_hash="x", role="admin", status="active")
    db_session.add(admin)
    db_session.commit()
    from app.services import book_service

    book_service.override_state(
        db_session, first.book_id, target_state="rejected", actor=admin, reason="Redo"
    )
    client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
    )
    assert db_session.query(Absence).count() == 1

    again = _sick_certificate(generation_env, db_session)
    assert again.leave_id == first.leave_id  # proves the take-over path ran
    assert db_session.query(Absence).count() == 1
    _approve(db_session, again.book_id)
    assert db_session.query(Absence).count() == 0


def _approve(db: Session, book_id: int | None) -> None:
    from app.services import book_service

    admin = User(email="approver@test.ae", password_hash="x", role="admin", status="active")
    db.add(admin)
    db.commit()
    assert book_id is not None
    book_service.override_state(db, book_id, target_state="approved", actor=admin)


def test_a_leave_permit_clears_the_absence_once_approved(client, db_session, generation_env):
    _guard(db_session)
    client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
    )
    result = generation_env.generate_document(
        db_session,
        employee_id="G1001",
        template_id="Leave Permit Form",
        fields={"date": "2026-07-09"},
        commit=True,
    )
    assert result.superseded_absences == []
    assert db_session.query(Absence).count() == 1
    _approve(db_session, result.book_id)
    assert db_session.query(Absence).count() == 0


def test_an_administrative_leave_clears_the_absence_once_approved(
    client, db_session, generation_env
):
    _guard(db_session)
    for day in (9, 10):
        client.put(
            "/api/v1/timesheet/2026/7/cell",
            json={"employee_id": "G1001", "day": day, "code": "AB"},
        )
    result = generation_env.generate_document(
        db_session,
        employee_id="G1001",
        template_id="Administrative Leave Form",
        fields={
            "start_date": "2026-07-09",
            "end_date": "2026-07-10",
            "duration": 2,
        },
        commit=True,
    )
    assert db_session.query(Absence).count() == 2
    _approve(db_session, result.book_id)
    assert db_session.query(Absence).count() == 0


def test_a_leave_that_is_no_day_code_leaves_the_absence_alone(client, db_session, generation_env):
    """The gate is supersedes_absence, so a Passport Release supersedes nothing."""

    _guard(db_session)
    client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
    )
    generation_env.generate_document(
        db_session,
        employee_id="G1001",
        template_id="Passport Release Form",
        fields={"request_date": "2026-07-09", "return_date": "2026-07-09"},
        commit=True,
    )
    assert db_session.query(Absence).count() == 1


def test_a_failure_after_step_12_leaves_the_absences_intact(
    client, db_session, generation_env, monkeypatch
):
    """The supersede is part of the document's unit of work, not its own commit.

    An Annual Leave renders a ``Leave Undertaking`` companion in step 14, i.e.
    after the hook. Failing there must take the leave row *and* the absence
    cleanup back with it; with the hook committing on its own, the absence is
    already gone and the operator is left with neither paper nor mark.
    """

    real_corner = generation_env.aztec_corner_for

    def boom(template_id: str, *paper: str) -> str:
        if template_id == "Leave Undertaking":
            raise RuntimeError("post-step-12 failure")
        return real_corner(template_id, *paper)

    monkeypatch.setattr(generation_env, "aztec_corner_for", boom)

    _guard(db_session)
    client.put(
        "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": 9, "code": "AB"}
    )
    assert db_session.query(Absence).count() == 1

    with pytest.raises(RuntimeError, match="post-step-12"):
        generation_env.generate_document(
            db_session,
            employee_id="G1001",
            template_id="Leave Application Form",
            fields={
                "leave_type": "Annual Leave",
                "start_date": "2026-07-09",
                "end_date": "2026-07-09",
                "total_days": 1,
            },
            commit=True,
        )
    db_session.rollback()
    assert db_session.query(Absence).count() == 1
    assert db_session.query(Leave).count() == 0
    assert client.get("/api/v1/timesheet/2026/7").json()["rows"][0]["codes"][8] == "AB"


def test_the_supersede_reports_the_dates_it_removed(client, db_session, generation_env):
    """The generation result carries the overwritten days so the operator who
    issued the Annual Leave sees 'absence from X to Y is overwritten'."""

    _guard(db_session)
    for day in (9, 10):
        client.put(
            "/api/v1/timesheet/2026/7/cell", json={"employee_id": "G1001", "day": day, "code": "AB"}
        )

    result = generation_env.generate_document(
        db_session,
        employee_id="G1001",
        template_id="Leave Application Form",
        fields={
            "leave_type": "Annual Leave",
            "start_date": "2026-07-09",
            "end_date": "2026-07-10",
            "total_days": 2,
        },
        commit=True,
    )

    assert result.superseded_absences == [date(2026, 7, 9), date(2026, 7, 10)]


def test_a_certificate_over_no_absence_reports_nothing(client, db_session, generation_env):
    _guard(db_session)
    result = _sick_certificate(generation_env, db_session)
    assert result.superseded_absences == []
