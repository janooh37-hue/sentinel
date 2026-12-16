"""Authorized office-calendar decisions, offline planning and historic projections."""

from datetime import date, time

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core import clock
from app.db.models import AuditLog
from app.services import holiday_announcements, office_holidays, perm_service, uae_almanac
from app.services.attendance_evaluation_service import evaluate_case
from tests.factories.attendance import add_punch, build_attendance_day, local, utc_naive
from tests.test_workforce_api_permissions import _client, _scope, _user

BASE = "/api/v1/workforce/office-holidays/"
CLOSURE = {"en": "Site closure", "ar": "إغلاق الموقع"}
NATIONAL = {"en": "National Day", "ar": "اليوم الوطني"}


@pytest.fixture(autouse=True)
def offline(monkeypatch, tmp_path):
    monkeypatch.setattr(uae_almanac, "_path", lambda: tmp_path / "calendar.json")
    monkeypatch.setattr(holiday_announcements, "_cache_path", lambda: tmp_path / "news.json")


def test_local_law_and_uae_1448_almanac_without_any_connection(api_db):
    client = _client(api_db, _user(api_db, email="policy@test.ae", role="admin"))
    calendar = client.get(BASE + "2027")
    assert calendar.status_code == 200, calendar.text
    entries = {row["day"]: row for row in calendar.json()["entries"]}
    assert calendar.json()["announcements"] == []
    assert entries["2027-03-09"]["source"] == "conditional"
    for day in (10, 11, 12):
        row = entries[f"2027-03-{day}"]
        assert row["source"] == "estimated" and row["name"]["ar"] == "عيد الفطر"
    assert entries["2027-05-15"]["name"]["en"] == "Arafat Day"
    assert entries["2027-05-18"]["name"]["en"] == "Eid Al Adha"
    assert entries["2027-12-02"]["source"] == "statutory"
    assert set(
        office_holidays.confirmed_office_holidays(api_db, date(2027, 1, 1), date(2027, 12, 31))
    ) == {date(2027, 1, 1), date(2027, 12, 2), date(2027, 12, 3)}
    assert set(
        office_holidays.confirmed_office_holidays(api_db, date(2025, 12, 1), date(2025, 12, 4))
    ) == {date(2025, 12, 1), date(2025, 12, 2)}
    assert entries["2027-08-15"]["name"]["ar"] == "المولد النبوي الشريف"
    future = {row["day"]: row for row in client.get(BASE + "2028").json()["entries"]}
    assert future["2028-02-26"]["source"] == "conditional"
    assert future["2028-02-29"]["source"] == "estimated"
    assert client.get(BASE + "2099").json()["entries"][-1]["day"] == "2099-12-03"


def test_manual_day_updates_historic_absence_but_keeps_work_and_audit(api_db, monkeypatch):
    day = date(2026, 12, 1)
    now = local(date(2026, 12, 4), time(12))
    monkeypatch.setattr(clock, "utcnow", lambda: utc_naive(now))
    fixture = build_attendance_day(
        api_db, operational_date=day, unit="الدوام الرسمي", posts=[("Desk", 2)]
    )
    worked, absent = fixture.cases
    for at in (time(8, 40), time(13, 30)):
        add_punch(
            api_db,
            provider_person=fixture.provider_people[worked.employee_id],
            occurred_at=local(day, at),
        )
    for case in fixture.cases:
        evaluate_case(api_db, case.id, evaluated_at=now)
    api_db.commit()
    client = _client(api_db, fixture.admin)
    url = BASE + "2026"
    original = client.get(url)
    payload = {"changes": [{"day": day.isoformat(), "name": CLOSURE}]}

    def history(employee):
        return client.get(
            f"/api/v1/workforce/employees/{employee}/attendance",
            params={"from_date": str(day), "to_date": str(day)},
        ).json()["days"][0]

    assert history(absent.employee_id)["presence_state"] == "absent"
    saved = client.put(url, json=payload, headers={"If-Match": original.headers["etag"]})
    assert saved.status_code == 200 and saved.headers["etag"] != original.headers["etag"], (
        saved.text
    )
    assert history(absent.employee_id)["presence_state"] == "off"
    row = history(worked.employee_id)
    assert row["presence_state"] == "completed" and row["holiday_name"] == CLOSURE
    assert row["first_in_at"] and row["final_out_at"] and not row["late_minutes"]
    [visible] = client.get(
        "/api/v1/workforce/attendance/day", params={"operational_date": str(day)}
    ).json()["items"]
    assert visible["employee_id"] == worked.employee_id and visible["holiday_name"] == CLOSURE
    with Session(api_db.get_bind()) as fresh:
        assert (
            office_holidays.office_holiday_name(fresh, day, "office_day", "office").ar
            == CLOSURE["ar"]
        )
        assert not office_holidays.is_office_holiday(fresh, day, "night", "crew_1")
        audit = fresh.scalars(
            select(AuditLog).where(AuditLog.action == "office_holidays_updated")
        ).one()
        assert audit.actor == fixture.admin.email and CLOSURE["ar"] in audit.payload
    payload["changes"][0]["name"] = None
    for headers in ({}, {"If-Match": original.headers["etag"]}):
        assert client.put(url, json=payload, headers=headers).status_code == 409
    assert history(absent.employee_id)["presence_state"] == "off"
    removed = client.put(url, json=payload, headers={"If-Match": saved.headers["etag"]})
    assert removed.status_code == 200
    assert history(absent.employee_id)["presence_state"] == "absent"
    assert history(worked.employee_id)["late_minutes"]


