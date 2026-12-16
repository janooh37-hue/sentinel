# backend/tests/test_timesheet_service.py
"""Roster, ordering, and the statistics posts-vs-headcount split.

The numbers come from July 2026: 275 on the main sheet, 2 drivers, 249 posts.

The tests below the ``--- rules ---`` banner are the ones the plan wrote out
verbatim; the ones after each banner cover the rules those left unguarded (the
statistics month packing, the notes column, the seal) and the two controller
rulings.
"""

import json
import random
from collections import Counter
from contextlib import nullcontext
from datetime import date, datetime

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.timesheet_codes import (
    CODE_ABSENT,
    CODE_ANNUAL,
    CODE_NATIONAL,
    CODE_NEW,
    CODE_OFF_ROSTER,
    CODE_PRESENT,
    CODE_SICK,
)
from app.db.models import (
    Absence,
    AuditLog,
    Base,
    Employee,
    Leave,
    TimesheetDesignation,
    TimesheetOverride,
    TimesheetPeriod,
    TimesheetRosterAssignment,
    TimesheetSnapshotRow,
    TimesheetStartAck,
)
from app.db.session import attach_sqlite_pragmas
from app.schemas.employee import EmployeeUpdate
from app.schemas.timesheet import TimesheetRosterAssignmentWrite
from app.services import absence_service, employee_service, leave_service
from app.services import timesheet_service as svc
from tests.conftest import make_user


@pytest.fixture(autouse=True)
def _designations(db_session):
    """metadata.create_all skips migration 0070, which is what seeds the catalog."""
    svc.seed_designations(db_session)


@pytest.fixture()
def guards(db_session):
    """Three guards and one driver, all joined long ago."""
    rows = {d.name_en: d for d in db_session.query(TimesheetDesignation).all()}
    for employee_id in ("G1001", "G1002", "G0999", "G2000"):
        db_session.add(
            Employee(
                id=employee_id,
                name_en=f"Name {employee_id}",
                nationality="الإمارات",
                doj=date(2020, 1, 1),
            )
        )
    db_session.commit()
    for employee_id, designation in (
        ("G1001", "Security Guard"),
        ("G1002", "Security Guard"),
        ("G0999", "Security Supervisor"),
        ("G2000", "Driver"),
    ):
        _add_assignment(db_session, employee_id, rows[designation].id, date(2026, 1, 1))
    db_session.commit()


def _add_assignment(db, employee_id, designation_id, effective_from):
    db.add(
        TimesheetRosterAssignment(
            employee_id=employee_id,
            designation_id=designation_id,
            effective_from=effective_from,
        )
    )
    db.flush()


def _row(db, year, month, employee_id, *, sheet="main"):
    """The one grid row for ``employee_id``; KeyError-loud if he is not on it."""
    grid = svc.build_month(db, year, month, sheet=sheet)
    return next(r for r in grid.rows if r.employee_id == employee_id)


def test_grid_reports_persisted_edits_with_the_editor(db_session, guards):
    user = make_user(db_session, email="editor@x.ae")
    svc.set_post_count(db_session, 2026, 7, 2)  # room below the line for the AB

    svc.set_cell(db_session, 2026, 7, "G1001", 14, "AB", user_id=user.id)
    absence = db_session.query(Absence).filter_by(employee_id="G1001").one()
    expected_absence = svc.CellEdit("AB", user.display_name or user.email, absence.created_at)
    assert _row(db_session, 2026, 7, "G1001").edits[14] == expected_absence

    svc.set_cell(db_session, 2026, 7, "G1001", 15, "X", user_id=user.id)
    override = db_session.query(TimesheetOverride).filter_by(day=15).one()
    expected_override = svc.CellEdit("X", user.display_name or user.email, override.created_at)
    assert _row(db_session, 2026, 7, "G1001").edits[15] == expected_override

    svc.close_month(db_session, 2026, 7)
    sealed = _row(db_session, 2026, 7, "G1001")
    assert sealed.edits[14] == expected_absence
    assert sealed.edits[15] == expected_override


def test_effective_roster_assignment_wins_by_month_and_explicit_null_unassigns(db_session, guards):
    guard = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    supervisor = (
        db_session.query(TimesheetDesignation).filter_by(name_en="Security Supervisor").one()
    )
    _add_assignment(db_session, "G1001", supervisor.id, date(2026, 8, 1))
    _add_assignment(db_session, "G1001", None, date(2026, 9, 1))
    db_session.commit()

    july = _row(db_session, 2026, 7, "G1001")
    august = _row(db_session, 2026, 8, "G1001")
    september = _row(db_session, 2026, 9, "G1001")

    assert (july.designation_en, july.designation_id) == ("Security Guard", guard.id)
    assert (august.designation_en, august.designation_id) == ("Security Supervisor", supervisor.id)
    assert (september.designation_en, september.designation_id) == (None, None)
    assert any(
        issue.employee_id == "G1001" and issue.kind == "no_designation"
        for issue in svc.build_month(db_session, 2026, 9).blocking
    )


def test_sealed_rows_keep_frozen_designation_after_later_assignment_and_catalog_edit(
    db_session, guards
):
    guard = db_session.query(TimesheetDesignation).filter_by(name_en="Security Guard").one()
    supervisor = (
        db_session.query(TimesheetDesignation).filter_by(name_en="Security Supervisor").one()
    )
    svc.close_month(db_session, 2026, 7)
    _add_assignment(db_session, "G1001", supervisor.id, date(2026, 8, 1))
    guard.name_en = "Edited after seal"
    db_session.commit()

    sealed = _row(db_session, 2026, 7, "G1001")
    live = _row(db_session, 2026, 8, "G1001")

    assert (sealed.designation_en, sealed.rank_order, sealed.designation_id) == (
        "Security Guard",
        guard.rank_order,
        None,
    )
    assert (live.designation_en, live.designation_id) == ("Security Supervisor", supervisor.id)


def test_supervisor_sorts_above_guards_and_ids_break_ties(db_session, guards):
    grid = svc.build_month(db_session, 2026, 7)
    assert [r.employee_id for r in grid.rows] == ["G0999", "G1001", "G1002"]
    assert [r.row_no for r in grid.rows] == [1, 2, 3]


def test_drivers_are_a_separate_sheet(db_session, guards):
    assert [r.employee_id for r in svc.build_month(db_session, 2026, 7, sheet="drivers").rows] == [
        "G2000"
    ]


def test_post_count_defaults_to_249_without_creating_a_period(db_session, guards):
    grid = svc.build_month(db_session, 2026, 7)
    assert grid.post_count == 249
    assert db_session.query(TimesheetPeriod).count() == 0


def test_a_quiet_guard_is_present_all_month(db_session, guards):
    grid = svc.build_month(db_session, 2026, 7)
    assert grid.rows[0].codes[:31] == [CODE_PRESENT] * 31
    assert grid.days_in_month == 31


def test_active_employee_without_end_date_stays_on_roster_not_removed(db_session, guards):
    employee = db_session.get(Employee, "G1001")
    employee.status = "Active"
    employee.end_date = None
    db_session.commit()
    for month in (7, 8):
        grid = svc.build_month(db_session, 2026, month)
        row = next(row for row in grid.rows if row.employee_id == "G1001")
        assert row.codes == [CODE_PRESENT] * 31
        assert "G1001" not in [removed.employee_id for removed in grid.removed]
        assert not any(
            warning.kind == "departed_but_active" and warning.employee_id == "G1001"
            for warning in grid.warnings
        )


@pytest.mark.parametrize("end_date", [None, date(2026, 7, 20)])
def test_current_loaned_status_excludes_live_months_without_reporting_removal(
    db_session, guards, end_date
):
    employee = db_session.get(Employee, "G1001")
    assert employee.id in {row.employee_id for row in svc.build_month(db_session, 2026, 7).rows}
    employee.status = "Loaned"
    employee.end_date = end_date
    db_session.commit()

    for month in (6, 7, 8):
        grid = svc.build_month(db_session, 2026, month)
        assert "G1001" not in {row.employee_id for row in grid.rows}
        assert "G1001" not in {row.employee_id for row in grid.removed}
        assert "G1002" in {row.employee_id for row in grid.rows}
        assert not any(
            warning.kind == "departed_but_active" and warning.employee_id == "G1001"
            for warning in grid.warnings
        )


