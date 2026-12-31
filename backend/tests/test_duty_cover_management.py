"""User-visible projections of temporary cover state, letters and history."""

from datetime import UTC, datetime, time, timedelta

import pytest
from sqlalchemy.orm import Session

from app.db.models import Book, BookCategory, Employee, User
from app.db.workforce_models import DutyCover
from app.services import perm_service
from tests import test_duty_cover_lifecycle as lifecycle
from tests.test_duty_cover_lifecycle import (
    _BASE,
    _MANAGE,
    _PEOPLE,
    _client,
    _Clock,
    _cover,
    _crew,
    _duty,
    _employee,
    _scoped_user,
)

admin = lifecycle.admin
cover_clock = lifecycle.cover_clock


def _stamp(value: datetime) -> str:
    return value.replace(tzinfo=UTC).isoformat().replace("+00:00", "Z")


def _seed(
    db: Session,
    employee: Employee,
    end: datetime,
    *,
    to: str = "Away",
    cancelled: datetime | None = None,
) -> DutyCover:
    cover = DutyCover(
        employee_id=employee.id,
        home_unit=employee.duty_unit,
        to_unit=to,
        mode="replacement",
        whole_days=False,
        starts_at=end - timedelta(hours=1),
        requested_end_at=end,
        ends_at=end,
        cancelled_at=cancelled,
    )
    db.add(cover)
    db.flush()
    return cover


