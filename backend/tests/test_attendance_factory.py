"""Attendance fixture regressions visible in roster rotation and case evaluation."""

from __future__ import annotations

from datetime import date, time

from tests.factories.attendance import build_attendance_day

DAY = date(2026, 8, 19)


def test_factory_day_is_the_rotation_double_day(db_session) -> None:
    """19 Aug 2026 is crew 2's morning+night day, so each person has two cases."""
    fixture = build_attendance_day(
        db_session, operational_date=DAY, posts=[("البوابة الرئيسية", 2)]
    )

    assert len(fixture.cases) == 2 * len(fixture.employees)
    assert {case.shift_code_snapshot for case in fixture.cases} == {"morning", "night"}


def test_factory_evaluates_cases_so_presence_state_is_populated(db_session) -> None:
    fixture = build_attendance_day(
        db_session,
        operational_date=DAY,
        posts=[("التفتيش", 2)],
        punches={None: [time(4, 55), time(12, 30)]},
    )

    from app.services import workforce_read_service
    from app.services.workforce_scope_service import resolve_workforce_scope

    scope = resolve_workforce_scope(db_session, fixture.admin)
    rows = workforce_read_service.list_roster(db_session, scope=scope, operational_date=DAY)

    assert rows, "the roster must see the factory's cases"
    assert {row["duty_unit"] for row in rows} == {"السرية الثانية"}
    assert all(row["presence_state"] is not None for row in rows), (
        "every case must carry an evaluation, or the register would show blanks"
    )