def test_status_change_to_loaned_does_not_rewrite_sealed_salary_rows(db_session, guards):
    svc.close_month(db_session, 2026, 7)
    db_session.get(Employee, "G1001").status = "Loaned"
    db_session.commit()

    assert "G1001" in {row.employee_id for row in svc.build_month(db_session, 2026, 7).rows}
    assert "G1001" not in {row.employee_id for row in svc.build_month(db_session, 2026, 8).rows}


@pytest.mark.parametrize(
    ("status", "later_status"),
    [
        ("Resigned", None),
        ("Terminated", None),
        ("Transferred", None),
        pytest.param("Transferred", "Resigned", id="Transferred-to-Resigned"),
    ],
)
@pytest.mark.parametrize("scheduled", [False, True])
def test_departed_loaned_employee_stays_off_live_salary_sheet_and_removed(
    db_session, guards, monkeypatch, status, later_status, scheduled
):
    class FixedDate(date):
        @classmethod
        def today(cls):
            return date(2026, 7, 1 if scheduled else 21)

    monkeypatch.setattr(employee_service, "date", FixedDate)
    employee_service.update_employee(db_session, "G1001", EmployeeUpdate(status="Loaned"))
    employee = employee_service.update_employee(
        db_session,
        "G1001",
        EmployeeUpdate(
            status=status,
            end_date=date(2026, 7, 20),
            transfer_site="Other site" if status == "Transferred" else None,
        ),
    )
    if scheduled:
        assert employee.status == "Loaned"
        assert [
            row.id
            for row in employee_service.apply_due_departures(db_session, today=date(2026, 7, 20))
        ] == ["G1001"]
    assert employee.status == status
    if later_status:
        employee_service.update_employee(
            db_session, "G1001", EmployeeUpdate(status=later_status, end_date=date(2026, 7, 20))
        )
        assert employee.status == later_status

    for month in (7, 8):
        grid = svc.build_month(db_session, 2026, month)
        assert "G1001" not in {row.employee_id for row in grid.rows}
        assert "G1001" not in {row.employee_id for row in grid.removed}

    # Returning to Active replaces the last exit from a working status.
    employee_service.update_employee(db_session, "G1001", EmployeeUpdate(status="Active"))
    departure_status = later_status or status
    employee_service.update_employee(
        db_session,
        "G1001",
        EmployeeUpdate(
            status=departure_status,
            end_date=date(2026, 7, 20),
            transfer_site="Other site" if departure_status == "Transferred" else None,
        ),
    )
    if scheduled:
        employee_service.apply_due_departures(db_session, today=date(2026, 7, 20))
    assert "G1001" in {row.employee_id for row in svc.build_month(db_session, 2026, 7).rows}
    assert "G1001" in {row.employee_id for row in svc.build_month(db_session, 2026, 8).removed}


# --- the statistics: month totals packed below the post line ----------------

P, AL, SL, AB, TR = CODE_PRESENT, CODE_ANNUAL, CODE_SICK, CODE_ABSENT, CODE_NATIONAL
NG, OFF, X = CODE_NEW, CODE_OFF_ROSTER, svc.CODE_BLOCKED


def _leave(db, employee_id, leave_type, start, end):
    db.add(
        Leave(
            employee_id=employee_id,
            leave_type=leave_type,
            start_date=start,
            end_date=end,
            days=(end - start).days + 1,
            status="Approved",
        )
    )
    db.commit()


def test_statistics_pack_the_month_totals_in_code_order_across_rows():
    """All AL, then all SL, then AB, then TR, then P — straight across row ends."""
    assert svc._statistics(
        [
            [SL, AL, P],  # block 1
            [TR, AB, AL],  # block 2: its own codes are already in the totals
            [P, P, P],
        ],
        1,
    ) == [
        [P, P, P],
        [AL, AL, SL],
        [AB, TR, P],
    ]


def test_statistics_skip_and_keep_fixed_cells_in_both_blocks():
    assert svc._statistics(
        [
            [AL, SL, NG, None],
            [X, P, OFF, None],
            [P, NG, P, None],
        ],
        1,
    ) == [
        [P, P, NG, None],
        [X, AL, OFF, None],
        [SL, NG, P, None],
    ]


def test_statistics_conserve_each_codes_monthly_total_and_never_interleave():
    rng = random.Random(20261130)
    pool = [P] * 12 + [AL, SL, AB, TR, NG, OFF, X]
    codes_by_row = [[rng.choice(pool) for _ in range(30)] + [None] for _ in range(40)]
    stat = svc._statistics(codes_by_row, 25)

    def totals(rows):
        return Counter(code for row in rows for code in row if code in svc.STAT_PACK_ORDER)

    assert totals(stat) == totals(codes_by_row)
    assert all(code in (P, NG, OFF, X, None) for row in stat[:25] for code in row)
    for real, printed in zip(codes_by_row, stat, strict=True):
        assert [c for c in printed if c in (NG, OFF, X, None)] == [
            c for c in real if c in (NG, OFF, X, None)
        ]
        assert [i for i, c in enumerate(printed) if c in (NG, OFF, X, None)] == [
            i for i, c in enumerate(real) if c in (NG, OFF, X, None)
        ]
    packed = [code for row in stat[25:] for code in row if code not in (NG, OFF, X, None)]
    order = [*svc.STAT_PACK_ORDER, P]
    assert packed == sorted(packed, key=order.index)


def test_statistics_reproduce_the_september_shape_in_miniature():
    """6 rows, line at 3, a 30-day month: AL 40 / SL 10 / AB 5 / TR 7."""
    end = [None]  # day 31 does not exist
    real = [
        [AL] * 30 + end,
        [AL] * 10 + [SL] * 10 + [P] * 10 + end,
        [AB] * 5 + [P] * 25 + end,
        [TR] * 7 + [P] * 23 + end,  # block 2: overwritten by the packing
        [P] * 30 + end,
        [P] * 30 + end,
    ]
    assert svc._statistics(real, 3) == [
        [P] * 30 + end,
        [P] * 30 + end,
        [P] * 30 + end,
        [AL] * 30 + end,
        [AL] * 10 + [SL] * 10 + [AB] * 5 + [TR] * 5 + end,
        [TR] * 2 + [P] * 28 + end,
    ]


def test_main_statistics_move_real_leave_below_the_line(db_session, guards):
    svc.set_post_count(db_session, 2026, 7, 2)
    _leave(db_session, "G1001", "Annual Leave", date(2026, 7, 5), date(2026, 7, 9))

    grid = svc.build_month(db_session, 2026, 7)
    source = next(r for r in grid.rows if r.employee_id == "G1001")
    target = next(r for r in grid.rows if r.employee_id == "G1002")
    assert source.codes[4:9] == [AL] * 5
    assert source.stat_block == 1
    assert source.stat_codes[:31] == [P] * 31
    assert target.stat_block == 2
    assert target.stat_codes[:31] == [AL] * 5 + [P] * 26
    assert grid.blocking == []


def test_leave_that_does_not_fit_below_the_line_blocks_the_month(db_session, guards):
    svc.set_post_count(db_session, 2026, 7, 2)  # block 2 is G1002 alone: 31 cells
    _leave(db_session, "G1001", "Annual Leave", date(2026, 7, 1), date(2026, 7, 31))
    _leave(db_session, "G0999", "Sick Leave", date(2026, 7, 1), date(2026, 7, 5))

    grid = svc.build_month(db_session, 2026, 7)
    assert next(r for r in grid.rows if r.employee_id == "G1002").stat_codes == [AL] * 31
    assert grid.blocking == [
        svc.Issue(
            "",
            "stat_overflow",
            "5 leave days do not fit below the line. Set the post count to 1.",
            count=5,
            suggested_post_count=1,
        )
    ]

    svc.set_post_count(db_session, 2026, 7, grid.blocking[0].suggested_post_count)
    assert svc.build_month(db_session, 2026, 7).blocking == []
    svc.set_post_count(db_session, 2026, 7, 2)  # one more than the suggestion
    assert svc.build_month(db_session, 2026, 7).blocking[0].kind == "stat_overflow"