def test_ended_window_uses_cancellation_or_end_with_stable_ties(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G1")
    now = cover_clock.now
    first, boundary, recent, at_end = [
        _seed(api_db, employee, now - timedelta(days=days)) for days in (91, 90, 89, 0)
    ]
    tied = _seed(api_db, _employee(api_db, "G2"), recent.ends_at)
    cancelled = _seed(
        api_db, employee, now + timedelta(days=30), cancelled=now - timedelta(days=10)
    )
    _seed(api_db, employee, now + timedelta(days=35), cancelled=first.ends_at)
    active = _seed(api_db, employee, now + timedelta(minutes=20))
    upcoming = _seed(api_db, employee, now + timedelta(days=1))
    api_db.commit()
    client = _client(admin)
    rows = client.get(_BASE, params={"state": "ended"}).json()
    assert [(r["id"], r["outcome"], r["ended_at"]) for r in rows] == [
        (at_end.id, "finished", _stamp(now)),
        (cancelled.id, "cancelled", _stamp(now - timedelta(days=10))),
        (tied.id, "finished", _stamp(tied.ends_at)),
        (recent.id, "finished", _stamp(recent.ends_at)),
        (boundary.id, "finished", _stamp(boundary.ends_at)),
    ]
    assert all(not r["can_manage"] and not r["can_issue_letter"] for r in rows)
    assert [(r["id"], r["outcome"], r["ended_at"]) for r in client.get(_BASE).json()] == [
        (active.id, None, None),
        (upcoming.id, None, None),
    ]
    assert [
        r["id"] for r in client.get(_BASE, params={"state": "ended", "employee_id": "G2"}).json()
    ] == [tied.id]


def test_history_and_mutations_share_end_state_and_crew(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G1")
    crew = _crew(api_db, admin, "Night", at=time(21))
    crew.name_ar = "الفريق الليلي"
    admin.display_name = ""
    api_db.commit()
    client = _client(admin)
    created = _cover(client.post(_BASE, json=_duty(employee.id, crew_id=crew.id)))
    cid = created["id"]
    for row in (created, client.get(_BASE).json()[0]):
        assert (row["crew_code"], row["crew_name_en"], row["crew_name_ar"]) == (
            crew.code,
            crew.name_en,
            crew.name_ar,
        )
    url = f"{_BASE}/{cid}"
    extended = client.post(f"{url}/extend", json={"ends_at": "2026-12-09T11:00:00Z"}).json()
    assert extended["crew_code"] == crew.code and extended["outcome"] is None
    events = client.get(f"{url}/events").json()
    assert [(e["kind"], e["old_ends_at"], e["new_ends_at"], e["actor_name"]) for e in events] == [
        ("created", None, created["ends_at"], admin.email),
        ("extended", created["ends_at"], extended["ends_at"], admin.email),
    ]
    assert events[0]["occurred_at"] == events[1]["occurred_at"] == _stamp(cover_clock.now)
    assert events[1]["effective_at"] == created["ends_at"]
    cover_clock.now = datetime(2026, 12, 9, 6)
    admin.display_name = "Cover supervisor"
    crew.active = False
    api_db.commit()
    returned = client.post(f"{url}/return").json()
    assert returned == client.get(_BASE, params={"state": "ended"}).json()[0]
    assert (returned["crew_name_en"], returned["crew_name_ar"]) == (crew.name_en, crew.name_ar)
    assert (
        returned["outcome"],
        returned["ended_at"],
        returned["can_manage"],
        returned["can_issue_letter"],
    ) == ("returned", _stamp(cover_clock.now), False, False)
    events = client.get(f"{url}/events").json()
    assert [e["kind"] for e in events] == ["created", "extended", "returned"]
    assert events[-1] == dict(
        kind="returned",
        occurred_at=returned["ended_at"],
        effective_at=returned["ended_at"],
        old_ends_at=extended["ends_at"],
        new_ends_at=returned["ended_at"],
        actor_name=admin.display_name,
    )


def test_history_synthesizes_only_natural_finish_at_exclusive_end(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    first = _employee(api_db, "G1")
    second = _employee(api_db, "G2")
    api_db.commit()
    client = _client(admin)
    natural, cancelled = [_cover(client.post(_BASE, json=_duty(e.id))) for e in (first, second)]
    cancelled_url = f"{_BASE}/{cancelled['id']}"
    result = client.post(f"{cancelled_url}/cancel").json()
    assert result["ended_at"] == _stamp(cover_clock.now) and result["outcome"] == "cancelled"
    assert not result["can_manage"] and not result["can_issue_letter"]
    url = f"{_BASE}/{natural['id']}/events"
    end = datetime.fromisoformat(natural["ends_at"]).replace(tzinfo=None)
    cover_clock.now = end - timedelta(microseconds=1)
    assert [e["kind"] for e in client.get(url).json()] == ["created"]
    cover_clock.now = end
    events = client.get(url).json()
    assert [e["kind"] for e in events] == ["created", "finished"]
    assert events[-1] == dict(
        kind="finished",
        occurred_at=_stamp(end),
        effective_at=_stamp(end),
        old_ends_at=None,
        new_ends_at=_stamp(end),
        actor_name=None,
    )
    assert [e["kind"] for e in client.get(f"{cancelled_url}/events").json()] == [
        "created",
        "cancelled",
    ]


def test_list_and_history_share_home_receiving_and_employee_visibility(
    api_db: Session, cover_clock: _Clock
) -> None:
    outgoing = _seed(api_db, _employee(api_db, "G1", unit="North"), cover_clock.now)
    incoming = _seed(api_db, _employee(api_db, "G2", unit="East"), cover_clock.now, to="North")
    other = _seed(api_db, _employee(api_db, "G3", unit="East"), cover_clock.now)
    viewer = _client(_scoped_user(api_db, "viewer", unit="North", caps=(_PEOPLE,)))
    manager = _client(_scoped_user(api_db, "manager", unit="North", caps=(_MANAGE,)))
    own = _client(_scoped_user(api_db, "own", unit=None, caps=(_PEOPLE,), own_employee="G2"))
    plain = _client(_scoped_user(api_db, "plain", unit="North", caps=()))
    ended = {"state": "ended"}
    assert [
        (r["id"], r["in_home_scope"], r["in_receiving_scope"])
        for r in viewer.get(_BASE, params=ended).json()
    ] == [(incoming.id, False, True), (outgoing.id, True, False)]
    assert [(r["id"], r["can_manage"]) for r in manager.get(_BASE, params=ended).json()] == [
        (outgoing.id, False)
    ]
    assert [r["id"] for r in own.get(_BASE, params=ended).json()] == [incoming.id]
    events = f"{_BASE}/{incoming.id}/events"
    assert own.get(events).status_code == viewer.get(events).status_code == 200
    assert manager.get(f"{_BASE}/{outgoing.id}/events").status_code == 200
    assert (
        manager.get(events).status_code
        == viewer.get(f"{_BASE}/{other.id}/events").status_code
        == 404
    )
    assert plain.get(events).status_code == 403


@pytest.mark.parametrize("outcome", ["finished", "returned", "cancelled"])
def test_first_letter_refused_after_cover_ends(
    api_db: Session, admin: User, cover_clock: _Clock, outcome: str
) -> None:
    employee = _employee(api_db, "G1")
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.commit()
    client = _client(admin)
    cover = _cover(client.post(_BASE, json=_duty(employee.id)))
    assert cover["can_issue_letter"]
    url = f"{_BASE}/{cover['id']}"
    if outcome == "finished":
        cover_clock.now = datetime.fromisoformat(cover["ends_at"]).replace(tzinfo=None)
    elif outcome == "returned":
        cover_clock.now = datetime.fromisoformat(cover["starts_at"]).replace(
            tzinfo=None
        ) + timedelta(minutes=1)
        assert client.post(f"{url}/return").json()["outcome"] == outcome
    else:
        assert client.post(f"{url}/cancel").json()["outcome"] == outcome
    rejected = client.post(f"{url}/letter")
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "DUTY_COVER_STATE"


def test_ended_cover_returns_already_linked_letter(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    row = _seed(api_db, _employee(api_db, "G1"), cover_clock.now)
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.flush()
    book = Book(category_id="GS", ref_number="GS-123", classification_code="12/1")
    api_db.add(book)
    api_db.flush()
    row.letter_book_id = book.id
    api_db.commit()
    reopened = _client(admin).post(f"{_BASE}/{row.id}/letter")
    assert reopened.status_code == 200, reopened.text
    assert (reopened.json()["book_id"], reopened.json()["ref"]) == (book.id, book.ref_number)


def test_reading_letter_reference_is_independent_of_issuing_it(
    api_db: Session, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G1", unit="North")
    row = _seed(api_db, employee, cover_clock.now + timedelta(hours=1))
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.flush()
    book = Book(
        category_id="GS", ref_number="GS-123", classification_code="12/1", subject="General Book"
    )
    api_db.add(book)
    api_db.flush()
    row.letter_book_id = book.id
    api_db.commit()
    caps = ("books.view", "books.servicerecords.General Book", "books.category.12/1")
    viewer = _scoped_user(api_db, "viewer", unit="North", caps=(_PEOPLE, *caps))
    client = _client(viewer)
    opened = client.get(_BASE).json()[0]
    assert (opened["letter_book_id"], opened["letter_ref"], opened["can_issue_letter"]) == (
        book.id,
        book.ref_number,
        False,
    )
    cover_clock.now = row.ends_at
    ended = {"state": "ended"}
    for cap in caps:
        perm_service.set_user_override(api_db, viewer.id, cap, "deny")
        hidden = client.get(_BASE, params=ended).json()[0]
        assert (hidden["letter_book_id"], hidden["letter_ref"]) == (None, None)
        perm_service.set_user_override(api_db, viewer.id, cap, "grant")
    visible = client.get(_BASE, params=ended).json()[0]
    assert (visible["letter_book_id"], visible["letter_ref"]) == (book.id, book.ref_number)
    # A hidden category keeps other people's letters closed, never his own.
    perm_service.set_user_override(api_db, viewer.id, "books.category.12/1", "deny")
    book.created_by_user_id = viewer.id
    api_db.commit()
    own = client.get(_BASE, params=ended).json()[0]
    assert (own["letter_book_id"], own["letter_ref"]) == (book.id, book.ref_number)
    book.deleted_at = cover_clock.now
    api_db.commit()
    deleted = client.get(_BASE, params=ended).json()[0]
    assert (deleted["letter_book_id"], deleted["letter_ref"]) == (None, None)
    book.deleted_at = None
    book.voided_at = cover_clock.now
    book.void_reason = "Issued in error"
    api_db.commit()
    voided = client.get(_BASE, params=ended).json()[0]
    assert (voided["letter_book_id"], voided["letter_ref"]) == (None, None)
