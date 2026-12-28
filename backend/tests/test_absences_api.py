"""Employee-record absence endpoints: range add, list, delete, capability gates.

Mirrors the violations pattern: employee-scoped routes in the employees router,
recorded with ``leaves.view`` / ``leaves.edit`` because an absence is recorded
the same way a sick leave is — a fact on the employee's record.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db import session as session_mod
from app.db.models import Absence, Base, Employee, Leave, User, UserPermission, UserWorkforceScope
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import perm_service
from app.services.workforce_scope_service import resolve_workforce_scope

_EVERYONE = {"scope_kind": "organization"}


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    db_file = tmp_path / "absences.db"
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
    db.add(Employee(id="G1001", name_en="TEST GUARD", name_ar="حارس", doj=date(2020, 1, 1)))
    db.commit()
    try:
        yield db
    finally:
        db.close()


@pytest.fixture()
def db_session(api_db) -> Session:
    return api_db


def _client_for(
    api_db: Session, role: str, email: str, scope: dict[str, str] | None = _EVERYONE
) -> TestClient:
    user = User(email=email, password_hash="x", role=role, status="active")
    api_db.add(user)
    api_db.commit()
    api_db.refresh(user)
    if scope:
        api_db.add(UserWorkforceScope(user_id=user.id, created_by_user_id=user.id, **scope))
        api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app, raise_server_exceptions=True)
    client.user_id = user.id  # type: ignore[attr-defined]
    return client


@pytest.fixture()
def client(api_db) -> TestClient:
    """A manager: ``leaves.view`` + ``leaves.edit``."""
    return _client_for(api_db, "manager", "mgr@x.ae")


@pytest.fixture()
def viewer_client(api_db) -> TestClient:
    """An operator: ``leaves.view`` only — can see absences, cannot mark them."""
    return _client_for(api_db, "operator", "ops@x.ae")


def test_post_creates_one_row_per_day(client, db_session):
    response = client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-11", "note": "no call"},
    )
    assert response.status_code == 201
    body = response.json()
    assert [row["date"] for row in body["created"]] == ["2026-07-09", "2026-07-10", "2026-07-11"]
    assert body["skipped_off_roster"] == []
    assert all(row["note"] == "no call" for row in body["created"])
    rows = db_session.query(Absence).all()
    assert len(rows) == 3
    assert {row.created_by for row in rows} == {client.user_id}


def test_post_skips_and_reports_off_roster_days(client, api_db):
    emp = api_db.get(Employee, "G1001")
    emp.doj = date(2026, 7, 10)
    api_db.commit()

    response = client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-08", "end_date": "2026-07-11"},
    )

    assert response.status_code == 201
    body = response.json()
    assert [row["date"] for row in body["created"]] == ["2026-07-10", "2026-07-11"]
    assert body["skipped_off_roster"] == ["2026-07-08", "2026-07-09"]


def test_post_reports_days_on_leave(client, db_session):
    db_session.add(
        Leave(
            employee_id="G1001",
            leave_type="Sick Leave",
            start_date=date(2026, 7, 10),
            end_date=date(2026, 7, 10),
            days=1,
            status="Approved",
        )
    )
    db_session.commit()

    response = client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-11"},
    )

    assert response.status_code == 201
    body = response.json()
    assert [row["date"] for row in body["created"]] == ["2026-07-09", "2026-07-11"]
    assert body["skipped_on_leave"] == ["2026-07-10"]
    assert body["skipped_off_roster"] == []


def test_post_is_idempotent_per_day(client, db_session):
    payload = {"start_date": "2026-07-09", "end_date": "2026-07-10"}
    first = client.post("/api/v1/employees/G1001/absences", json=payload)
    second = client.post("/api/v1/employees/G1001/absences", json=payload)

    assert first.status_code == 201
    assert second.status_code == 201
    assert second.json()["created"] == []
    assert db_session.query(Absence).count() == 2


def test_post_rejects_an_inverted_range(client):
    response = client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-11", "end_date": "2026-07-09"},
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "ABSENCE_RANGE_INVERTED"


def test_post_unknown_employee_is_a_service_404(client):
    response = client.post(
        "/api/v1/employees/G9999/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-09"},
    )
    assert response.status_code == 404
    # The service's code, not Starlette's HTTP_404: a bare status assertion
    # passes against a route that does not exist at all.
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"


def test_get_lists_newest_first(client):
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-10"},
    )
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-06-01", "end_date": "2026-06-01"},
    )

    response = client.get("/api/v1/employees/G1001/absences")

    assert response.status_code == 200
    assert [row["date"] for row in response.json()] == ["2026-07-10", "2026-07-09", "2026-06-01"]


def test_get_unknown_employee_is_a_service_404(client):
    response = client.get("/api/v1/employees/G9999/absences")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"


def test_delete_range_unmarks_the_episode(client, db_session):
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-11"},
    )

    response = client.delete(
        "/api/v1/employees/G1001/absences",
        params={"start_date": "2026-07-09", "end_date": "2026-07-11"},
    )

    assert response.status_code == 204
    assert db_session.query(Absence).count() == 0


def test_delete_range_rejects_an_inverted_range(client):
    response = client.delete(
        "/api/v1/employees/G1001/absences",
        params={"start_date": "2026-07-11", "end_date": "2026-07-09"},
    )

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "ABSENCE_RANGE_INVERTED"


def test_put_episode_redraws_the_row(client, db_session):
    db_session.add_all(
        Absence(employee_id="G1001", date=date(2026, 7, day), note="a") for day in (9, 10, 11)
    )
    db_session.commit()

    response = client.put(
        "/api/v1/employees/G1001/absences/episodes",
        json={
            "start_date": "2026-07-09",
            "end_date": "2026-07-11",
            "new_start_date": "2026-07-10",
            "new_end_date": "2026-07-12",
            "note": "b",
        },
    )

    assert response.status_code == 200
    assert [row["date"] for row in response.json()["created"]] == [
        "2026-07-10",
        "2026-07-11",
        "2026-07-12",
    ]
    rows = db_session.query(Absence).order_by(Absence.date).all()
    assert [row.date for row in rows] == [
        date(2026, 7, 10),
        date(2026, 7, 11),
        date(2026, 7, 12),
    ]
    assert [row.note for row in rows] == ["b", "b", "b"]
    assert {row.created_by for row in rows} == {client.user_id}


def test_get_episodes_merges_touching_days_and_stamps_the_employee(client):
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-10", "note": "no call"},
    )
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-12", "end_date": "2026-07-12"},
    )

    response = client.get("/api/v1/employees/G1001/absences/episodes")

    assert response.status_code == 200
    body = response.json()
    assert body["employee_id"] == "G1001"
    assert body["employee_name_en"]
    episodes = body["episodes"]
    assert [(e["start_date"], e["end_date"], e["days"]) for e in episodes] == [
        ("2026-07-09", "2026-07-10", 2),
        ("2026-07-12", "2026-07-12", 1),
    ]
    assert episodes[0]["notes"] == "no call"
    assert episodes[1]["notes"] is None


def test_get_episodes_unknown_employee_is_a_service_404(client):
    response = client.get("/api/v1/employees/G9999/absences/episodes")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"


def test_get_register_lists_every_employee_newest_first(client, db_session):
    employee = db_session.get(Employee, "G1001")
    assert employee is not None
    employee.duty_unit = "السرية الأولى"
    db_session.add(
        Employee(
            id="G1002",
            name_en="OTHER",
            name_ar="آخر",
            doj=date(2020, 1, 1),
        )
    )
    db_session.commit()
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-01", "end_date": "2026-07-02"},
    )
    client.post(
        "/api/v1/employees/G1002/absences",
        json={"start_date": "2026-07-10", "end_date": "2026-07-10"},
    )

    response = client.get("/api/v1/absences/episodes")

    assert response.status_code == 200
    rows = response.json()["rows"]
    assert rows[0]["employee_id"] == "G1002"
    assert rows[1]["employee_id"] == "G1001"
    assert rows[1]["days"] == 2
    assert rows[1]["employee_name_ar"] == "حارس"
    assert rows[1]["duty_unit"] == "السرية الأولى"


def test_viewer_can_read_but_not_write(viewer_client, client):
    client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-09", "end_date": "2026-07-09"},
    )

    assert viewer_client.get("/api/v1/employees/G1001/absences").status_code == 200

    assert viewer_client.get("/api/v1/absences/episodes").status_code == 200

    denied_post = viewer_client.post(
        "/api/v1/employees/G1001/absences",
        json={"start_date": "2026-07-12", "end_date": "2026-07-12"},
    )
    assert denied_post.status_code == 403
    assert denied_post.json()["error"]["details"]["capability"] == "leaves.edit"

    denied_delete = viewer_client.delete(
        "/api/v1/employees/G1001/absences",
        params={"start_date": "2026-07-09", "end_date": "2026-07-09"},
    )
    assert denied_delete.status_code == 403
    assert denied_delete.json()["error"]["details"]["capability"] == "leaves.edit"

    denied_put = viewer_client.put(
        "/api/v1/employees/G1001/absences/episodes",
        json={
            "start_date": "2026-07-09",
            "end_date": "2026-07-09",
            "new_start_date": "2026-07-10",
            "new_end_date": "2026-07-10",
            "note": None,
        },
    )
    assert denied_put.status_code == 403
    assert denied_put.json()["error"]["details"]["capability"] == "leaves.edit"


@pytest.mark.parametrize(
    ("tier", "grant", "linked", "visible"),
    [
        # A grant narrows to the people it covers, plus the viewer's own record.
        ("scoped", {"scope_kind": "duty_unit", "duty_unit": "Gate"}, "G2003", ["G2001", "G2003"]),
        ("scoped", {"scope_kind": "department", "department": "Ops"}, None, ["G2002"]),
        ("organization", {"scope_kind": "organization"}, None, ["G2001", "G2002", "G2003"]),
        # Without a grant there is only the viewer's own record.
        ("self", None, "G2003", ["G2003"]),
        ("none", None, None, []),
    ],
)
def test_register_follows_the_viewers_workforce_tier(api_db, tier, grant, linked, visible):
    for employee_id, department, unit in (
        ("G2001", None, "Gate"),
        ("G2002", "Ops", "Tower"),
        ("G2003", "Admin", "Office"),
    ):
        api_db.add(
            Employee(
                id=employee_id,
                name_en=employee_id,
                name_ar="حارس",
                department=department,
                duty_unit=unit,
            )
        )
        api_db.flush()
        api_db.add(Absence(employee_id=employee_id, date=date(date.today().year, 7, 9)))
    viewer = _client_for(api_db, "operator", "scope@x.ae", grant)
    user = api_db.get(User, viewer.user_id)
    user.employee_id = linked
    api_db.commit()
    assert resolve_workforce_scope(api_db, user).workforce_access_tier == tier

    response = viewer.get("/api/v1/absences/episodes")

    assert response.status_code == 200
    assert sorted(row["employee_id"] for row in response.json()["rows"]) == visible
    assert response.json()["limited"] is (tier != "organization")

    # The employee file follows the same rule on every path that shows absences.
    for employee_id in ("G2001", "G2002", "G2003"):
        base = f"/api/v1/employees/{employee_id}"
        allowed = employee_id in visible
        for path in ("absences", "absences/episodes"):
            answer = viewer.get(f"{base}/{path}")
            assert answer.status_code == (200 if allowed else 403)
            if not allowed:
                assert answer.json()["error"]["code"] == "ABSENCE_OUTSIDE_SCOPE"
        detail = viewer.get(f"{base}/detail").json()
        assert len(detail["recent_absences"]) == int(allowed)
        assert detail["stats"]["absence_days"] == (1 if allowed else None)
        assert ("absence" in {i["kind"] for i in detail["recent_activity"]}) is allowed
        statement = viewer.get(f"{base}/statement/activity").json()
        assert ("absence" in {i["kind"] for i in statement["items"]}) is allowed
        assert statement["absences_withheld"] is not allowed


def test_detail_withholds_absences_when_view_denied_even_with_scope(api_db, client):
    api_db.add(Absence(employee_id="G1001", date=date(date.today().year, 7, 9), note="Private"))
    api_db.add(UserPermission(user_id=client.user_id, capability="leaves.view", effect="deny"))
    api_db.commit()

    base = "/api/v1/employees/G1001"
    assert client.get(f"{base}/absences/episodes").status_code == 403
    assert client.get(f"{base}/statement/activity").json()["absences_withheld"] is True
    response = client.get(f"{base}/detail")
    assert response.status_code == 200
    detail = response.json()
    assert detail["stats"]["absence_days"] is None
    assert detail["recent_absences"] == []
    assert all(item["kind"] != "absence" for item in detail["recent_activity"])
    assert "Private" not in response.text


@pytest.mark.parametrize("scope", [None, {"scope_kind": "duty_unit", "duty_unit": "Tower"}])
def test_absences_outside_the_scope_cannot_be_changed(api_db, scope):
    day = date(2026, 7, 9)
    api_db.add(Absence(employee_id="G1001", date=day, note="no call"))
    api_db.add(Employee(id="G2001", name_en="TOWER", name_ar="برج", duty_unit="Tower"))
    api_db.commit()
    manager = _client_for(api_db, "manager", "limited@x.ae", scope)
    span = {"start_date": "2026-07-09", "end_date": "2026-07-09"}

    def answers(employee_id: str) -> list[Any]:
        base = f"/api/v1/employees/{employee_id}/absences"
        moved = {**span, "new_start_date": "2026-07-10", "new_end_date": "2026-07-10", "note": None}
        return [
            manager.post(base, json={"start_date": "2026-07-12", "end_date": "2026-07-12"}),
            manager.put(f"{base}/episodes", json=moved),
            manager.delete(base, params=span),
        ]

    assert [r.status_code for r in answers("G1001")] == [403, 403, 403]
    row = api_db.query(Absence).filter_by(employee_id="G1001").one()
    assert (row.date, row.note) == (day, "no call")
    assert [r.status_code for r in answers("G2001")] == (
        [201, 200, 204] if scope else [403, 403, 403]
    )
