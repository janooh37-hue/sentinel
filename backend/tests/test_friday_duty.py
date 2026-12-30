"""Weekly office duty and issued paper, using synthetic directory records only."""

from datetime import date, datetime, timedelta
from io import BytesIO

import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import event, select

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


def test_female_staff_join_fridays_unless_they_work_a_company_shift(client, api_db):
    women = "العنصر النسائي"
    seed_workforce_roster(api_db, scope=organization_scope(), actor_user_id=1)
    crew = api_db.scalar(select(WorkCrew).where(WorkCrew.code == "crew_1"))
    for eid, title, works_with in (
        ("T0901", "رئيسة قسم النزيلات", None),
        ("T0902", "حارس أمن", None),  # a crew already, see below
        ("T0903", "حارس أمن", "السرية الثانية"),  # no crew yet
    ):
        api_db.add(
            m.Employee(
                id=eid,
                name_en=eid,
                position_ar=title,
                duty_unit=women,
                works_with=works_with,
                status="Active",
            )
        )
    api_db.flush()
    api_db.add(
        WorkCrewMembership(
            employee_id="T0902",
            crew_id=crew.id,
            effective_from=datetime(2026, 12, 1),
            created_by_user_id=1,
            updated_by_user_id=1,
        )
    )
    api_db.commit()
    week = _week(client)
    rows = {row["employee_id"]: row for row in week["rows"]}
    assert [eid for eid in rows if eid.startswith("T")] == ["T0901"]
    assert (rows["T0901"]["duty_unit"], rows["T0901"]["branch"]) == (women, women)
    assert rows["T0901"]["rank"] < rows["G9100"]["rank"]

    grouped = client.put(
        f"{ROOT}/groups?day={FIRST}",
        json={
            "token": week["token"],
            "members": [{"employee_id": eid, "group": "A"} for eid in rows],
        },
    )
    assert grouped.status_code == 200, grouped.text
    _save(client, grouped.json())
    units = dict(
        api_db.execute(select(WorkShiftOverride.employee_id, WorkShiftOverride.duty_unit)).all()
    )
    assert (units["T0901"], units["G9100"]) == (women, "الدوام الرسمي")


def test_planned_crew_change_leaves_the_fridays_before_it_alone(client, api_db):
    seed_workforce_roster(api_db, scope=organization_scope(), actor_user_id=1)
    crews = dict(api_db.execute(select(WorkCrew.code, WorkCrew.id)).all())
    change = datetime(2026, 12, 23)
    for eid, first, then, works_with in (
        ("T0901", "office", "crew_1", "السرية الأولى"),
        ("T0902", "crew_1", "office", None),
    ):
        api_db.add(
            m.Employee(
                id=eid,
                name_en=eid,
                duty_unit="العنصر النسائي",
                works_with=works_with,
                status="Active",
            )
        )
        api_db.flush()
        for code, starts, ends in (
            (first, datetime(2026, 12, 1), change),
            (then, change, None),
        ):
            api_db.add(
                WorkCrewMembership(
                    employee_id=eid,
                    crew_id=crews[code],
                    effective_from=starts,
                    effective_to=ends,
                    created_by_user_id=1,
                    updated_by_user_id=1,
                )
            )
    api_db.commit()

    statements = []
    engine = api_db.get_bind()
    event.listen(engine, "before_cursor_execute", lambda *args: statements.append(args[2]))

    def listed(weeks):
        statements.clear()
        api_db.expire_all()
        response = client.get(
            f"{ROOT}/overview", params={"start": FIRST, "end": FIRST + weeks * WEEK}
        )
        assert response.status_code == 200, response.text
        found = {
            (row["employee_id"], row["day"])
            for row in response.json()["assignments"]
            if row["employee_id"].startswith("T")
        }
        return found, len(statements)

    days = [str(FIRST + n * WEEK) for n in range(5)]
    listed(4)  # the first request also caches each year's holiday settings
    _, short_count = listed(0)
    found, long_count = listed(4)
    assert found == {*(("T0901", day) for day in days[:2]), *(("T0902", day) for day in days[2:])}
    assert long_count == short_count  # one batch, however many Fridays
    for day in days:
        shown = {row["employee_id"] for row in _week(client, day)["rows"]}
        assert {eid for eid in shown if eid.startswith("T")} == {e for e, d in found if d == day}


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