def test_driver_leave_is_packed_below_mains_line_and_drivers_print_manned(db_session, guards):
    svc.set_post_count(db_session, 2026, 7, 2)  # Main block 2 is G1002 alone
    _leave(db_session, "G2000", "Sick Leave", date(2026, 7, 20), date(2026, 7, 20))
    _leave(db_session, "G2000", "Annual Leave", date(2026, 7, 10), date(2026, 7, 12))

    main = svc.build_month(db_session, 2026, 7)
    assert next(r for r in main.rows if r.employee_id == "G1002").stat_codes == (
        [AL, AL, AL, SL] + [P] * 27
    )
    assert main.blocking == []

    drivers = svc.build_month(db_session, 2026, 7, sheet="drivers")
    driver = drivers.rows[0]
    assert driver.codes[9:12] == [AL] * 3  # the attendance sheet still tells the truth
    assert driver.stat_block == 1
    assert driver.stat_codes == [P] * 31
    assert drivers.blocking == []


def test_driver_leave_counts_toward_mains_overflow(db_session, guards):
    svc.set_post_count(db_session, 2026, 2, 2)
    db_session.get(Employee, "G1002").end_date = date(2026, 2, 2)
    svc.set_cell(db_session, 2026, 2, "G1002", 1, X)  # only day 2 can pack leave
    _leave(db_session, "G1001", "Annual Leave", date(2026, 2, 1), date(2026, 2, 28))
    _leave(db_session, "G2000", "Sick Leave", date(2026, 2, 1), date(2026, 2, 2))

    grid = svc.build_month(db_session, 2026, 2)
    assert grid.blocking == [
        svc.Issue(
            "",
            "stat_overflow",
            "29 leave days do not fit below the line. Set the post count to 0.",
            count=29,
            suggested_post_count=0,
        )
    ]
    assert svc.build_month(db_session, 2026, 2, sheet="drivers").blocking == []

    svc.set_post_count(db_session, 2026, 2, grid.blocking[0].suggested_post_count)
    assert svc.build_month(db_session, 2026, 2).blocking == []
    svc.set_post_count(db_session, 2026, 2, 1)
    assert svc.build_month(db_session, 2026, 2).blocking[0].kind == "stat_overflow"


def test_overflow_has_no_suggestion_when_all_main_rows_cannot_fit_leave(db_session, guards):
    for employee_id in ("G0999", "G1001", "G1002"):
        _leave(db_session, employee_id, "Annual Leave", date(2026, 7, 1), date(2026, 7, 31))
    _leave(db_session, "G2000", "Sick Leave", date(2026, 7, 1), date(2026, 7, 1))
    svc.set_post_count(db_session, 2026, 7, 0)

    assert svc.build_month(db_session, 2026, 7).blocking == [
        svc.Issue(
            "",
            "stat_overflow",
            "1 leave day does not fit below the line. "
            "Lowering the post count, even to 0, cannot make room for all of it.",
            count=1,
            suggested_post_count=None,
        )
    ]


def test_no_fit_detail_does_not_pin_the_current_shortfall_on_zero_posts(db_session, guards):
    """63 days are short at post count 2, but only 1 would be at zero posts."""

    for employee_id in ("G0999", "G1001", "G1002"):
        _leave(db_session, employee_id, "Annual Leave", date(2026, 7, 1), date(2026, 7, 31))
    _leave(db_session, "G2000", "Sick Leave", date(2026, 7, 1), date(2026, 7, 1))
    svc.set_post_count(db_session, 2026, 7, 2)

    (issue,) = svc.build_month(db_session, 2026, 7).blocking
    assert (issue.count, issue.suggested_post_count) == (63, None)
    assert issue.detail == (
        "63 leave days do not fit below the line. "
        "Lowering the post count, even to 0, cannot make room for all of it."
    )


def test_sealed_statistics_remain_frozen(db_session, guards):
    svc.set_post_count(db_session, 2026, 7, 2)
    _leave(db_session, "G1001", "Annual Leave", date(2026, 7, 1), date(2026, 7, 2))
    svc.close_month(db_session, 2026, 7)
    sealed = [row.stat_codes for row in svc.build_month(db_session, 2026, 7).rows]

    _leave(db_session, "G0999", "Annual Leave", date(2026, 7, 1), date(2026, 7, 31))
    _leave(db_session, "G1002", "Sick Leave", date(2026, 7, 3), date(2026, 7, 31))

    grid = svc.build_month(db_session, 2026, 7)
    assert [row.stat_codes for row in grid.rows] == sealed
    assert sealed[2][:3] == [AL, AL, P]
    assert grid.blocking == []  # the overflow it would now cause is not re-raised


def test_roster_edges_survive_into_the_client_sheet(db_session, guards):
    employee = db_session.get(Employee, "G1002")
    employee.doj = date(2026, 7, 3)
    employee.end_date = date(2026, 7, 20)
    db_session.commit()
    row = _row(db_session, 2026, 7, "G1002")
    assert row.stat_codes[0] == CODE_NEW
    assert row.stat_codes[20] == CODE_OFF_ROSTER


def test_marking_absence_creates_a_record_on_the_employee(db_session, guards):
    svc.set_cell(db_session, 2026, 7, "G1001", 14, "AB", note="no show")
    assert db_session.query(Absence).filter_by(employee_id="G1001").count() == 1
    assert _row(db_session, 2026, 7, "G1001").codes[13] == "AB"


def test_a_day_the_month_does_not_have_is_rejected(db_session, guards):
    with pytest.raises(ValidationFailedError):
        svc.set_cell(db_session, 2026, 2, "G1001", 29, "AB")


def test_a_sick_certificate_supersedes_the_absence(db_session, guards):
    svc.set_cell(db_session, 2026, 7, "G1001", 14, "AB")
    removed = absence_service.delete_absences_covered_by(
        db_session, "G1001", date(2026, 7, 14), date(2026, 7, 14)
    )
    assert removed == [date(2026, 7, 14)]
    assert db_session.query(Absence).count() == 0


def test_an_unmapped_nationality_blocks_the_download(db_session, guards):
    db_session.get(Employee, "G1001").nationality = "غير معروف"
    db_session.commit()
    assert {i.kind for i in svc.build_month(db_session, 2026, 7).blocking} == {"no_nationality"}


def test_a_variant_spelling_resolves_through_the_country_catalog(db_session, guards):
    db_session.get(Employee, "G1001").nationality = "السعوديه"
    db_session.commit()
    grid = svc.build_month(db_session, 2026, 7)
    assert grid.blocking == []
    assert next(r for r in grid.rows if r.employee_id == "G1001").nationality_en == "KSA"


@pytest.mark.parametrize("status", ["Active", "Loaned"])
def test_warnings_are_reported_without_blocking(db_session, guards, status):
    db_session.get(Employee, "G1001").name_en = "Name G1002"  # duplicate_name
    employee = db_session.get(Employee, "G0999")
    employee.end_date = date(2026, 6, 1)  # departed_but_active
    employee.status = status
    leave = Leave(
        employee_id="G1002",
        leave_type="Unknown",
        start_date=date(2026, 7, 3),
        end_date=date(2026, 7, 4),
        days=2,
        status="Approved",
    )
    db_session.add(leave)
    db_session.commit()
    svc.set_post_count(db_session, 2026, 7, 0)  # the leave fits below the line
    grid = svc.build_month(db_session, 2026, 7)
    assert {"duplicate_name", "unknown_leave"} <= {i.kind for i in grid.warnings}
    assert next(i for i in grid.warnings if i.kind == "unknown_leave").leave_id == leave.id
    assert any(i.kind == "departed_but_active" for i in grid.warnings) == (status == "Active")
    assert grid.blocking == []


def test_closing_freezes_both_sheets(db_session, guards):
    svc.close_month(db_session, 2026, 7)
    db_session.add(
        Leave(
            employee_id="G1001",
            leave_type="Annual Leave",
            start_date=date(2026, 7, 5),
            end_date=date(2026, 7, 9),
            days=5,
            status="Approved",
        )
    )
    db_session.commit()
    grid = svc.build_month(db_session, 2026, 7)
    assert grid.closed_at is not None
    row = next(r for r in grid.rows if r.employee_id == "G1001")
    assert row.codes[4] == CODE_PRESENT  # the snapshot, not the new leave
    drivers = svc.build_month(db_session, 2026, 7, sheet="drivers")
    assert [r.employee_id for r in drivers.rows] == ["G2000"]


