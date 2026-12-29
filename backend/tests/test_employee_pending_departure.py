"""Scheduled departures keep working employees (Active or Loaned) on the roster
through their notice period, then flip on the day.

Pending departure requires a working status, pending_status and end_date.
"""

from datetime import date, timedelta

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.db.models import Employee
from app.schemas.employee import EmployeeUpdate
from app.services import employee_service


def test_pending_status_defaults_to_none(db_session):
    row = Employee(id="G9101", name_en="Pending Default", status="Active")
    db_session.add(row)
    db_session.commit()
    db_session.refresh(row)
    assert row.pending_status is None


def test_pending_status_round_trips(db_session):
    row = Employee(
        id="G9102",
        name_en="Pending Resigned",
        status="Active",
        end_date=date(2026, 8, 15),
        pending_status="Resigned",
    )
    db_session.add(row)
    db_session.commit()
    db_session.refresh(row)
    assert row.pending_status == "Resigned"
    assert row.status == "Active"
    assert row.end_date == date(2026, 8, 15)


def test_list_item_projection_exposes_the_pending_fields(db_session):
    """The widget and search badge read the LIST endpoint, not the detail one."""
    from app.schemas.employee import EmployeeListItem

    row = Employee(
        id="G9103",
        name_en="Pending Projection",
        status="Active",
        end_date=date(2026, 8, 15),
        pending_status="Resigned",
    )
    db_session.add(row)
    db_session.commit()
    item = EmployeeListItem.model_validate(row)
    assert item.pending_status == "Resigned"
    assert item.end_date == date(2026, 8, 15)


def _make(db_session, employee_id: str, **kw) -> Employee:
    kw.setdefault("status", "Active")
    row = Employee(id=employee_id, name_en=f"Emp {employee_id}", **kw)
    db_session.add(row)
    db_session.commit()
    return row


def test_future_dated_resignation_is_scheduled_not_applied(db_session):
    _make(db_session, "G9110")
    future = date.today() + timedelta(days=16)
    out = employee_service.update_employee(
        db_session, "G9110", EmployeeUpdate(status="Resigned", end_date=future)
    )
    assert out.status == "Active", "still working through the notice period"
    assert out.pending_status == "Resigned"
    assert out.end_date == future


def test_future_dated_termination_is_scheduled_too(db_session):
    _make(db_session, "G9111")
    future = date.today() + timedelta(days=3)
    out = employee_service.update_employee(
        db_session, "G9111", EmployeeUpdate(status="Terminated", end_date=future)
    )
    assert out.status == "Active"
    assert out.pending_status == "Terminated"


def test_today_dated_departure_applies_immediately(db_session):
    """Someone who walked off site today still flips now — existing behaviour."""
    _make(db_session, "G9112")
    out = employee_service.update_employee(
        db_session, "G9112", EmployeeUpdate(status="Terminated", end_date=date.today())
    )
    assert out.status == "Terminated"
    assert out.pending_status is None


def test_past_dated_departure_applies_immediately(db_session):
    _make(db_session, "G9113")
    past = date.today() - timedelta(days=5)
    out = employee_service.update_employee(
        db_session, "G9113", EmployeeUpdate(status="Resigned", end_date=past)
    )
    assert out.status == "Resigned"
    assert out.pending_status is None


def test_reactivating_cancels_a_pending_departure(db_session):
    """A genuine reactivation from StatusDialog. NOT the widget's Cancel patch —
    that sends `{end_date: null}` alone (see the test below)."""
    _make(
        db_session,
        "G9114",
        end_date=date.today() + timedelta(days=10),
        pending_status="Resigned",
    )
    out = employee_service.update_employee(
        db_session, "G9114", EmployeeUpdate(status="Active", end_date=None)
    )
    assert out.status == "Active"
    assert out.pending_status is None
    assert out.end_date is None


def test_clearing_only_the_end_date_cancels_too(db_session):
    _make(
        db_session,
        "G9115",
        end_date=date.today() + timedelta(days=10),
        pending_status="Terminated",
    )
    out = employee_service.update_employee(db_session, "G9115", EmployeeUpdate(end_date=None))
    assert out.pending_status is None


def test_unrelated_patch_preserves_the_pending_departure(db_session):
    """Editing a department must not silently cancel a scheduled departure."""
    future = date.today() + timedelta(days=10)
    _make(db_session, "G9116", end_date=future, pending_status="Resigned")
    out = employee_service.update_employee(
        db_session, "G9116", EmployeeUpdate(department="Operations")
    )
    assert out.pending_status == "Resigned"
    assert out.end_date == future


def test_full_form_edit_preserves_the_pending_departure(db_session):
    """The EmployeeForm shape — every field resubmitted, status unchanged.

    EmployeeForm always emits `status` and `end_date`, and EmployeeDetailPage
    spreads the whole form into the PATCH. So an admin fixing a phone number
    sends status='Active' on an employee who is *already* Active. That is not a
    reactivation and must not cancel a departure nobody touched — the bug this
    guards is silent: no error, the badge and widget just stop showing it.
    """
    future = date.today() + timedelta(days=10)
    _make(db_session, "G9130", end_date=future, pending_status="Resigned")
    out = employee_service.update_employee(
        db_session,
        "G9130",
        EmployeeUpdate(status="Active", end_date=future, department="Operations"),
    )
    assert out.pending_status == "Resigned", "unchanged status is not a reactivation"
    assert out.end_date == future
    assert out.status == "Active"


