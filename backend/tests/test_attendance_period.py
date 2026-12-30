"""GET /workforce/attendance/period and its workbook: the day register over several days."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy.orm import Session

from app.core import clock
from app.core.attendance_register_xlsx import RegisterFilters, build_attendance_register_workbook
from app.core.duty import FEMALE_STAFF_UNIT
from app.core.report_xlsx import WorkbookLanguage
from app.db.models import Employee, User
from app.services import attendance_period_service, perm_service, sheet_pdf_service
from tests.factories.attendance import AttendanceDayFixture, build_attendance_day, local, utc_naive
from tests.test_workforce_api_permissions import _client, _scope, _user

PATH = "/api/v1/workforce/attendance/period"
DAY, TODAY = date(2026, 8, 19), date(2026, 8, 20)
UNIT = "السرية الثانية"


@pytest.fixture(autouse=True)
def organization_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(clock, "organization_today", lambda: TODAY)
    monkeypatch.setattr(clock, "utcnow", lambda: utc_naive(local(TODAY, time(12, 0))))


@pytest.fixture
def register(api_db: Session) -> AttendanceDayFixture:
    """G-9001 late, G-9002 on time, G-9003 with no punch."""
    return build_attendance_day(
        api_db,
        operational_date=DAY,
        unit=UNIT,
        posts=[("التفتيش", 1), ("ليوان", 2)],
        punches={"G-9001": [time(5, 47), time(13, 2)], "G-9002": [time(4, 50), time(13, 5)]},
    )


@pytest.fixture
def client(api_db: Session, register: AttendanceDayFixture) -> TestClient:
    return _client(api_db, _user(api_db, role="admin", email="period-admin@test.ae"))


def _grant(db: Session, user: User, allowed: list[str]) -> None:
    for capability in ("workforce.attendance.review", "workforce.people.view"):
        effect = "grant" if capability in allowed else "deny"
        perm_service.set_user_override(db, user.id, capability, effect)
    db.commit()


def _get(client: TestClient, start: date = DAY, end: date = TODAY, **params: Any) -> dict[str, Any]:
    response = client.get(PATH, params={"from_date": str(start), "to_date": str(end), **params})
    assert response.status_code == 200, response.text
    return response.json()


def _sheet(client: TestClient, **params: Any) -> tuple[list[tuple[Any, ...]], dict[Any, Any]]:
    query = {"from_date": str(DAY), "to_date": str(TODAY), "language": "en", **params}
    response = client.get(f"{PATH}/export", params=query)
    assert response.status_code == 200, response.text
    book = load_workbook(BytesIO(response.content))
    return (
        list(book.worksheets[0].iter_rows(min_row=5, values_only=True)),
        dict(book.worksheets[1].iter_rows(min_row=2, values_only=True)),
    )


def test_the_period_repeats_each_day_register_and_stops_yesterday(client: TestClient) -> None:
    start = DAY - timedelta(days=1)
    body = _get(client, start)

    expected = []
    page: dict[str, Any] = {}
    for day in (start, DAY):
        page = client.get(
            "/api/v1/workforce/attendance/day", params={"operational_date": str(day)}
        ).json()
        expected += [{**row, "operational_date": str(day)} for row in page["items"]]

    assert expected
    assert body["items"] == expected
    assert body["punches_fresh_through"] == page["punches_fresh_through"]
    assert body["period"]["to_date"] == str(DAY)
    assert body["period"]["clamped"] is True


def test_status_filter_narrows_rows_but_not_the_other_counts(client: TestClient) -> None:
    whole = _get(client, shift_code="morning")
    body = _get(client, shift_code="morning", state="absent,late")

    assert {row["employee_id"] for row in body["items"]} == {"G-9001", "G-9003"}
    assert (body["matched"], body["people"], body["total"]) == (2, 2, 3)
    assert body["counts"] == whole["counts"]
    assert (body["counts"]["late"], body["counts"]["absent"], body["counts"]["verified"]) == (
        1,
        1,
        1,
    )
    assert body["shifts"]["morning"] == {"seen": 2, "due": 3}
    assert body["companies"] == [UNIT]


def test_company_and_search_narrow_the_scope(client: TestClient) -> None:
    assert _get(client, duty_unit="السرية الأولى")["total"] == 0
    found = _get(client, search="g-9001", shift_code="morning")
    assert [row["employee_id"] for row in found["items"]] == ["G-9001"]


@pytest.mark.parametrize("text", ["G-٩٠٠١", "احمد", "إيمان", "مني", "jose"])
def test_search_matches_everyday_typing(client: TestClient, api_db: Session, text: str) -> None:
    person = api_db.get(Employee, "G-9001")
    assert person is not None
    person.name_ar, person.name_en = "أحمد ايمان منى", "José Ali"
    api_db.commit()

    found = _get(client, search=text, shift_code="morning")
    assert [row["employee_id"] for row in found["items"]] == ["G-9001"]
    assert [row[5] for row in _sheet(client, search=text, shift_code="morning")[0]] == ["G-9001"]


def test_a_register_too_long_for_paper_reports_counts_without_partial_rows(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(attendance_period_service, "MAX_ROWS", 2)
    body = _get(client, shift_code="morning")

    assert body["limited"] is True
    assert (body["items"], body["matched"]) == ([], 3)
    assert len(_sheet(client, shift_code="morning")[0]) == 3


def test_workbook_holds_real_times_and_declares_its_filters(client: TestClient) -> None:
    rows, summary = _sheet(client, shift_code="morning", state="late")

    assert len(rows) == 1
    row = rows[0]
    assert row[0] == datetime(2026, 8, 19)
    assert (row[2], row[5], row[10], row[11]) == (UNIT, "G-9001", 17, "Late")
    assert row[7] == datetime(2026, 8, 19, 5, 47)
    assert (summary["Row status"], summary["Shift"], summary["Rows"]) == ("Late", "Morning", 1)
    assert summary["To"] == datetime(2026, 8, 19)


def test_the_workbook_groups_rows_by_status(api_db: Session) -> None:
    build_attendance_day(
        api_db,
        operational_date=DAY,
        unit=UNIT,
        posts=[("ليوان", 5)],
        punches={
            "G-9001": [time(4, 50)],
            "G-9003": [time(5, 47), time(13, 2)],
            "G-9005": [time(5, 50), time(13, 2)],
        },
    )
    client = _client(api_db, _user(api_db, role="admin", email="period-admin@test.ae"))
    rows, _ = _sheet(client, shift_code="morning", state="absent,late,unpaired")

    assert [(row[11], row[5]) for row in rows] == [
        ("Late", "G-9003"),
        ("Late", "G-9005"),
        ("Absent", "G-9002"),
        ("Absent", "G-9004"),
        ("Single punch", "G-9001"),
    ]


@pytest.mark.parametrize(
    ("change", "shown"),
    [
        ({}, datetime(2026, 8, 19, 5, 47)),
        ({"corrected": True}, None),
        ({"reason_code": "PUNCH_OUT_ONLY_INFERRED"}, None),
    ],
)
def test_the_workbook_shows_a_punch_before_its_evaluation(
    client: TestClient, change: dict[str, Any], shown: datetime | None
) -> None:
    late = _get(client, state="late")["items"][0]
    row = {**late, "operational_date": DAY, "first_in_at": None, "final_out_at": None}
    row["first_punch_at"] = utc_naive(local(DAY, time(5, 47)))
    content = build_attendance_register_workbook(
        [({**row, **change}, "late", 17)],
        from_date=DAY,
        to_date=DAY,
        filters=RegisterFilters(),
        language="en",
        created_at=clock.utcnow(),
        logo=Path("missing.png"),
    )
    assert load_workbook(BytesIO(content)).worksheets[0]["H5"].value == shown


def test_the_workbook_rounds_worked_time_like_the_register(client: TestClient) -> None:
    late = _get(client, state="late")["items"][0]
    row = {**late, "operational_date": DAY, "corrected": False, "first_punch_at": None}
    row["first_in_at"] = utc_naive(local(DAY, time(5, 47, 50)))
    row["final_out_at"] = utc_naive(local(DAY, time(13, 2, 10)))
    content = build_attendance_register_workbook(
        [(row, "late", 17)],
        from_date=DAY,
        to_date=DAY,
        filters=RegisterFilters(),
        language="en",
        created_at=clock.utcnow(),
        logo=Path("missing.png"),
    )
    sheet = load_workbook(BytesIO(content)).worksheets[0]
    assert sheet["J5"].value == timedelta(hours=7, minutes=14)


@pytest.mark.parametrize(("language", "shown"), [("en", "Female Staff"), ("ar", FEMALE_STAFF_UNIT)])
def test_the_workbook_names_the_unit_in_its_own_language(
    client: TestClient, language: WorkbookLanguage, shown: str
) -> None:
    late = _get(client, state="late")["items"][0]
    row = {**late, "operational_date": DAY, "first_in_at": None, "final_out_at": None}
    row |= {"duty_unit": FEMALE_STAFF_UNIT, "first_punch_at": None}
    content = build_attendance_register_workbook(
        [(row, "late", 17)],
        from_date=DAY,
        to_date=DAY,
        filters=RegisterFilters(duty_unit=FEMALE_STAFF_UNIT),
        language=language,
        created_at=clock.utcnow(),
        logo=Path("missing.png"),
    )
    register, summary = load_workbook(BytesIO(content)).worksheets
    assert register["C5"].value == shown
    assert summary["B4"].value == shown


def test_the_workbook_names_temporary_duty_and_the_exact_leave(client: TestClient) -> None:
    row = {**_get(client)["items"][0], "operational_date": DAY, "first_in_at": None}
    row |= {"final_out_at": None, "shift_code": "duty_cover", "leave_kind": "other"}
    row["leave_label"] = "Emergency Leave"
    content = build_attendance_register_workbook(
        [(row, "leave", 0)],
        from_date=DAY,
        to_date=DAY,
        filters=RegisterFilters(shift_code="duty_cover"),
        language="ar",
        created_at=clock.utcnow(),
        logo=Path("missing.png"),
    )
    sheet = load_workbook(BytesIO(content)).worksheets[0]
    assert (sheet["D5"].value, sheet["L5"].value) == ("التكليف المؤقت", "إجازة طارئة")


def test_the_workbook_is_locked_and_says_when_it_was_created(client: TestClient) -> None:
    query = {"from_date": str(DAY), "to_date": str(DAY), "state": "late"}
    response = client.get(f"{PATH}/export", params=query)
    book = load_workbook(BytesIO(response.content))
    register = book.worksheets[0]

    heading = [register.cell(row, 2).value for row in range(1, 4)]
    assert heading[1] == "من 19/08/2026 إلى 19/08/2026"
    assert "20/08/2026 12:00" in heading[2]
    assert book.security.lockStructure
    for sheet in book.worksheets:
        assert sheet.protection.sheet
        assert sheet.protection.hashValue
        assert not sheet.protection.selectLockedCells
        assert all(cell.protection.locked for cells in sheet.iter_rows() for cell in cells)
    assert not register.protection.autoFilter
    assert register.auto_filter.ref == f"A4:L{register.max_row}"


def test_a_single_day_workbook_carries_only_the_chosen_rows(client: TestClient) -> None:
    first, *_ = _get(client, DAY, DAY, shift_code="morning")["items"]
    rows, summary = _sheet(client, to_date=str(DAY), case_ids=str(first["case_id"]))

    assert [row[5] for row in rows] == [first["employee_id"]]
    assert summary["People"] == "Selected on the page"


def test_today_is_open_only_as_a_single_day(client: TestClient) -> None:
    assert _get(client, TODAY, TODAY)["period"]["to_date"] == str(TODAY)
    response = client.get(
        PATH, params={"from_date": str(TODAY), "to_date": str(TODAY + timedelta(days=1))}
    )
    assert response.status_code == 422


@pytest.mark.parametrize(
    "params",
    [
        {"state": "absent,unknown"},
        {"from_date": "2026-08-19", "to_date": "2026-08-18"},
        {"from_date": "2026-07-19"},
    ],
)
def test_invalid_requests_are_refused(client: TestClient, params: dict[str, str]) -> None:
    query = {"from_date": str(DAY), "to_date": str(DAY), **params}
    assert client.get(PATH, params=query).status_code == 422


def test_the_longest_period_is_a_31_day_month(client: TestClient) -> None:
    body = _get(client, DAY - timedelta(days=30), DAY)
    assert body["period"]["days"] == 31


def test_scope_and_both_capabilities_are_enforced(
    api_db: Session, register: AttendanceDayFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(sheet_pdf_service, "print_sheet", lambda html, lang: b"%PDF-1.7")
    query = {"from_date": str(DAY), "to_date": str(DAY)}
    sheet = {"html": "<p>x</p>", "lang": "ar"}
    for index, caps in enumerate((["workforce.attendance.review"], ["workforce.people.view"])):
        reader = _user(api_db, email=f"one-cap-{index}@test.ae")
        _grant(api_db, reader, caps)
        _scope(api_db, reader, kind="organization")
        limited = _client(api_db, reader)
        assert limited.get(PATH, params=query).status_code == 403
        assert limited.get(f"{PATH}/export", params=query).status_code == 403
        denied = limited.post("/api/v1/workforce/attendance/register/pdf", json=sheet)
        assert denied.status_code == 403

    outsider = _user(api_db, email="other-company@test.ae")
    _grant(api_db, outsider, ["workforce.attendance.review", "workforce.people.view"])
    _scope(api_db, outsider, kind="duty_unit", duty_unit="السرية الأولى")
    scoped = _client(api_db, outsider)
    body = _get(scoped, DAY, DAY)
    assert (body["items"], body["companies"], body["total"]) == ([], [], 0)
    assert _sheet(scoped, to_date=str(DAY))[0] == []
    assert scoped.post("/api/v1/workforce/attendance/register/pdf", json=sheet).status_code == 200
