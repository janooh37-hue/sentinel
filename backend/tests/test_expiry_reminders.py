"""Daily expiry reminder thresholds, counts-only copy and failure honesty."""

from __future__ import annotations

import contextlib
from datetime import date, datetime, time, timedelta
from typing import Any

import pytest
from sqlalchemy.orm import Session

from app.db.models import Employee, ExpiryFollowup, UserPermission
from app.services import expiry_reminder_service, scheduler_service
from tests.conftest import make_user

_TODAY = date(2026, 12, 30)


def _at(day: date, hour: int = 10) -> datetime:
    return datetime.combine(day, time(hour=hour))


def _employee(
    db: Session,
    employee_id: str,
    *,
    uae: date | None = None,
    passport: date | None = None,
    name: str = "Private Employee Name",
) -> Employee:
    employee = Employee(
        id=employee_id,
        name_en=name,
        name_ar="اسم خاص",
        status="Active",
        uae_id_expiry=uae,
        passport_expiry=passport,
    )
    db.add(employee)
    db.commit()
    return employee


def _viewer(db: Session, email: str, **kwargs: Any):
    user = make_user(db, role="operator", email=email, **kwargs)
    return user


def _deny(db: Session, user_id: int, capability: str) -> None:
    db.add(UserPermission(user_id=user_id, capability=capability, effect="deny"))
    db.commit()