def test_cancel_payload_refuses_an_already_departed_employee(db_session):
    """The widget's Cancel can race the flip job; a departed row must refuse.

    `{end_date: None}` is only meaningful while the employee is still Active.
    On a row the flip has already applied it must raise, not silently
    resurrect them with their end date wiped.
    """
    _make(
        db_session,
        "G9131",
        status="Resigned",
        end_date=date.today() - timedelta(days=1),
        pending_status=None,
    )
    with pytest.raises(ValidationFailedError) as exc:
        employee_service.update_employee(db_session, "G9131", EmployeeUpdate(end_date=None))
    assert exc.value.code == "EMPLOYEE_INVALID_STATUS_END_DATE"
    row = employee_service.get_employee(db_session, "G9131")
    assert row.status == "Resigned", "row untouched"
    assert row.end_date is not None


def test_moving_the_date_reschedules_without_losing_the_target(db_session):
    _make(
        db_session,
        "G9117",
        end_date=date.today() + timedelta(days=10),
        pending_status="Resigned",
    )
    later = date.today() + timedelta(days=20)
    out = employee_service.update_employee(db_session, "G9117", EmployeeUpdate(end_date=later))
    assert out.pending_status == "Resigned"
    assert out.end_date == later


def test_non_active_without_end_date_still_rejected(db_session):
    """The existing invariant must survive: no end date, no departure."""
    import pytest

    from app.api.errors import ValidationFailedError

    _make(db_session, "G9118")
    with pytest.raises(ValidationFailedError):
        employee_service.update_employee(db_session, "G9118", EmployeeUpdate(status="Resigned"))


def test_immediate_departure_clears_a_stale_pending_marker(db_session):
    """An immediate departure supersedes an earlier scheduled one — the
    marker must not outlive it, or a now-Terminated employee could keep
    showing a stale 'Resigned' badge from before."""
    _make(
        db_session,
        "G9119",
        end_date=date.today() + timedelta(days=10),
        pending_status="Resigned",
    )
    out = employee_service.update_employee(
        db_session, "G9119", EmployeeUpdate(status="Terminated", end_date=date.today())
    )
    assert out.status == "Terminated"
    assert out.end_date == date.today()
    assert out.pending_status is None


def test_flip_applies_a_due_departure(db_session):
    due = date.today()
    _make(db_session, "G9300", end_date=due, pending_status="Resigned")
    flipped = employee_service.apply_due_departures(db_session)
    assert [e.id for e in flipped] == ["G9300"]
    row = db_session.get(Employee, "G9300")
    assert row.status == "Resigned"
    assert row.pending_status is None
    assert row.end_date == due, "end_date is already correct — never rewritten"


def test_flip_applies_an_overdue_departure(db_session):
    """A missed run (deploy, restart, box off) is caught up on the next run."""
    _make(
        db_session, "G9301", end_date=date.today() - timedelta(days=3), pending_status="Terminated"
    )
    employee_service.apply_due_departures(db_session)
    assert db_session.get(Employee, "G9301").status == "Terminated"


def test_flip_leaves_a_future_departure_alone(db_session):
    _make(db_session, "G9302", end_date=date.today() + timedelta(days=1), pending_status="Resigned")
    assert employee_service.apply_due_departures(db_session) == []
    row = db_session.get(Employee, "G9302")
    assert row.status == "Active"
    assert row.pending_status == "Resigned"


def test_flip_is_idempotent(db_session):
    _make(db_session, "G9303", end_date=date.today(), pending_status="Resigned")
    assert len(employee_service.apply_due_departures(db_session)) == 1
    assert employee_service.apply_due_departures(db_session) == [], "second run same day"


def test_flip_ignores_rows_without_a_pending_status(db_session):
    """The 280 live Active employees and the 21 already-departed must not move."""
    _make(db_session, "G9304")
    _make(db_session, "G9305", status="Resigned", end_date=date(2026, 1, 31))
    assert employee_service.apply_due_departures(db_session) == []
    assert db_session.get(Employee, "G9304").status == "Active"


def test_flip_ignores_a_junk_pending_status(db_session):
    """pending_status is free text on SQLite; junk must never reach `status`."""
    _make(db_session, "G9306", end_date=date.today(), pending_status="Banana")
    assert employee_service.apply_due_departures(db_session) == []
    row = db_session.get(Employee, "G9306")
    assert row.status == "Active"
    assert row.pending_status == "Banana", "junk is left in place, not silently cleared"


def test_flip_ignores_a_pending_row_with_no_end_date(db_session):
    _make(db_session, "G9307", pending_status="Resigned")
    assert employee_service.apply_due_departures(db_session) == []