def test_a_closed_month_refuses_edits(db_session, guards):
    svc.close_month(db_session, 2026, 7)
    with pytest.raises(ConflictError, match="closed"):
        svc.set_cell(db_session, 2026, 7, "G1001", 3, "AB")


def test_reopening_restores_live_recomputation(db_session, guards):
    svc.close_month(db_session, 2026, 7)
    svc.reopen_month(db_session, 2026, 7)
    svc.set_cell(db_session, 2026, 7, "G1001", 3, "AB")
    assert _row(db_session, 2026, 7, "G1001").codes[2] == "AB"


def test_reorder_rewrites_ranks_and_rejects_a_partial_list(db_session):
    ids = [d.id for d in svc.list_designations(db_session)]
    svc.reorder_designations(db_session, [ids[1], ids[0], *ids[2:]])
    assert [d.rank_order for d in svc.list_designations(db_session)] == list(range(1, 17))
    assert svc.list_designations(db_session)[0].name_en == "Ass. Director"
    with pytest.raises(ValidationFailedError):
        svc.reorder_designations(db_session, ids[:5])


def test_catalog_create_and_rename_are_normalized_and_unique(db_session):
    created = svc.create_designation(db_session, " Relief Supervisor ", " مشرف بديل ", sheet="main")
    assert (created.name_en, created.name_ar, created.system_key, created.rank_order) == (
        "Relief Supervisor",
        "مشرف بديل",
        None,
        17,
    )

    svc.rename_designation(db_session, created.id, " Relief Duty Supervisor ", " مشرف مناوب بديل ")
    db_session.refresh(created)
    assert (created.name_en, created.name_ar, created.rank_order, created.sheet) == (
        "Relief Duty Supervisor",
        "مشرف مناوب بديل",
        17,
        "main",
    )
    with pytest.raises(ValidationFailedError, match="unique"):
        svc.create_designation(db_session, " security guard ", "حارس آخر", sheet="main")


def test_roster_batch_validates_every_row_before_mutating(db_session, guards):
    supervisor = (
        db_session.query(TimesheetDesignation).filter_by(name_en="Security Supervisor").one()
    )
    before = db_session.query(TimesheetRosterAssignment).count()
    with pytest.raises(NotFoundError, match="G9999"):
        svc.set_roster_assignments(
            db_session,
            2026,
            8,
            [
                TimesheetRosterAssignmentWrite(employee_id="G1001", designation_id=supervisor.id),
                TimesheetRosterAssignmentWrite(employee_id="G9999", designation_id=None),
            ],
            actor_id=7,
        )
    db_session.rollback()
    assert db_session.query(TimesheetRosterAssignment).count() == before

    svc.set_roster_assignments(
        db_session,
        2026,
        8,
        [TimesheetRosterAssignmentWrite(employee_id="G1001", designation_id=None)],
        actor_id=7,
    )
    row = (
        db_session.query(TimesheetRosterAssignment)
        .filter_by(employee_id="G1001", effective_from=date(2026, 8, 1))
        .one()
    )
    assert (row.designation_id, row.assigned_by) == (None, 7)


def test_roster_same_month_update_refreshes_audit_timestamp(db_session, guards):
    designation = db_session.query(TimesheetDesignation).filter_by(name_en="Driver").one()
    svc.set_roster_assignments(
        db_session,
        2026,
        8,
        [TimesheetRosterAssignmentWrite(employee_id="G1001", designation_id=designation.id)],
        actor_id=7,
    )
    row = (
        db_session.query(TimesheetRosterAssignment)
        .filter_by(employee_id="G1001", effective_from=date(2026, 8, 1))
        .one()
    )
    old_timestamp = datetime(2020, 1, 1)
    row.assigned_at = old_timestamp
    db_session.commit()

    svc.set_roster_assignments(
        db_session,
        2026,
        8,
        [TimesheetRosterAssignmentWrite(employee_id="G1001", designation_id=None)],
        actor_id=9,
    )
    db_session.refresh(row)
    assert row.assigned_by == 9
    assert row.assigned_at > old_timestamp


def _guard(db, employee_id, *, doj=date(2024, 1, 1), end_date=None, rank=15):
    """One roster member on the main sheet, with the dates that make the edges.

    ``id`` is the Employee primary key (``models.py:60``) — there is no
    ``employee_id`` attribute on Employee. ``nationality`` must be a country the
    catalog resolves (``nationality_en``), or every test using this helper picks
    up a spurious ``no_nationality`` blocking issue.
    """
    designation = db.query(TimesheetDesignation).filter_by(rank_order=rank).one()
    db.add(
        Employee(
            id=employee_id,
            name_en=f"GUARD {employee_id}",
            name_ar="حارس",
            nationality="الإمارات",
            doj=doj,
            end_date=end_date,
            status="Resigned" if end_date else "Active",
        )
    )
    db.flush()
    _add_assignment(db, employee_id, designation.id, date(2024, 1, 1))


def test_a_joiner_is_ng_until_his_starting_point(db_session):
    _guard(db_session, "G8001", doj=date(2026, 7, 12))
    row = _row(db_session, 2026, 7, "G8001")
    assert row.codes[:11] == [CODE_NEW] * 11
    assert row.codes[11] == CODE_PRESENT
    assert row.joined_day == 12
    assert row.start_confirmed is False


def test_acknowledging_a_starting_point_changes_no_code(db_session):
    _guard(db_session, "G8002", doj=date(2026, 7, 12))
    before = _row(db_session, 2026, 7, "G8002")
    svc.acknowledge_start(db_session, 2026, 7, "G8002")
    svc.acknowledge_start(db_session, 2026, 7, "G8002")  # idempotent
    after = _row(db_session, 2026, 7, "G8002")
    assert after.start_confirmed is True
    assert after.codes == before.codes


def test_a_leaver_is_off_the_next_month_and_reported_as_removed(db_session):
    """The rule the client's invoice depends on, in both directions."""
    _guard(db_session, "G8003", end_date=date(2026, 7, 17))
    july = svc.build_month(db_session, 2026, 7)
    row = next(r for r in july.rows if r.employee_id == "G8003")
    assert row.left_day == 17
    assert row.codes[17:] == [CODE_OFF_ROSTER] * 14
    assert [r.employee_id for r in july.removed] == []

    august = svc.build_month(db_session, 2026, 8)
    assert "G8003" not in [r.employee_id for r in august.rows]
    removed = next(r for r in august.removed if r.employee_id == "G8003")
    assert (removed.last_day, removed.month) == (17, 7)


def test_removal_notice_uses_the_departure_month_assignment(db_session):
    designation = db_session.query(TimesheetDesignation).filter_by(rank_order=15).one()
    _guard(db_session, "G8006", end_date=date(2026, 7, 17))
    _add_assignment(db_session, "G8006", None, date(2026, 8, 1))
    db_session.commit()

    august = svc.build_month(db_session, 2026, 8)

    assert [(row.employee_id, row.month) for row in august.removed] == [("G8006", 7)]
    removed = august.removed[0]
    assert (removed.designation_id, removed.designation_en, removed.designation_ar) == (
        designation.id,
        designation.name_en,
        designation.name_ar,
    )


def test_the_red_block_is_accepted_manually_and_survives_the_statistics(db_session):
    _guard(db_session, "G8004")
    svc.set_post_count(db_session, 2026, 7, 249)  # G8004 lands in block 1
    for day in range(1, 23):
        svc.set_cell(db_session, 2026, 7, "G8004", day, "X")
    row = _row(db_session, 2026, 7, "G8004")
    assert row.codes[:22] == ["X"] * 22
    # block 1 forces P — but never over a day that is outside the billing window
    assert row.stat_codes[:22] == ["X"] * 22
    assert row.stat_codes[22] == CODE_PRESENT


def test_an_unknown_code_is_rejected(db_session):
    _guard(db_session, "G8005")
    with pytest.raises(ValidationFailedError):
        svc.set_cell(db_session, 2026, 7, "G8005", 3, "R")


# --- rule 1: the seed is additive, and owns the labels but not the order -----