def test_no_access_and_view_only_reads_issued_rosters(client, api_db):
    admin = api_db.scalar(select(m.User).where(m.User.role == "admin"))
    issued = _save(client, _groups(client))
    draft_day = FIRST + WEEK
    _save(client, _week(client, draft_day), finalize=False)

    assert any(
        item["day"] == draft_day.isoformat() and item["state"] == "draft"
        for item in client.get(f"{ROOT}/history").json()
    )
    manager_overview = client.get(
        f"{ROOT}/overview", params={"start": FIRST, "end": draft_day}
    ).json()
    assert [week["day"] for week in manager_overview["weeks"]] == [
        FIRST.isoformat(),
        draft_day.isoformat(),
    ]
    assert manager_overview["weeks"][1]["state"] == "draft"
    assert manager_overview["weeks"][1]["saved_by"] == admin.email
    assert any(
        row["day"] == draft_day.isoformat() and not row["finalized"]
        for row in manager_overview["assignments"]
    )

    viewer = make_user(api_db, email="friday-viewer@example.test")
    client.app.dependency_overrides[get_current_user] = lambda: viewer
    for path in ("week", "history", "overview", "export/pdf"):
        response = client.get(f"{ROOT}/{path}?day={FIRST}")
        assert response.status_code == 403
        assert response.json()["error"]["details"]["capability"] == "friday_duty.view"
    assert client.put(f"{ROOT}/week?day={FIRST}").status_code == 403

    perm_service.set_user_override(api_db, viewer.id, "friday_duty.view", "grant", actor=admin)
    viewer._effective_caps_cache = None
    visible = _week(client)
    assert visible["state"] == "final" and visible["revision"] == 1
    assert not visible["editable"]
    assert _statuses(visible) == _statuses(issued)
    assert client.get(f"{ROOT}/week?day={FIRST}&revision=1").status_code == 200
    for day in (draft_day, FIRST + 2 * WEEK):
        missing = client.get(f"{ROOT}/week", params={"day": day})
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "FRIDAY_NOT_ISSUED"
        empty_export = client.get(f"{ROOT}/export/pdf", params={"day": day})
        assert empty_export.status_code == 404
        assert empty_export.json()["error"]["code"] == "FRIDAY_NOT_ISSUED"
    missing_revision = client.get(f"{ROOT}/week?day={FIRST}&revision=2")
    assert missing_revision.status_code == 404
    assert missing_revision.json()["error"]["code"] == "FRIDAY_NOT_ISSUED"
    denied_revise = client.get(f"{ROOT}/week?day={FIRST}&revise=true")
    assert denied_revise.status_code == 403
    assert denied_revise.json()["error"]["details"]["capability"] == "friday_duty.manage"
    for verb, path in [("put", "groups"), ("put", "week"), ("post", "preview")]:
        assert client.request(verb, f"{ROOT}/{path}?day={FIRST}").status_code == 403

    history = client.get(f"{ROOT}/history").json()
    assert [(item["day"], item["state"], item["revision"]) for item in history] == [
        (FIRST.isoformat(), "final", 1)
    ]
    overview = client.get(f"{ROOT}/overview", params={"start": FIRST, "end": draft_day}).json()
    assert [week["day"] for week in overview["weeks"]] == [FIRST.isoformat()]
    assert overview["weeks"][0]["state"] == "final"
    assert overview["weeks"][0]["revision"] == 1
    assert all(row["day"] == FIRST.isoformat() for row in overview["assignments"])
    assert all(row["finalized"] for row in overview["assignments"])

    pdf = client.get(f"{ROOT}/export/pdf", params={"day": FIRST})
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    assert "-v1.pdf" in pdf.headers["content-disposition"]
    xlsx = client.get(f"{ROOT}/export/xlsx", params={"day": FIRST})
    assert xlsx.status_code == 200 and xlsx.content.startswith(b"PK")
    assert "-v1.xlsx" in xlsx.headers["content-disposition"]
    assert client.get(f"{ROOT}/export/pdf?day={FIRST}&revision=2").status_code == 404


