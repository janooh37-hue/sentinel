"""Daily expiry reminder thresholds, counts-only copy and failure honesty."""

from __future__ import annotations

import contextlib
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.models import Employee, ExpiryFollowup, UserPermission
from app.services import expiry_reminder_service, scheduler_service
from app.services.push_service import PushOutcome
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

    def fake_deliver(
        _db: Session,
        user_id: int,
        messages: dict[str, tuple[str, str]],
        url: str,
        **_kwargs: Any,
    ) -> PushOutcome:
        pushes.append({"user_id": user_id, "messages": messages, "url": url})
        return PushOutcome(delivered=1)

    monkeypatch.setattr(expiry_reminder_service.push_service, "deliver_to_user", fake_deliver)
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
    assert "30, 14 or 7 days left, or expiring today: 4" in messages["en"][1]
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


def test_failures_are_reported_and_a_second_run_reaches_only_those_missed(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    names = (
        "reached",
        "broke_before",
        "broke_midway",
        "refused",
        "offline",
        "unanswered",
        "no_device",
    )
    users = {name: _viewer(db_session, f"{name}@x.ae").id for name in names}
    _employee(db_session, "G1", uae=_TODAY + timedelta(days=7))
    answers: dict[int, PushOutcome | Exception] = {
        users["reached"]: PushOutcome(delivered=1, rejected=1),
        users["broke_before"]: RuntimeError("boom"),
        users["broke_midway"]: RuntimeError("boom"),
        users["refused"]: PushOutcome(rejected=1),
        users["offline"]: PushOutcome(unreachable=2),
        users["unanswered"]: PushOutcome(uncertain=1),
        users["no_device"]: PushOutcome(),
    }
    attempted: list[int] = []

    def fake_deliver(
        _db: Session, user_id: int, _messages: Any, _url: str, *, outcome: PushOutcome
    ) -> PushOutcome:
        attempted.append(user_id)
        answer = answers[user_id]
        if isinstance(answer, Exception):
            outcome.started = user_id == users["broke_midway"]
            raise answer
        return answer

    monkeypatch.setattr(expiry_reminder_service.push_service, "deliver_to_user", fake_deliver)

    first = expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)
    assert (first.sent, first.failed) == (1, 4)
    assert attempted == list(users.values())

    attempted.clear()
    answers = dict.fromkeys(users.values(), PushOutcome(delivered=1))
    second = expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)
    # The unanswered one, and the one that broke midway, may have arrived: not sent twice.
    assert attempted == [users[n] for n in ("broke_before", "refused", "offline", "no_device")]
    assert (second.sent, second.failed) == (4, 0)

    attempted.clear()
    _employee(db_session, "G2", uae=_TODAY + timedelta(days=8))
    expiry_reminder_service.send_due_reminders(db_session, today=_TODAY + timedelta(days=1))
    assert len(attempted) == 7


def test_nothing_is_sent_when_it_cannot_be_recorded(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _viewer(db_session, "viewer@x.ae")
    _employee(db_session, "G1", uae=_TODAY + timedelta(days=7))
    pushes = _capture_pushes(monkeypatch)

    def busy(*_args: Any) -> None:
        raise OperationalError("insert", {}, Exception("database is locked"))

    with monkeypatch.context() as patch:
        patch.setattr(expiry_reminder_service.push_service, "mark_sent", busy)
        result = expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)
    assert (result.sent, result.failed, pushes) == (0, 1, [])

    # The next hour reaches them, once.
    for expected in (1, 0):
        assert expiry_reminder_service.send_due_reminders(db_session, today=_TODAY).sent == expected
    assert len(pushes) == 1


def test_a_busy_database_does_not_cost_an_undelivered_person_the_day(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    _viewer(db_session, "viewer@x.ae")
    _employee(db_session, "G1", uae=_TODAY + timedelta(days=7))
    attempts: list[int] = []

    def offline(_db: Session, user_id: int, *_args: Any, **_kwargs: Any) -> PushOutcome:
        attempts.append(user_id)
        return PushOutcome(unreachable=1)

    prune = expiry_reminder_service.push_service.prune_sent
    busy = iter([True])

    def busy_once(*args: Any) -> None:
        if next(busy, False):
            raise OperationalError("delete", {}, Exception("database is locked"))
        prune(*args)

    monkeypatch.setattr(expiry_reminder_service.push_service, "deliver_to_user", offline)
    monkeypatch.setattr(expiry_reminder_service.push_service, "prune_sent", busy_once)
    for _hour in range(2):
        assert expiry_reminder_service.send_due_reminders(db_session, today=_TODAY).failed == 1
    assert len(attempts) == 2


def test_a_lock_that_outlasts_both_deletes_recovers_the_next_hour(
    db_session: Session, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    _viewer(db_session, "viewer@x.ae")
    _employee(db_session, "G1", uae=_TODAY)
    pushes = _capture_pushes(monkeypatch)

    def locked(*args: Any) -> None:
        raise OperationalError("delete", {}, Exception("database is locked"))

    with monkeypatch.context() as patch:
        patch.setattr(expiry_reminder_service.push_service, "prune_sent", locked)
        patch.setattr(
            expiry_reminder_service.push_service,
            "deliver_to_user",
            lambda *a, **kw: PushOutcome(rejected=1, started=True),
        )
        assert expiry_reminder_service.send_due_reminders(db_session, today=_TODAY).failed == 1
    for _hour in range(7):
        expiry_reminder_service.send_due_reminders(db_session, today=_TODAY)
    assert len(pushes) == 1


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
    assert cron_fields["hour"] == "9-16"
    assert cron_fields["minute"] == "20"
    assert str(trigger.timezone) == "Asia/Dubai"