def test_transferred_day_and_restore_are_atomic(api_db):
    client = _client(api_db, _user(api_db, email="offices@test.ae", role="admin"))
    url = BASE + "2027"
    tag = client.get(url).headers["etag"]
    moved = [{"day": "2027-12-01", "name": NATIONAL}, {"day": "2027-12-03", "name": None}]
    for bad in [
        moved[0],
        {"day": "2028-01-01", "name": NATIONAL},
        {"day": "20271204", "name": NATIONAL},
        {"day": "2027-12-04", "name": {"en": " ", "ar": "اسم"}},
        {**moved[0], "reset": True},
    ]:
        response = client.put(url, json={"changes": [moved[0], bad]}, headers={"If-Match": tag})
        assert response.status_code == 422 and client.get(url).headers["etag"] == tag
    result = client.put(url, json={"changes": moved}, headers={"If-Match": tag})
    assert result.status_code == 200, result.text
    assert result.json()["entries"][-1]["source"] == "removed"
    assert set(
        office_holidays.confirmed_office_holidays(api_db, date(2027, 12, 1), date(2027, 12, 4))
    ) == {date(2027, 12, 1), date(2027, 12, 2)}
    reset = [{"day": row["day"], "reset": True, "name": None} for row in moved]
    restored = client.put(
        url, json={"changes": reset}, headers={"If-Match": result.headers["etag"]}
    )
    assert restored.headers["etag"] == tag


def test_calendar_requires_both_policy_permission_and_organization_scope(api_db):
    for role in ("scoped", "no_policy", "both"):
        manager = _user(api_db, email=f"{role}@test.ae")
        if role != "no_policy":
            perm_service.set_user_override(api_db, manager.id, "workforce.policy.manage", "grant")
        if role == "scoped":
            _scope(api_db, manager, kind="department", department="Operations")
        else:
            _scope(api_db, manager, kind="organization")
        client = _client(api_db, manager)
        url = BASE + "2027"
        expected = 200 if role == "both" else 403
        result = client.get(url)
        assert result.status_code == expected, result.text
        response = client.put(
            url,
            headers={"If-Match": result.headers.get("etag", "none")},
            json={"changes": [{"day": "2027-03-10", "name": CLOSURE}]},
        )
        assert response.status_code == expected, response.text


def test_downloaded_dates_survive_outage_and_cannot_change_a_reviewed_day(api_db):
    client = _client(api_db, _user(api_db, email="review@test.ae", role="admin"))
    url = BASE + "2028"
    calendar = client.get(url)
    row = next(r for r in calendar.json()["entries"] if r["name"]["en"] == "Arafat Day")
    assert row["day"] == "2028-05-04"
    result = client.put(
        url,
        headers={"If-Match": calendar.headers["etag"]},
        json={"changes": [{"day": row["day"], "name": row["name"]}]},
    )
    assert result.status_code == 200

    def published(request):
        assert request.url.host == "hijri.szgmc.gov.ae"
        if request.url.params["page"] == "1":
            return httpx.Response(
                200,
                text='<p data-date-hijri="01 Ramadan 1449" data-date-gregorian="28 January 2028"></p><a href="/en/hijri-calendar/occasions?page=2">2</a>',
            )
        return httpx.Response(
            200,
            text='<p data-date-hijri="09 Dhu al-Hijjah 1449" data-date-gregorian="05 May 2028"></p>',
        )

    with httpx.Client(transport=httpx.MockTransport(published)) as web:
        uae_almanac.refresh(web)
    for error in (
        httpx.Response(503),
        httpx.Response(200, text="<p>unavailable</p>"),
        httpx.Response(
            200,
            text='<p data-date-hijri="09 Dhu al-Hijjah 1449" data-date-gregorian="05 July 2028"></p>',
        ),
    ):
        with httpx.Client(
            transport=httpx.MockTransport(lambda request, response=error: response)
        ) as web:
            uae_almanac.refresh(web)
        rows = {item["day"]: item for item in client.get(url).json()["entries"]}
        assert rows["2028-05-04"]["source"] == "manual"
        assert (
            rows["2028-05-05"]["source"] == "estimated"
            and rows["2028-05-05"]["name"] == row["name"]
        )
        assert not office_holidays.is_office_holiday(
            api_db, date(2028, 5, 5), "office_day", "office"
        )
