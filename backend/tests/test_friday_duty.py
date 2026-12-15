"""Weekly office duty and issued paper, using synthetic directory records only."""

from datetime import date, datetime, timedelta
from io import BytesIO

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import select

from app.api.deps import get_current_user
from app.db import models as m
from app.db.session import get_db
from app.db.workforce_models import WorkCrew, WorkCrewMembership, WorkShiftOverride
from app.main import create_app
from app.services import friday_duty_service as service
from app.services import perm_service
from app.services.workforce_access_service import organization_scope
from app.services.workforce_schedule_service import generate_occurrences
from app.services.workforce_seed_service import seed_workforce_roster
from tests.conftest import make_user

ROOT = "/api/v1/friday-duty"
FIRST = date(2026, 12, 11)
WEEK = timedelta(weeks=1)


@pytest.fixture()
def client(api_db, monkeypatch):
    monkeypatch.setattr(service, "organization_today", lambda: FIRST - timedelta(days=1))
    monkeypatch.setattr(service, "utcnow", lambda: datetime(2026, 12, 10, 6))
    admin = make_user(api_db, role="admin")
    for idx in range(6):
        api_db.add(
            m.Employee(
                id=f"G910{idx}",
                name_en=f"Employee {idx}",
                name_ar=f"موظف تجريبي {idx}",
                position_ar="مشرف",
                duty_unit="الدوام الرسمي" if idx < 5 else "السرية الأولى",
                duty_post="الصيانة",
                department="فرع العمليات والإسناد",
                status="Transferred" if idx == 4 else "Active",
            )
        )
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_current_user] = lambda: admin
    app.dependency_overrides[get_db] = lambda: api_db
    return TestClient(app)


def _week(client, day=FIRST, **options):
    response = client.get(f"{ROOT}/week", params={"day": day, **options})
    assert response.status_code == 200, response.text
    return response.json()