def _capture_pushes(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    pushes: list[dict[str, Any]] = []

    def fake_send_to_user(
        _db: Session,
        user_id: int,
        messages: dict[str, tuple[str, str]],
        url: str,
    ) -> int:
        pushes.append({"user_id": user_id, "messages": messages, "url": url})
        return 1

    monkeypatch.setattr(expiry_reminder_service.push_service, "send_to_user", fake_send_to_user)
    return pushes


def test_threshold_days_and_fourteen_day_followup_send_one_count_only_push(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    viewer = _viewer(db_session, "viewer@x.ae")
    inactive = _viewer(db_session, "inactive@x.ae", status="disabled")
    no_cap = _viewer(db_session, "no-cap@x.ae")
    _deny(db_session, no_cap.id, "expiry.view")
    for index, days in enumerate((30, 14, 7, 0)):
        _employee(
            db_session,
            f"G{index}",
            uae=_TODAY + timedelta(days=days),
            name="Private Employee Name",
        )
    _employee(db_session, "G9", passport=_TODAY + timedelta(days=31), name="Not Yet Due")
    stale_employee = _employee(
        db_session, "G14", uae=_TODAY + timedelta(days=100), name="Follow Up Person"
    )
    now = _at(_TODAY - timedelta(days=14))
    db_session.add(
        ExpiryFollowup(
            employee_id="G14",
            doc_type="uae_id",
            expiry_date=stale_employee.uae_id_expiry,
            stage="told",
            stage_since=now,
            updated_by_user_id=viewer.id,
            created_at=now,
            updated_at=now,
        )
    )
    db_session.commit()
    pushes = _capture_pushes(monkeypatch)

    result = expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)

    assert result == expiry_reminder_service.ExpiryReminderResult(
        sent=1, failed=0, documents=4, followups=1
    )
    assert [push["user_id"] for push in pushes] == [viewer.id]
    assert inactive.id != viewer.id and no_cap.id != viewer.id
    messages = pushes[0]["messages"]
    assert messages["en"][0] == "GSSG Manager"
    assert "With 30, 14, 7 or 0 days left: 4" in messages["en"][1]
    assert "Follow-ups without news for 14 days: 1" in messages["en"][1]
    assert "الباقي عليها 30 أو 14 أو 7 أيام أو تنتهي اليوم: 4" in messages["ar"][1]
    assert "المتابعات بلا جديد منذ 14 يومًا: 1" in messages["ar"][1]
    assert "Private Employee" not in messages["en"][1]
    assert "G0" not in messages["en"][1]
    assert pushes[0]["url"] == "/expiry?view=board"


def test_days_without_a_threshold_or_14_day_followup_send_nothing(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    viewer = _viewer(db_session, "viewer@x.ae")
    for index, days in enumerate((31, 29, 15, 13, 8, 6, 1, -1)):
        _employee(db_session, f"G{index}", uae=_TODAY + timedelta(days=days))
    employee = _employee(db_session, "G9", uae=_TODAY + timedelta(days=100))
    now = _at(_TODAY - timedelta(days=13))
    db_session.add(
        ExpiryFollowup(
            employee_id="G9",
            doc_type="uae_id",
            expiry_date=employee.uae_id_expiry,
            stage="with_authority",
            stage_since=now,
            updated_by_user_id=viewer.id,
            created_at=now,
            updated_at=now,
        )
    )
    db_session.commit()
    pushes = _capture_pushes(monkeypatch)

    result = expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)

    assert result == expiry_reminder_service.ExpiryReminderResult(0, 0, 0, 0)
    assert pushes == []


def test_a_failed_user_does_not_stop_the_others(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = _viewer(db_session, "first@x.ae")
    second = _viewer(db_session, "second@x.ae")
    _employee(db_session, "G1", uae=_TODAY + timedelta(days=7))
    attempted: list[int] = []

    def fake_send(_db: Session, user_id: int, _messages: Any, _url: str) -> int:
        attempted.append(user_id)
        if user_id == first.id:
            raise ConnectionError("push service unreachable")
        return 1

    monkeypatch.setattr(expiry_reminder_service.push_service, "send_to_user", fake_send)

    result = expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)

    assert result.sent == 1 and result.failed == 1
    assert attempted == [first.id, second.id]


def test_scheduler_reports_failure_and_registers_at_0920_dubai(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    @contextlib.contextmanager
    def _fake_session_local():
        yield object()

    monkeypatch.setattr(scheduler_service, "SessionLocal", _fake_session_local)
    monkeypatch.setattr(
        scheduler_service.expiry_reminder_service,
        "send_due_reminders",
        lambda _db, *, today: expiry_reminder_service.ExpiryReminderResult(
            sent=1, failed=1, documents=1, followups=0
        ),
    )
    assert scheduler_service._run_expiry_reminders() is False

    monkeypatch.setattr(
        scheduler_service.expiry_reminder_service,
        "send_due_reminders",
        lambda _db, *, today: expiry_reminder_service.ExpiryReminderResult(
            sent=1, failed=0, documents=1, followups=0
        ),
    )
    assert scheduler_service._run_expiry_reminders() is True

    jobs: list[tuple[Any, Any, dict[str, Any]]] = []

    class FakeScheduler:
        def __init__(self, **_kwargs: Any) -> None:
            self.running = False

        def start(self) -> None:
            self.running = True

        def add_listener(self, *_args: Any, **_kwargs: Any) -> None:
            pass

        def add_job(self, func: Any, *, trigger: Any, **kwargs: Any) -> None:
            jobs.append((func, trigger, kwargs))

    monkeypatch.setattr(scheduler_service, "_scheduler", None)
    monkeypatch.setattr(scheduler_service, "_disabled_in_environment", lambda: False)
    monkeypatch.setattr(scheduler_service, "BackgroundScheduler", FakeScheduler)
    monkeypatch.setattr(scheduler_service, "reschedule_email_sync", lambda: None)
    monkeypatch.setattr(scheduler_service, "reschedule_workforce_sync", lambda: None)
    scheduler_service.start()

    matches = [job for job in jobs if job[2].get("id") == "expiry_reminders"]
    assert len(matches) == 1
    func, trigger, kwargs = matches[0]
    assert func is scheduler_service._run_expiry_reminders
    assert kwargs["replace_existing"] is True
    cron_fields = {field.name: str(field) for field in trigger.fields}
    assert cron_fields["hour"] == "9"
    assert cron_fields["minute"] == "20"
    assert str(trigger.timezone) == "Asia/Dubai"