def test_manage_only_keeps_workspace_and_view_reads_issued_revisions(client, api_db):
    admin = api_db.scalar(select(m.User).where(m.User.role == "admin"))
    planner = make_user(api_db, email="friday-planner@example.test")
    perm_service.set_user_override(api_db, planner.id, "friday_duty.manage", "grant", actor=admin)
    planner._effective_caps_cache = None
    client.app.dependency_overrides[get_current_user] = lambda: planner

    assert _week(client)["state"] == "proposal"
    issued_v1 = _save(client, _groups(client))
    assert issued_v1["state"] == "final" and issued_v1["revision"] == 1
    assert issued_v1["rows"][0]["post"] == "الصيانة"

    revision2 = _week(client, revise=True)
    assert revision2["state"] == "proposal" and revision2["revision"] == 2
    revision2["rows"][0]["edit"]["post"] = "الاستقبال"
    issued_v2 = _save(client, revision2)
    assert issued_v2["state"] == "final" and issued_v2["revision"] == 2
    assert issued_v2["rows"][0]["post"] == "الاستقبال"

    revision3 = _week(client, revise=True)
    assert revision3["state"] == "proposal" and revision3["revision"] == 3
    revision3["rows"][0]["edit"]["post"] = "المكتب"
    draft_v3 = _save(client, revision3, finalize=False)
    assert draft_v3["state"] == "draft" and draft_v3["revision"] == 3

    planner_week = _week(client)
    assert planner_week["state"] == "draft" and planner_week["revision"] == 3
    assert planner_week["rows"][0]["post"] == "المكتب"
    preview = client.post(
        f"{ROOT}/preview?day={FIRST}", json=_payload(planner_week, finalize=False)
    )
    assert preview.status_code == 200 and preview.content.startswith(b"%PDF")
    planner_history = client.get(f"{ROOT}/history").json()
    assert any(item["state"] == "draft" and item["revision"] == 3 for item in planner_history)
    for revision in (1, 2):
        export = client.get(f"{ROOT}/export/pdf", params={"day": FIRST, "revision": revision})
        assert export.status_code == 200
        assert f"-v{revision}.pdf" in export.headers["content-disposition"]

    viewer = make_user(api_db, email="friday-revisions-viewer@example.test")
    perm_service.set_user_override(api_db, viewer.id, "friday_duty.view", "grant", actor=admin)
    viewer._effective_caps_cache = None
    client.app.dependency_overrides[get_current_user] = lambda: viewer

    current = _week(client)
    assert current["state"] == "final" and current["revision"] == 2
    assert current["rows"][0]["post"] == "الاستقبال"
    assert not current["editable"]
    first = client.get(f"{ROOT}/week?day={FIRST}&revision=1")
    assert first.status_code == 200
    assert first.json()["revision"] == 1 and first.json()["rows"][0]["post"] == "الصيانة"
    second = client.get(f"{ROOT}/week?day={FIRST}&revision=2")
    assert second.status_code == 200
    assert second.json()["revision"] == 2 and second.json()["rows"][0]["post"] == "الاستقبال"
    draft_read = client.get(f"{ROOT}/week?day={FIRST}&revision=3")
    assert draft_read.status_code == 404
    assert draft_read.json()["error"]["code"] == "FRIDAY_NOT_ISSUED"
    denied_revise = client.get(f"{ROOT}/week?day={FIRST}&revise=true")
    assert denied_revise.status_code == 403
    assert denied_revise.json()["error"]["details"]["capability"] == "friday_duty.manage"
    assert client.put(f"{ROOT}/week?day={FIRST}", json=_payload(current)).status_code == 403

    viewer_history = client.get(f"{ROOT}/history").json()
    assert [(item["revision"], item["state"]) for item in viewer_history] == [
        (2, "final"),
        (1, "final"),
    ]
    overview = client.get(f"{ROOT}/overview", params={"start": FIRST, "end": FIRST}).json()
    assert [week["revision"] for week in overview["weeks"]] == [2]
    assert overview["weeks"][0]["state"] == "final"
    assert all(row["finalized"] for row in overview["assignments"])
    assert "المكتب" not in {row["post"] for row in overview["assignments"]}
    assignments = {row["employee_id"]: row for row in overview["assignments"]}
    assert assignments["G9100"]["post"] == "الاستقبال"

    default_export = client.get(f"{ROOT}/export/pdf", params={"day": FIRST})
    assert default_export.status_code == 200
    assert "-v2.pdf" in default_export.headers["content-disposition"]
    first_export = client.get(f"{ROOT}/export/pdf", params={"day": FIRST, "revision": 1})
    assert first_export.status_code == 200
    assert "-v1.pdf" in first_export.headers["content-disposition"]
    draft_export = client.get(f"{ROOT}/export/pdf?day={FIRST}&revision=3")
    assert draft_export.status_code == 404
    assert draft_export.json()["error"]["code"] == "FRIDAY_NOT_ISSUED"


def test_profile_job_title_can_order_the_paper_and_the_next_roster(client, api_db):
    titles = {
        "G9100": "حارس أمن",
        "G9101": "قائم بأعمال مساعد مشرف",
        "G9102": "مدير فرع شؤون النزلاء",
    }
    for eid, title in titles.items():
        api_db.get(m.Employee, eid).position_ar = title
    unlisted = api_db.get(m.Employee, "G9103")
    unlisted.position_ar = "كاتب"
    # Timesheet designations are labels for the client: a high one must not lift anybody.
    label = m.TimesheetDesignation(name_en="Manager X", name_ar="مدير", rank_order=901)
    api_db.add(label)
    api_db.flush()
    api_db.add(
        m.TimesheetRosterAssignment(
            employee_id="G9100", designation_id=label.id, effective_from=date(2026, 12, 1)
        )
    )
    api_db.commit()
    week = _groups(client)
    assert {row["employee_id"]: row["rank"] for row in week["rows"]} == {
        "G9100": 7,
        "G9101": 6,
        "G9102": 2,
        "G9103": None,
    }
    week["rows"].sort(key=lambda row: row["rank"] or 999)
    issued = _save(client, week)
    assert all(row["rank"] is None for row in issued["rows"])
    sheet = load_workbook(
        BytesIO(client.get(f"{ROOT}/export/xlsx", params={"day": FIRST}).content)
    ).active
    assert [row[1].value for row in sheet.iter_rows(min_row=4)] == ["G9101", "G9100"]
    later = _week(client, FIRST + 2 * WEEK)
    order = ["G9102", "G9101", "G9100", "G9103"]
    assert [row["employee_id"] for row in later["rows"]] == order