def test_seeding_restores_a_missing_row_without_resetting_the_operator_order(db_session):
    """Re-seeding restores by stable key and leaves the existing order alone."""
    ids = [d.id for d in svc.list_designations(db_session)]
    svc.reorder_designations(db_session, [ids[-1], *ids[:-1]])
    db_session.delete(
        db_session.query(TimesheetDesignation).filter_by(system_key="prisons_director").one()
    )
    db_session.commit()

    svc.seed_designations(db_session)

    rows = svc.list_designations(db_session)
    restored = db_session.query(TimesheetDesignation).filter_by(system_key="prisons_director").one()
    assert len(rows) == 16
    assert rows[0].name_en == "Driver"
    assert restored.name_en == "Prisons Director"
    assert restored.rank_order == rows[-1].rank_order
    assert len({r.rank_order for r in rows}) == 16


def test_seeding_preserves_operator_edits_to_an_existing_key(db_session):
    row = db_session.query(TimesheetDesignation).filter_by(system_key="driver").one()
    row.name_en = "Edited Driver"
    row.name_ar = "تعديل"
    row.sheet = "main"
    row.active = False
    row.rank_order = 17
    db_session.commit()

    svc.seed_designations(db_session)

    row = db_session.query(TimesheetDesignation).filter_by(system_key="driver").one()
    assert (row.name_en, row.name_ar, row.sheet, row.active, row.rank_order) == (
        "Edited Driver",
        "تعديل",
        "main",
        False,
        17,
    )


# --- rules 3 and 4: the period upsert and the tie-break ----------------------


def test_set_post_count_updates_the_single_period_in_place(db_session, guards):
    svc.set_post_count(db_session, 2026, 7, 200)
    svc.set_post_count(db_session, 2026, 7, 210)
    assert db_session.query(TimesheetPeriod).count() == 1
    grid = svc.build_month(db_session, 2026, 7)
    assert grid.post_count == 210
    assert (grid.year, grid.month, grid.sheet) == (2026, 7, "main")


def test_a_non_numeric_id_sorts_last(db_session, guards):
    _guard(db_session, "TEMPX")
    db_session.commit()
    assert [r.employee_id for r in svc.build_month(db_session, 2026, 7).rows] == [
        "G0999",
        "G1001",
        "G1002",
        "TEMPX",
    ]


# --- rule 12: the red block and a real absence below the line ---------------


def test_the_red_block_survives_block_two_and_a_real_absence_is_packed(db_session, guards):
    """``X`` is kept in both blocks; a real ``AB`` joins the month totals."""
    svc.set_post_count(db_session, 2026, 7, 2)
    svc.set_cell(db_session, 2026, 7, "G1002", 5, "X")
    svc.set_cell(db_session, 2026, 7, "G1002", 6, "AB")
    row = _row(db_session, 2026, 7, "G1002")
    assert row.stat_block == 2
    assert row.stat_codes[0] == CODE_ABSENT  # packed from day 1
    assert row.stat_codes[4] == "X"  # outside the billing window, never filled over
    assert row.stat_codes[5] == CODE_PRESENT  # its own AB was already counted


# --- rule 7: what set_cell writes, and what it clears ------------------------


def test_a_non_absence_code_writes_an_override_and_none_clears_it(db_session, guards):
    svc.set_cell(db_session, 2026, 7, "G1001", 10, CODE_NATIONAL, note="reserve duty")
    assert db_session.query(TimesheetOverride).count() == 1
    assert db_session.query(Absence).count() == 0
    assert _row(db_session, 2026, 7, "G1001").codes[9] == CODE_NATIONAL

    svc.set_cell(db_session, 2026, 7, "G1001", 10, None)
    assert db_session.query(TimesheetOverride).count() == 0
    assert _row(db_session, 2026, 7, "G1001").codes[9] == CODE_PRESENT


def test_set_cell_writes_an_audit_row(db_session, guards):
    user = make_user(db_session, email="editor@x.ae")

    svc.set_cell(
        db_session,
        2026,
        7,
        "G1001",
        14,
        "AB",
        note="no show",
        user_id=user.id,
        actor=user.email,
    )

    rows = db_session.query(AuditLog).all()
    assert len(rows) == 1
    assert rows[0].actor == user.email
    assert rows[0].entity_type == "timesheet_cell"
    assert rows[0].entity_id == "G1001:2026-07-14"
    payload = json.loads(rows[0].payload)
    assert payload == {"from": "P", "to": "AB", "code": "AB", "note": "no show"}

    svc.set_cell(
        db_session,
        2026,
        7,
        "G1001",
        14,
        None,
        user_id=user.id,
        actor=user.email,
    )

    rows = db_session.query(AuditLog).order_by(AuditLog.id).all()
    assert len(rows) == 2
    cleared = json.loads(rows[1].payload)
    assert cleared["from"] == "AB"
    assert cleared["to"] == "P"
    assert cleared["code"] is None


def test_switching_a_cell_never_leaves_two_records_fighting(db_session, guards):
    """The cell must show what was last set, so setting one form clears the other."""
    svc.set_cell(db_session, 2026, 7, "G1001", 10, "X")
    svc.set_cell(db_session, 2026, 7, "G1001", 10, "AB", note="no show")
    assert (db_session.query(TimesheetOverride).count(), db_session.query(Absence).count()) == (
        0,
        1,
    )
    assert _row(db_session, 2026, 7, "G1001").codes[9] == CODE_ABSENT

    svc.set_cell(db_session, 2026, 7, "G1001", 10, CODE_SICK)
    assert (db_session.query(TimesheetOverride).count(), db_session.query(Absence).count()) == (
        1,
        0,
    )
    assert _row(db_session, 2026, 7, "G1001").codes[9] == CODE_SICK

    svc.set_cell(db_session, 2026, 7, "G1001", 10, CODE_SICK)  # re-setting is idempotent
    assert db_session.query(TimesheetOverride).count() == 1

    svc.set_cell(db_session, 2026, 7, "G1001", 10, None)
    assert (db_session.query(TimesheetOverride).count(), db_session.query(Absence).count()) == (
        0,
        0,
    )


def test_undoing_a_present_cell_does_not_leave_a_silent_override(db_session, guards):
    """Undoing AB on a derived P cell must restore derivation, not pin P."""
    employee_id = "G1001"
    day = 5

    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_ABSENT)
    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_PRESENT)

    assert (
        db_session.query(TimesheetOverride)
        .filter_by(year=2026, month=7, day=day, employee_id=employee_id)
        .count()
        == 0
    )
    assert _row(db_session, 2026, 7, employee_id).codes[day - 1] == CODE_PRESENT


def test_undoing_a_present_cell_restores_a_preexisting_override(db_session, guards):
    """Undoing AB must restore P when P was already an explicit override."""
    employee_id = "G1001"
    day = 5
    db_session.add(
        Leave(
            employee_id=employee_id,
            leave_type="Annual Leave",
            start_date=date(2026, 7, day),
            end_date=date(2026, 7, day),
            days=1,
            status="Approved",
        )
    )
    db_session.commit()

    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_PRESENT)
    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_ABSENT)
    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_PRESENT)

    override = (
        db_session.query(TimesheetOverride)
        .filter_by(year=2026, month=7, day=day, employee_id=employee_id)
        .one()
    )
    assert override.code == CODE_PRESENT
    assert _row(db_session, 2026, 7, employee_id).codes[day - 1] == CODE_PRESENT


def test_undoing_a_present_cell_still_tracks_a_later_leave(db_session, guards):
    """A derived cell restored by undo must react to a leave added later."""
    employee_id = "G1001"
    day = 5

    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_ABSENT)
    svc.set_cell(db_session, 2026, 7, employee_id, day, CODE_PRESENT)
    db_session.add(
        Leave(
            employee_id=employee_id,
            leave_type="Annual Leave",
            start_date=date(2026, 7, day),
            end_date=date(2026, 7, day),
            days=1,
            status="Approved",
        )
    )
    db_session.commit()

    assert _row(db_session, 2026, 7, employee_id).codes[day - 1] == CODE_ANNUAL


# --- ruling 1: an override outside the roster window is rejected -------------