def test_flip_honours_an_injected_today(db_session):
    future = date.today() + timedelta(days=5)
    _make(db_session, "G9308", end_date=future, pending_status="Resigned")
    flipped = employee_service.apply_due_departures(db_session, today=future)
    assert [e.id for e in flipped] == ["G9308"]


@pytest.mark.parametrize("status", ["Active", "Loaned"])
def test_pending_filter_returns_only_scheduled_departures(db_session, status):
    _make(db_session, "G9500", status=status)  # working, no departure
    _make(db_session, "G9501", status="Resigned", end_date=date(2026, 1, 31))  # departed
    _make(
        db_session,
        "G9502",
        status=status,
        end_date=date.today() + timedelta(days=10),
        pending_status="Resigned",
    )
    rows, total = employee_service.list_employees(db_session, pending=True)
    assert [r.id for r in rows] == ["G9502"]
    assert total == 1


def test_pending_filter_orders_soonest_first(db_session):
    _make(
        db_session, "G9510", end_date=date.today() + timedelta(days=30), pending_status="Resigned"
    )
    _make(
        db_session, "G9511", end_date=date.today() + timedelta(days=2), pending_status="Terminated"
    )
    _make(db_session, "G9512", end_date=date.today() + timedelta(days=9), pending_status="Resigned")
    rows, _ = employee_service.list_employees(db_session, pending=True)
    assert [r.id for r in rows] == ["G9511", "G9512", "G9510"]


def test_pending_false_does_not_filter(db_session):
    """Omitting the flag must not change the existing list behaviour."""
    _make(db_session, "G9520")
    rows, total = employee_service.list_employees(db_session)
    assert total >= 1
    assert any(r.id == "G9520" for r in rows)


def test_stale_seen_at_is_refused_before_any_write(db_session):
    from app.api.errors import ConflictError

    row = _make(db_session, "G9140", contact="0501111111")
    stale = row.updated_at
    changed = employee_service.update_employee(
        db_session, "G9140", EmployeeUpdate(contact="0502222222")
    )
    assert changed.updated_at > stale
    with pytest.raises(ConflictError) as exc:
        employee_service.update_employee(
            db_session,
            "G9140",
            EmployeeUpdate(contact="0503333333", seen_at=stale),
        )
    assert exc.value.code == "EMPLOYEE_CHANGED"
    db_session.refresh(row)
    assert row.contact == "0502222222"


def test_only_one_of_two_simultaneous_saves_of_the_same_version_wins(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from app.api.errors import ConflictError
    from app.db.models import Base
    from app.db.session import attach_sqlite_pragmas

    engine = create_engine(f"sqlite:///{tmp_path / 'race.db'}")
    attach_sqlite_pragmas(engine)
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        seen = _make(db, "G9143", contact="0501111111").updated_at
    both_have_read = Barrier(2)

    def save(contact: str) -> str:
        with Session(engine) as db:
            # Each request already holds the version both people saw.
            held = employee_service.get_employee(db, "G9143")
            both_have_read.wait(timeout=10)
            try:
                employee_service.update_employee(
                    db, "G9143", EmployeeUpdate(contact=contact, seen_at=seen)
                )
            except ConflictError as error:
                return error.code
            return held.contact or ""

    with ThreadPoolExecutor(2) as pool:
        results = set(pool.map(save, ["0502222222", "0503333333"]))

    assert "EMPLOYEE_CHANGED" in results
    (saved,) = results - {"EMPLOYEE_CHANGED"}
    with Session(engine) as db:
        assert employee_service.get_employee(db, "G9143").contact == saved
    engine.dispose()


def test_matching_seen_at_is_accepted_and_not_stored(db_session):
    row = _make(db_session, "G9141", contact="0501111111")
    out = employee_service.update_employee(
        db_session,
        "G9141",
        EmployeeUpdate(contact="0502222222", seen_at=row.updated_at),
    )
    assert out.contact == "0502222222"
    assert "seen_at" not in out.__dict__


def test_contact_only_patch_preserves_departed_scheduled_and_mrz_state(db_session):
    future = date.today() + timedelta(days=10)
    _make(
        db_session,
        "G9142",
        contact="0501111111",
        end_date=future,
        pending_status="Resigned",
        passport_no="P1234567",
        passport_no_source="mrz",
    )
    out = employee_service.update_employee(
        db_session, "G9142", EmployeeUpdate(contact="0502222222")
    )
    assert out.status == "Active"
    assert out.end_date == future
    assert out.pending_status == "Resigned"
    assert out.passport_no == "P1234567"
    assert out.passport_no_source == "mrz"

    _make(
        db_session,
        "G9143",
        status="Resigned",
        end_date=date.today() - timedelta(days=1),
        contact="0501111111",
        passport_no="P7654321",
        passport_no_source="mrz",
    )
    out = employee_service.update_employee(
        db_session, "G9143", EmployeeUpdate(contact="0502222222")
    )
    assert out.status == "Resigned"
    assert out.pending_status is None
    assert out.passport_no_source == "mrz"