def _groups(client):
    week = _week(client)
    ids = [row["employee_id"] for row in week["rows"]]
    assert ids == ["G9100", "G9101", "G9102", "G9103"]
    response = client.put(
        f"{ROOT}/groups?day={FIRST}",
        json={
            "token": week["token"],
            "members": [
                {"employee_id": eid, "group": "A" if i < 2 else "B"} for i, eid in enumerate(ids)
            ],
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def _payload(week, *, finalize=True):
    return {
        "token": week["token"],
        "rows": [row["edit"] for row in week["rows"]],
        "finalize": finalize,
    }


def _save(client, week, *, finalize=True, expected=200):
    response = client.put(f"{ROOT}/week?day={week['day']}", json=_payload(week, finalize=finalize))
    assert response.status_code == expected, response.text
    return response.json()


def _statuses(week):
    return {row["employee_id"]: row["status"] for row in week["rows"]}


def test_rotation_with_cover_compensation_and_annual_leave(client, api_db):
    for eid, kind in [
        ("G9100", "Annual Leave"),
        ("G9101", "Sick Leave"),
        ("G9103", "Annual Leave"),
    ]:
        api_db.add(m.Leave(employee_id=eid, leave_type=kind, start_date=FIRST, end_date=FIRST))
    api_db.commit()
    week = _groups(client)
    assert _statuses(week) == {
        "G9100": "annual",
        "G9101": "leave",
        "G9102": "off",
        "G9103": "leave",
    }
    week["rows"][2]["edit"].update(working=True, post="الاستقبال")
    draft = _save(client, week, finalize=False)
    assert _statuses(_week(client, FIRST + WEEK))["G9102"] == "work"
    assert client.get(f"{ROOT}/export/pdf?day={FIRST}").status_code == 404
    preview = client.post(f"{ROOT}/preview?day={FIRST}", json=_payload(draft))
    assert preview.content.startswith(b"%PDF")
    issued = _save(client, draft)
    assert issued["state"] == "final" and issued["rows"][2]["cover"]
    assert api_db.get(m.Employee, "G9102").duty_post == "الصيانة"
    for n in (1, 2):
        off = _week(client, FIRST + n * WEEK)
        assert _statuses(off)["G9102"] == "rest"
        off["rows"][2]["edit"]["working"] = True
        _save(client, off, expected=422)
        api_db.rollback()
    returned = _week(client, FIRST + 2 * WEEK)
    assert returned["group"] == "A" and _statuses(returned)["G9100"] == "work"
    assert "returned" in returned["rows"][0]["changes"]
    assert returned["rows"][2]["recent_count"] == 1
    next_turn = _week(client, FIRST + 5 * WEEK)
    assert next_turn["group"] == "B" and _statuses(next_turn)["G9102"] == "work"
    sheet = load_workbook(BytesIO(client.get(f"{ROOT}/export/xlsx?day={FIRST}").content)).active
    cells = [cell for row in sheet.values for cell in row if cell]
    assert [cell for cell in cells if str(cell).startswith("G")] == ["G9102", "G9100"]
    assert cells.index("G9102") < cells.index("إجازة سنوية") < cells.index("G9100")
    assert "الاستقبال" in cells
    assert client.get(f"{ROOT}/export/pdf?day={FIRST}&revision=1").content.startswith(b"%PDF")


def test_rotation_crosses_a_fifth_friday_and_cover_ends_after_two_fridays(client):
    _groups(client)
    start = date(2027, 1, 8)
    assert _week(client, start)["group"] == "A"
    cover = _week(client, start)
    cover["rows"][2]["edit"]["working"] = True
    _save(client, cover)
    weeks = [_week(client, start + n * WEEK) for n in range(1, 5)]
    assert [w["group"] for w in weeks] == ["B", "A", "B", "A"]
    assert [_statuses(w)["G9102"] for w in weeks] == ["rest", "rest", "work", "off"]
    assert [_statuses(w)["G9103"] for w in weeks] == ["work", "off", "work", "off"]


def test_revision_does_not_change_prior_paper_or_rest_until_issued(client, api_db):
    week = _groups(client)
    week["rows"][2]["edit"]["working"] = True
    issued = _save(client, week)
    api_db.get(m.Employee, "G9100").duty_post = "التدريب"
    api_db.get(m.Employee, "G9101").duty_unit = "السرية الأولى"
    api_db.commit()
    assert _week(client, revision=1)["rows"] == issued["rows"]
    edit = _week(client, revise=True)
    assert "location" in edit["rows"][0]["changes"]
    assert edit["removed_ids"] == ["G9101"]
    next(row for row in edit["rows"] if row["employee_id"] == "G9102")["edit"]["working"] = False
    draft = _save(client, edit, finalize=False)
    assert _statuses(_week(client, FIRST + WEEK))["G9102"] == "rest"
    schedule = client.get(f"{ROOT}/overview").json()["assignments"]
    assert any(
        item["employee_id"] == "G9102"
        and item["day"] == str(FIRST)
        and item["cover"]
        and item["finalized"]
        for item in schedule
    )
    result = _save(client, draft)
    assert result["revision"] == 2 and result["rows"][0]["post"] == "التدريب"
    assert _statuses(_week(client, FIRST + WEEK))["G9102"] == "work"
    assert _week(client, revision=1)["rows"] == issued["rows"]
    assert [row["working"] for row in client.get(f"{ROOT}/history").json()] == [1, 3]


def test_unissued_revision_cannot_hide_the_live_roster_at_seven(client, api_db, monkeypatch):
    issued = _save(client, _groups(client))
    revision = _week(client, revise=True)
    revision["rows"][0]["edit"]["working"] = False
    draft = _save(client, revision, finalize=False)
    assert _week(client)["state"] == "draft"
    monkeypatch.setattr(service, "utcnow", lambda: datetime(2026, 12, 11, 3))
    current = _week(client)
    assert not current["editable"] and current["state"] == "final"
    assert current["rows"] == issued["rows"]
    assert [row["revision"] for row in client.get(f"{ROOT}/history").json()] == [1]
    _save(client, draft, expected=409)
    api_db.rollback()


def test_group_change_and_early_return_refresh_draft(client, api_db):
    week = _groups(client)
    week["rows"][2]["edit"]["working"] = True
    draft = _save(client, week, finalize=False)
    api_db.add(
        m.Leave(
            employee_id="G9102",
            leave_type="Annual Leave",
            start_date=FIRST,
            end_date=FIRST + 2 * WEEK,
        )
    )
    api_db.commit()
    _save(client, draft, expected=409)
    api_db.rollback()
    refreshed = _week(client)
    assert _statuses(refreshed)["G9102"] == "leave"
    assert refreshed["rows"][2]["edit"]["working"] is None
    leave = api_db.scalar(select(m.Leave))
    leave.status = "Completed"
    leave.return_date = FIRST + WEEK
    api_db.commit()
    assert _statuses(_week(client, FIRST + WEEK))["G9102"] == "work"
    change = client.put(
        f"{ROOT}/groups?day={FIRST}",
        json={
            "token": refreshed["token"],
            "members": [
                {"employee_id": r["employee_id"], "group": "B" if i == 0 else r["group"]}
                for i, r in enumerate(refreshed["rows"])
            ],
        },
    )
    assert change.status_code == 200 and _statuses(change.json())["G9100"] == "off"
    _save(client, refreshed, expected=409)


def test_later_publication_prevents_double_booking_compensatory_friday(client):
    _groups(client)
    _save(client, _week(client, FIRST + WEEK))
    earlier = _week(client)
    earlier["rows"][2]["edit"]["working"] = True
    _save(client, earlier, expected=409)
    assert _week(client)["state"] == "proposal"


def test_input_membership_stale_and_shift_start_guards(client, api_db, monkeypatch):
    week = _groups(client)
    assert client.get(f"{ROOT}/week").json()["day"] == str(FIRST)
    assert client.get(f"{ROOT}/week?day=2026-12-10").status_code == 422
    assert client.get(f"{ROOT}/overview?start=2026-01-01&end=2026-12-31").status_code == 422
    for eid in ("G9105", "G9100"):
        week["rows"][1]["edit"]["employee_id"] = eid
        _save(client, week, expected=422)
        api_db.rollback()
    week = _week(client)
    week["rows"].reverse()
    draft = _save(client, week, finalize=False)
    assert draft["rows"][0]["employee_id"] == "G9103"
    _save(client, week, expected=409)
    api_db.rollback()
    monkeypatch.setattr(service, "utcnow", lambda: datetime(2026, 12, 11, 3))
    _save(client, draft, expected=409)
    assert not _week(client)["editable"]


def test_recurring_shift_blocks_both_duty_and_cover_before_issuance(client, api_db):
    original = _groups(client)
    admin = api_db.scalar(select(m.User))
    scope = organization_scope()
    seed_workforce_roster(api_db, scope=scope, actor_user_id=admin.id)
    crew = api_db.scalar(select(WorkCrew).where(WorkCrew.code == "crew_1"))
    (morning,) = generate_occurrences(
        api_db,
        scope=scope,
        crew_id=crew.id,
        starts_at=datetime(2026, 12, 11, 0),
        ends_at=datetime(2026, 12, 11, 7, 30),
    )
    for employee, start, end in (
        ("G9100", morning.starts_at, None),
        ("G9101", morning.starts_at - WEEK, morning.starts_at),
        ("G9102", morning.starts_at - WEEK, None),
        ("G9103", morning.starts_at + timedelta(minutes=1), None),
    ):
        api_db.add(
            WorkCrewMembership(
                crew_id=crew.id,
                employee_id=employee,
                effective_from=start,
                effective_to=end,
                created_by_user_id=admin.id,
                updated_by_user_id=admin.id,
            )
        )
    api_db.commit()
    refreshed = _week(client)
    blocked = {r["employee_id"] for r in refreshed["rows"] if "assignment" in r["changes"]}
    assert blocked == {"G9100", "G9102"}
    assert _statuses(refreshed) == {
        "G9100": "off",
        "G9101": "work",
        "G9102": "off",
        "G9103": "off",
    }
    _save(client, original, expected=409)
    api_db.rollback()
    refreshed["rows"][2]["edit"]["working"] = True
    _save(client, refreshed, expected=422)
    api_db.rollback()
    assert _statuses(_save(client, _week(client)))["G9101"] == "work"


def test_conflicting_duty_and_holiday_are_not_counted_as_working(client, api_db):
    initial = _groups(client)
    admin = api_db.scalar(select(m.User))
    api_db.add(
        WorkShiftOverride(
            employee_id="G9100",
            assignment_kind="off",
            reason_kind="temporary_duty",
            starts_at=datetime(2026, 12, 11, 7, 29),
            ends_at=datetime(2026, 12, 11, 10),
            reason="Temporary duty",
            created_by_user_id=admin.id,
        )
    )
    api_db.commit()
    _save(client, initial, expected=409)
    api_db.rollback()
    refreshed = _week(client)
    assert "assignment" in refreshed["rows"][0]["changes"]
    assert _statuses(refreshed)["G9100"] == "off"
    refreshed["rows"][0]["edit"]["working"] = True
    _save(client, refreshed, expected=422)
    api_db.rollback()
    holiday = _week(client, date(2027, 1, 1))
    assert holiday["holiday"] and not holiday["editable"]
    assert set(_statuses(holiday).values()) == {"off"}
    summary = client.get(f"{ROOT}/overview?start=2027-01-01&end=2027-01-01").json()["weeks"][0]
    assert summary["holiday"] and summary["working"] == 0
    _save(client, holiday, expected=409)


def test_no_mandatory_replacement_and_no_carryover_of_one_off_post(client, api_db):
    api_db.add(
        m.Leave(employee_id="G9101", leave_type="Annual Leave", start_date=FIRST, end_date=FIRST)
    )
    api_db.commit()
    week = _groups(client)
    week["rows"][0]["edit"]["post"] = "الاستقبال"
    published = _save(client, week)
    assert _statuses(published) == {
        "G9100": "work",
        "G9101": "annual",
        "G9102": "off",
        "G9103": "off",
    }
    assert published["rows"][0]["post"] == "الاستقبال"
    assert _week(client, FIRST + 2 * WEEK)["rows"][0]["post"] == "الصيانة"


def test_capability_needed_on_every_surface(client, api_db):
    admin = api_db.scalar(select(m.User))
    operator = make_user(api_db, email="planner@example.test")
    client.app.dependency_overrides[get_current_user] = lambda: operator
    for verb, path in [
        ("get", "week"),
        ("get", "overview"),
        ("get", "history"),
        ("put", "week"),
        ("put", "groups"),
        ("post", "preview"),
        ("get", "export/xlsx"),
        ("get", "export/pdf"),
    ]:
        assert client.request(verb, f"{ROOT}/{path}?day={FIRST}").status_code == 403
    perm_service.set_user_override(api_db, operator.id, "friday_duty.manage", "grant", actor=admin)
    operator._effective_caps_cache = None
    assert _groups(client)["group"] == "A"