def test_an_override_outside_the_roster_window_is_rejected(db_session):
    """Roster edges outrank the manual codes, so the cell may not be painted.

    The engine applies ``overrides`` last and unconditionally, so the only place
    this can be enforced is here — and it reads the same ``doj``/``end_date``
    pair ``in_roster`` does, so it cannot disagree with the ``NG``/``-`` cells.
    """
    _guard(db_session, "G8101", doj=date(2026, 7, 12), end_date=date(2026, 7, 20))
    db_session.commit()

    with pytest.raises(ValidationFailedError) as before_doj:
        svc.set_cell(db_session, 2026, 7, "G8101", 5, "X")
    assert before_doj.value.code == "TIMESHEET_OFF_ROSTER"
    assert before_doj.value.details == {"employee_id": "G8101", "day": 5}

    with pytest.raises(ValidationFailedError) as after_end:
        svc.set_cell(db_session, 2026, 7, "G8101", 25, CODE_SICK)
    assert after_end.value.code == "TIMESHEET_OFF_ROSTER"

    with pytest.raises(ValidationFailedError):  # an absence cannot render there either
        svc.set_cell(db_session, 2026, 7, "G8101", 5, "AB")

    assert (db_session.query(TimesheetOverride).count(), db_session.query(Absence).count()) == (
        0,
        0,
    )

    svc.set_cell(db_session, 2026, 7, "G8101", 15, "X")  # inside the window: accepted
    row = _row(db_session, 2026, 7, "G8101")
    assert row.codes[14] == "X"
    assert row.codes[4] == CODE_NEW
    assert row.codes[24] == CODE_OFF_ROSTER


def test_clearing_a_cell_outside_the_roster_window_is_allowed(db_session):
    """Deletion is not an override — a stale cell must always be clearable."""
    _guard(db_session, "G8102")
    db_session.commit()
    svc.set_cell(db_session, 2026, 7, "G8102", 5, "X")
    db_session.get(Employee, "G8102").doj = date(2026, 7, 12)
    db_session.commit()

    svc.set_cell(db_session, 2026, 7, "G8102", 5, None)
    assert db_session.query(TimesheetOverride).count() == 0


# --- ruling 2: no designation means the main sheet only ----------------------


def test_a_designation_less_employee_is_absent_from_the_drivers_sheet(db_session, guards):
    db_session.add(
        Employee(id="G9999", name_en="No Designation", nationality="الإمارات", doj=date(2020, 1, 1))
    )
    db_session.commit()

    main = svc.build_month(db_session, 2026, 7)
    assert main.rows[-1].employee_id == "G9999"
    assert (main.rows[-1].rank_order, main.rows[-1].designation_en) == (None, None)
    assert [i.kind for i in main.blocking] == ["no_designation"]

    drivers = svc.build_month(db_session, 2026, 7, sheet="drivers")
    assert [r.employee_id for r in drivers.rows] == ["G2000"]
    assert drivers.blocking == []


# --- rule 9: the remaining warnings, and what a void leave must not do -------


def test_a_missing_doj_and_overlapping_leave_are_warnings(db_session, guards):
    db_session.get(Employee, "G1001").doj = None
    leaves = []
    for start, end, status, deleted in (
        (date(2026, 7, 5), date(2026, 7, 9), "Approved", None),
        (date(2026, 7, 8), date(2026, 7, 12), "Approved", None),
        (date(2026, 7, 6), date(2026, 7, 7), "Cancelled", None),  # void: not an overlap
        (date(2026, 7, 5), date(2026, 7, 9), "Approved", datetime(2026, 7, 20)),  # soft-deleted
    ):
        leaves.append(
            Leave(
                employee_id="G1002",
                leave_type="Annual Leave",
                start_date=start,
                end_date=end,
                days=5,
                status=status,
                deleted_at=deleted,
            )
        )
    db_session.add_all(leaves)
    db_session.commit()
    svc.set_post_count(db_session, 2026, 7, 0)  # the leave fits below the line

    grid = svc.build_month(db_session, 2026, 7)
    kinds = {(i.employee_id, i.kind) for i in grid.warnings}
    assert ("G1001", "no_doj") in kinds
    assert ("G1002", "overlapping_leave") in kinds
    assert [i.leave_id for i in grid.warnings if i.kind == "overlapping_leave"] == [leaves[1].id]
    assert grid.blocking == []


def test_amended_and_deleted_leaves_are_warnings(db_session, guards):
    amended = Leave(
        employee_id="G1001",
        leave_type="Annual Leave",
        start_date=date(2026, 7, 15),
        end_date=date(2026, 7, 20),
        days=6,
        status="Approved",
    )
    deleted = Leave(
        employee_id="G1001",
        leave_type="Annual Leave",
        start_date=date(2026, 7, 1),
        end_date=date(2026, 7, 3),
        days=3,
        status="Approved",
    )
    covered = Leave(
        employee_id="G1001",
        leave_type="Annual Leave",
        start_date=date(2026, 7, 5),
        end_date=date(2026, 7, 7),
        days=3,
        status="Approved",
    )
    replacement = Leave(
        employee_id="G1001",
        leave_type="Annual Leave",
        start_date=date(2026, 7, 5),
        end_date=date(2026, 7, 9),
        days=5,
        status="Approved",
    )
    db_session.add_all((amended, deleted, covered, replacement))
    db_session.commit()

    leave_service.amend_approved_leave(
        db_session,
        amended.id,
        end_date=date(2026, 7, 18),
        reason="x",
        actor="mgr@x.ae",
    )
    leave_service.soft_delete_leave(db_session, deleted.id, actor="mgr@x.ae")
    leave_service.soft_delete_leave(db_session, covered.id, actor="mgr@x.ae")

    warnings = svc.build_month(db_session, 2026, 7).warnings
    kinds = {(warning.employee_id, warning.kind) for warning in warnings}
    assert ("G1001", "amended_leave") in kinds
    assert ("G1001", "deleted_leave") in kinds
    amended_warning = next(w for w in warnings if w.kind == "amended_leave")
    assert amended_warning.leave_id == amended.id
    assert "end 2026-07-20 → 2026-07-18" in amended_warning.detail
    assert "G1001: Annual Leave from 2026-07-15 was amended by mgr@x.ae" in amended_warning.detail
    (deleted_warning,) = (w for w in warnings if w.kind == "deleted_leave")
    assert deleted_warning.leave_id is None
    assert "2026-07-01 → 2026-07-03" in deleted_warning.detail


def test_a_void_or_deleted_leave_never_reaches_the_sheet(db_session, guards):
    db_session.add(
        Leave(
            employee_id="G1001",
            leave_type="Annual Leave",
            start_date=date(2026, 7, 5),
            end_date=date(2026, 7, 9),
            days=5,
            status="Cancelled",
        )
    )
    db_session.add(
        Leave(
            employee_id="G1001",
            leave_type="Sick Leave",
            start_date=date(2026, 7, 15),
            end_date=date(2026, 7, 16),
            days=2,
            status="Approved",
            deleted_at=datetime(2026, 7, 20),
        )
    )
    db_session.commit()
    assert _row(db_session, 2026, 7, "G1001").codes[:31] == [CODE_PRESENT] * 31


# --- rule 14: who is reported as having dropped off -------------------------


def test_a_departure_without_a_designation_is_never_reported_as_removed(db_session):
    db_session.add(
        Employee(
            id="G8201",
            name_en="Gone",
            nationality="الإمارات",
            doj=date(2020, 1, 1),
            end_date=date(2026, 7, 17),
            status="Resigned",
        )
    )
    db_session.commit()
    august = svc.build_month(db_session, 2026, 8)
    assert august.rows == []
    assert august.removed == []


def test_a_driver_who_left_is_reported_on_the_drivers_sheet_only(db_session):
    _guard(db_session, "G8202", end_date=date(2026, 7, 17), rank=16)
    db_session.commit()
    assert [r.employee_id for r in svc.build_month(db_session, 2026, 8).removed] == []
    drivers = svc.build_month(db_session, 2026, 8, sheet="drivers")
    assert [(r.employee_id, r.last_day, r.month, r.year) for r in drivers.removed] == [
        ("G8202", 17, 7, 2026)
    ]


def test_a_december_departure_reads_right_in_january(db_session):
    _guard(db_session, "G8203", end_date=date(2025, 12, 20))
    db_session.commit()
    removed = svc.build_month(db_session, 2026, 1).removed
    assert [(r.employee_id, r.last_day, r.month, r.year) for r in removed] == [
        ("G8203", 20, 12, 2025)
    ]


# --- rules 15 and 16: the acknowledgement, and the note column --------------


def test_acknowledging_a_start_writes_no_override_and_is_month_scoped(db_session):
    _guard(db_session, "G8301", doj=date(2026, 7, 12))
    db_session.commit()
    svc.acknowledge_start(db_session, 2026, 7, "G8301")
    svc.acknowledge_start(db_session, 2026, 7, "G8301")

    assert db_session.query(TimesheetOverride).count() == 0
    assert db_session.query(Absence).count() == 0
    assert db_session.query(TimesheetStartAck).count() == 1
    assert _row(db_session, 2026, 7, "G8301").start_confirmed is True
    assert _row(db_session, 2026, 8, "G8301").start_confirmed is False


def test_absence_notes_reach_the_grid(db_session, guards):
    svc.set_cell(db_session, 2026, 7, "G1001", 14, "AB", note="no show")
    svc.set_cell(db_session, 2026, 7, "G1001", 15, "AB")
    row = _row(db_session, 2026, 7, "G1001")
    assert row.notes == {14: "no show"}
    assert row.codes[14] == CODE_ABSENT


# --- rule 8: what the seal freezes, and what it deliberately does not -------


def test_a_closed_month_recomputes_the_four_unfrozen_fields(db_session, guards):
    employee = db_session.get(Employee, "G1002")
    employee.doj = date(2026, 7, 3)
    employee.end_date = date(2026, 7, 20)
    db_session.commit()
    svc.set_post_count(db_session, 2026, 7, 2)  # G1002 is row 3 -> block 2
    svc.close_month(db_session, 2026, 7)

    # Everything below happens after the seal.
    svc.acknowledge_start(db_session, 2026, 7, "G1002")
    db_session.add(Absence(employee_id="G1002", date=date(2026, 7, 10), note="late"))
    db_session.commit()

    row = _row(db_session, 2026, 7, "G1002")
    assert row.start_confirmed is True  # Task 5 may ack a closed month
    assert row.notes == {10: "late"}
    assert (row.joined_day, row.left_day) == (3, 20)
    # ...while the codes stay exactly as they were sealed.
    assert row.codes[9] == CODE_PRESENT
    assert row.stat_codes[2] == CODE_PRESENT
    assert row.stat_codes[0] == CODE_NEW
    assert row.stat_block == 2


def test_re_closing_a_month_reproduces_the_first_seal(db_session, guards):
    """``closed_at`` is set by the first download; a later one must reproduce it."""
    svc.close_month(db_session, 2026, 7)
    sealed_at = svc.build_month(db_session, 2026, 7).closed_at
    _guard(db_session, "G7777")
    db_session.commit()

    svc.close_month(db_session, 2026, 7)

    grid = svc.build_month(db_session, 2026, 7)
    assert grid.closed_at == sealed_at
    assert "G7777" not in [r.employee_id for r in grid.rows]
    assert db_session.query(TimesheetSnapshotRow).count() == 4  # 3 main + 1 driver


def test_a_closed_month_survives_live_drift(db_session, guards):
    svc.close_month(db_session, 2026, 7)
    _add_assignment(db_session, "G1001", None, date(2026, 8, 1))
    db_session.get(Employee, "G1002").nationality = "غير معروف"
    db_session.commit()

    grid = svc.build_month(db_session, 2026, 7)
    assert grid.blocking == []  # the seal cannot be broken by later drift
    row = next(r for r in grid.rows if r.employee_id == "G1001")
    assert (row.designation_en, row.rank_order, row.designation_id) == ("Security Guard", 15, None)
    assert next(r for r in grid.rows if r.employee_id == "G1002").nationality_en == "U.A.E"


def test_a_gap_sealed_into_the_month_is_still_reported(db_session, guards):
    """The seal's preflight is the frozen row, not an empty list."""
    svc.close_month(db_session, 2026, 7)
    # Only a seal from before the checks could hold these gaps; the seal refuses them now.
    sealed = {row.employee_id: row for row in db_session.query(TimesheetSnapshotRow).all()}
    sealed["G1001"].designation_en = sealed["G1001"].designation_ar = None
    sealed["G1002"].nationality_en = None
    db_session.commit()

    grid = svc.build_month(db_session, 2026, 7)
    assert {(i.employee_id, i.kind) for i in grid.blocking} == {
        ("G1001", "no_designation"),
        ("G1002", "no_nationality"),
    }


def test_a_blocked_month_is_never_sealed(db_session, guards):
    db_session.get(Employee, "G2000").nationality = "غير معروف"
    db_session.commit()

    with pytest.raises(ValidationFailedError, match="drivers") as refused:
        svc.close_month(db_session, 2026, 7)

    assert refused.value.code == "TIMESHEET_BLOCKED"
    assert svc.build_month(db_session, 2026, 7).closed_at is None
    assert db_session.query(TimesheetSnapshotRow).count() == 0


@pytest.fixture()
def editor_and_closer(tmp_path):
    """Two connections to one WAL database file; the closer never waits for a lock."""
    url = f"sqlite:///{tmp_path / 'timesheet.db'}"
    editor_engine = create_engine(url)
    attach_sqlite_pragmas(editor_engine)
    Base.metadata.create_all(editor_engine)
    closer_engine = create_engine(url)
    attach_sqlite_pragmas(closer_engine)

    @event.listens_for(closer_engine, "connect")
    def _fail_fast(dbapi_connection, _record):
        dbapi_connection.execute("PRAGMA busy_timeout=0")

    with (
        Session(editor_engine, autoflush=False, expire_on_commit=False) as editor,
        Session(closer_engine, autoflush=False, expire_on_commit=False) as closer,
    ):
        svc.seed_designations(editor)
        for employee_id in ("G1001", "G1002"):
            _guard(editor, employee_id)
        editor.commit()
        yield editor, closer
    editor_engine.dispose()
    closer_engine.dispose()


def test_the_seal_rereads_rows_the_closing_session_already_holds(editor_and_closer):
    editor, closer = editor_and_closer
    held = closer.get(Employee, "G1002")  # cached by the closer before the edit
    assert held.nationality == "الإمارات"
    editor.get(Employee, "G1002").nationality = "غير معروف"
    editor.commit()

    with pytest.raises(ValidationFailedError) as refused:
        svc.close_month(closer, 2026, 7)

    assert refused.value.code == "TIMESHEET_BLOCKED"
    assert closer.query(TimesheetSnapshotRow).count() == 0


_COMMITS_MID_READ = {
    # A reopen between reading ``closed_at`` and the frozen rows empties the seal.
    "reopen": (True, "_sealed_rows", lambda db: svc.reopen_month(db, 2026, 7)),
    # A post count moved after the main sheet is read reaches only the drivers sheet.
    "post_count": (False, "_live_rows", lambda db: svc.set_post_count(db, 2026, 7, 1)),
}


@pytest.mark.parametrize("commit", list(_COMMITS_MID_READ))
def test_both_sheets_come_from_one_snapshot_while_another_session_commits(
    editor_and_closer, monkeypatch, commit
):
    editor, closer = editor_and_closer
    sealed, read_step, apply = _COMMITS_MID_READ[commit]
    if sealed:
        svc.close_month(closer, 2026, 7)
    before = svc.build_sheets(closer, 2026, 7)
    step = getattr(svc, read_step)
    committed: list[bool] = []

    def commit_once_then_read(*args, **kwargs):
        if not committed:
            apply(editor)
            committed.append(True)
        return step(*args, **kwargs)

    monkeypatch.setattr(svc, read_step, commit_once_then_read)
    during = svc.build_sheets(closer, 2026, 7)
    monkeypatch.undo()

    assert committed
    assert during == before
    assert svc.build_sheets(closer, 2026, 7) != before  # the commit itself landed


def test_one_sheet_is_read_from_one_snapshot_while_a_reopen_commits(editor_and_closer, monkeypatch):
    editor, closer = editor_and_closer
    svc.close_month(closer, 2026, 7)
    sealed = svc.build_month(closer, 2026, 7)
    read_sealed_rows = svc._sealed_rows
    reopened: list[bool] = []

    def reopen_then_read(*args, **kwargs):
        if not reopened:
            svc.reopen_month(editor, 2026, 7)
            reopened.append(True)
        return read_sealed_rows(*args, **kwargs)

    monkeypatch.setattr(svc, "_sealed_rows", reopen_then_read)

    assert svc.build_month(closer, 2026, 7) == sealed
    assert reopened
    assert svc.build_month(closer, 2026, 7).closed_at is None  # the reopen landed


@pytest.mark.parametrize("in_savepoint", [False, True])
def test_a_read_inside_a_callers_transaction_leaves_it_to_the_caller(
    editor_and_closer, in_savepoint
):
    editor, closer = editor_and_closer
    with closer.begin() as caller:
        with closer.begin_nested() if in_savepoint else nullcontext():
            grid = svc.build_month(closer, 2026, 7)
        assert [row.employee_id for row in grid.rows] == ["G1001", "G1002"]
        assert closer.execute(text("SELECT 42")).scalar_one() == 42
        closer.add(TimesheetStartAck(year=2026, month=7, employee_id="G1001"))
        closer.flush()
        assert caller.is_active and closer.get_transaction() is caller
        assert editor.query(TimesheetStartAck).count() == 0  # not committed under the caller
    assert editor.query(TimesheetStartAck).count() == 1  # the caller's own commit


def _supervise_g1001(db):
    supervisor = db.query(TimesheetDesignation).filter_by(name_en="Security Supervisor").one()
    svc.set_roster_assignments(
        db,
        2026,
        7,
        [TimesheetRosterAssignmentWrite(employee_id="G1001", designation_id=supervisor.id)],
        actor_id=None,
    )


_PROTECTED_EDITS = {
    "cell": (
        lambda db: svc.set_cell(db, 2026, 7, "G1001", 5, "X"),
        lambda grid: next(r for r in grid.rows if r.employee_id == "G1001").codes[4] == "X",
    ),
    "post_count": (
        lambda db: svc.set_post_count(db, 2026, 7, 1),
        lambda grid: [r.stat_block for r in grid.rows] == [1, 2],
    ),
    "roster": (
        _supervise_g1001,
        lambda grid: (
            next(r for r in grid.rows if r.employee_id == "G1001").designation_en
            == "Security Supervisor"
        ),
    ),
}


@pytest.mark.parametrize("edit", list(_PROTECTED_EDITS))
def test_a_seal_cannot_land_between_an_edits_open_check_and_its_write(
    editor_and_closer, monkeypatch, edit
):
    editor, closer = editor_and_closer
    apply, sealed_with_edit = _PROTECTED_EDITS[edit]
    require_open = svc._require_open
    refused: list[OperationalError] = []

    def open_check_then_close(db, year, month):
        require_open(db, year, month)
        try:
            svc.close_month(closer, year, month)
        except OperationalError as exc:
            closer.rollback()
            refused.append(exc)

    monkeypatch.setattr(svc, "_require_open", open_check_then_close)
    apply(editor)

    assert len(refused) == 1 and "locked" in str(refused[0])
    svc.close_month(closer, 2026, 7)
    assert sealed_with_edit(svc.build_month(closer, 2026, 7))


def test_the_seal_carries_the_closing_user_and_reopening_clears_it(db_session, guards):
    user = make_user(db_session, role="operator", email="op@test.ae")
    user.display_name = "Op One"
    db_session.commit()

    svc.close_month(db_session, 2026, 7, user_id=user.id)
    grid = svc.build_month(db_session, 2026, 7)
    assert grid.closed_by == "Op One"

    svc.reopen_month(db_session, 2026, 7, user_id=user.id)
    grid = svc.build_month(db_session, 2026, 7)
    assert (grid.closed_at, grid.closed_by) == (None, None)
    assert db_session.query(TimesheetSnapshotRow).count() == 0


def test_a_certificate_may_still_be_filed_against_a_closed_month(db_session, guards):
    """The absence row is the employee's record; the sheet is protected by the seal."""
    svc.set_post_count(db_session, 2026, 7, 2)  # room below the line for the AB
    svc.set_cell(db_session, 2026, 7, "G1001", 14, "AB")
    svc.close_month(db_session, 2026, 7)

    assert absence_service.delete_absences_covered_by(
        db_session, "G1001", date(2026, 7, 1), date(2026, 7, 31)
    ) == [date(2026, 7, 14)]
    assert db_session.query(Absence).count() == 0
    assert _row(db_session, 2026, 7, "G1001").codes[13] == CODE_ABSENT  # still sealed


# --- the loads are batched, not per row -------------------------------------


def test_build_month_does_not_query_once_per_row(db_session, guards, count_queries):
    """275 rows must not become 1,100 round trips, including status history."""
    svc.set_post_count(db_session, 2026, 7, 1)  # everyone but row 1 falls into block 2
    with count_queries() as small:
        svc.build_month(db_session, 2026, 7)

    for n in range(30):
        employee_id = f"G60{n:02d}"
        _guard(db_session, employee_id)
    db_session.commit()

    with count_queries() as large:
        grid = svc.build_month(db_session, 2026, 7)

    assert len(grid.rows) == 33
    assert grid.rows[-1].stat_block == 2  # the whole-sheet statistics really ran
    assert large.count == small.count
    # 14 batched reads (one for the latest departures from Loaned) and the BEGIN
    # that keeps them on one snapshot.
    assert large.count <= 15


# --- fix round 1: the three writers agree, and the seal's two halves ---------


def test_an_acknowledgement_records_the_actor_when_one_is_supplied(db_session):
    """Rule 15 names ``acked_by``; the four-argument call must still work."""
    _guard(db_session, "G8401", doj=date(2026, 7, 12))
    _guard(db_session, "G8402", doj=date(2026, 7, 12))
    user = make_user(db_session, role="operator", email="ack@test.ae")

    svc.acknowledge_start(db_session, 2026, 7, "G8401", user_id=user.id)
    svc.acknowledge_start(db_session, 2026, 7, "G8402")  # the mandated signature

    acks = {a.employee_id: a for a in db_session.query(TimesheetStartAck).all()}
    assert acks["G8401"].acked_by == user.id
    assert acks["G8402"].acked_by is None
    assert acks["G8401"].acked_at is not None
    assert _row(db_session, 2026, 7, "G8401").start_confirmed is True
    assert _row(db_session, 2026, 7, "G8402").start_confirmed is True


def test_a_closed_month_refuses_a_post_count_change(db_session, guards):
    """post_count would disagree with the frozen stat_block."""
    svc.set_post_count(db_session, 2026, 7, 2)
    svc.close_month(db_session, 2026, 7)

    with pytest.raises(ConflictError, match="closed"):
        svc.set_post_count(db_session, 2026, 7, 200)
    assert svc.build_month(db_session, 2026, 7).post_count == 2
    assert _row(db_session, 2026, 7, "G1002").stat_block == 2


def test_every_writer_refuses_an_employee_who_does_not_exist(db_session, guards):
    from app.api.errors import NotFoundError

    with pytest.raises(NotFoundError):
        svc.set_cell(db_session, 2026, 7, "GHOST", 3, "AB")
    with pytest.raises(NotFoundError):
        svc.acknowledge_start(db_session, 2026, 7, "GHOST")
    assert db_session.query(TimesheetStartAck).count() == 0


def test_a_closed_month_still_reports_live_warnings(db_session, guards):
    """Warnings are display-only, so the seal does not silence them (rule 9)."""
    svc.close_month(db_session, 2026, 7)
    assert svc.build_month(db_session, 2026, 7).warnings == []

    db_session.get(Employee, "G1001").doj = None  # no_doj, after the seal
    _add_assignment(db_session, "G1001", None, date(2026, 8, 1))  # not effective in July
    db_session.commit()

    grid = svc.build_month(db_session, 2026, 7)
    assert [(i.employee_id, i.kind) for i in grid.warnings] == [("G1001", "no_doj")]
    assert grid.blocking == []  # ...while blocking still comes from the frozen row
    assert next(r for r in grid.rows if r.employee_id == "G1001").designation_en == "Security Guard"
