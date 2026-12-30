# backend/tests/test_digest_service_send.py
from datetime import date
from types import SimpleNamespace

import pytest

from app.db.models import Employee, Leave
from app.services import digest_service as ds
from app.services import duty_supervisor_service as dsv


def _emp(db, id_, unit, post, contact="0501112222"):
    db.add(
        Employee(
            id=id_,
            name_ar="ع",
            name_en="X",
            status="Active",
            duty_unit=unit,
            duty_post=post,
            contact=contact,
            msg_language="ar",
        )
    )
    db.commit()


def _leave(db, id_, emp, s, e):
    db.add(
        Leave(
            id=id_,
            employee_id=emp,
            leave_type="annual leave",
            start_date=s,
            end_date=e,
            status="Approved",
            days=1,
        )
    )
    db.commit()


def _stub_send(monkeypatch, status="sent"):
    calls = []

    def fake(db, *, employee, body, language, event_type, event_ref, sent_by):
        calls.append(SimpleNamespace(employee=employee, body=body, event_ref=event_ref))
        return SimpleNamespace(id=len(calls), status=status, error=None)

    monkeypatch.setattr(ds.notify_dispatch, "send_direct", fake)
    return calls


def test_send_unit_digest_sends_to_each_supervisor(db_session, monkeypatch):
    calls = _stub_send(monkeypatch)
    dsv.add_mapping(db_session, "السرية الأولى", "مسؤول سرية")
    _emp(db_session, "SUP", "السرية الأولى", "مسؤول سرية")
    _emp(db_session, "EMP", "السرية الأولى", "جندي")
    _leave(db_session, 1, "EMP", date(2026, 7, 5), date(2026, 7, 9))
    res = ds.send_unit_digest(db_session, "السرية الأولى", month=date(2026, 7, 1), sent_by=None)
    assert res.sent == 1
    assert len(calls) == 1
    assert calls[0].employee.id == "SUP"
    assert "leave_digest:2026-07:" in calls[0].event_ref


@pytest.mark.parametrize("status", ["failed", "queued", "skipped"])
def test_unsent_digest_counts(db_session, monkeypatch, status):
    _stub_send(monkeypatch, status)
    month = date(2026, 7, 1)
    for i in (1, 2):
        unit = f"Unit {i}"
        dsv.add_mapping(db_session, unit, "Supervisor")
        _emp(db_session, f"S{i}", unit, "Supervisor")
        _leave(db_session, i, f"S{i}", month, month)

    single = ds.send_unit_digest(db_session, "Unit 1", month=month, sent_by=None)
    total = ds.send_all_digests(db_session, month=month, sent_by=None)
    for result, count in ((single, 1), (total, 2)):
        assert result.sent == 0
        assert getattr(result, status) == count
        assert result.failed + result.queued + result.skipped == count
        assert result.skips == []
    assert total.messages == [2, 3]


def test_each_site_digest_has_its_own_supervisors_and_people(db_session, monkeypatch):
    calls = _stub_send(monkeypatch)
    unit, post, month = "السرية الثانية", "مسؤول سرية", date(2026, 7, 1)
    for n, site in ((1, "al_wathba_1"), (2, "al_wathba_2")):
        dsv.add_mapping(db_session, unit, post, site)
        _emp(db_session, f"SUP{n}", unit, post)
        _emp(db_session, f"EMP{n}", unit, "جندي")
        for person in (f"SUP{n}", f"EMP{n}"):
            db_session.get(Employee, person).site = site
        db_session.get(Employee, f"EMP{n}").name_ar = f"موظف {n}"
        db_session.commit()
        _leave(db_session, n, f"EMP{n}", date(2026, 7, 5), date(2026, 7, 9))

    assert ds.send_all_digests(db_session, month=month, sent_by=None).sent == 2
    by_person = {call.employee.id: call for call in calls}
    assert set(by_person) == {"SUP1", "SUP2"}
    assert by_person["SUP1"].event_ref != by_person["SUP2"].event_ref
    for n, other in ((1, 2), (2, 1)):
        body = by_person[f"SUP{n}"].body
        assert f"موظف {n}" in body and f"الوثبة {n}" in body
        assert f"موظف {other}" not in body


def test_female_staff_digest_is_one_for_both_sites(db_session, monkeypatch):
    calls = _stub_send(monkeypatch)
    unit = "العنصر النسائي"
    dsv.add_mapping(db_session, unit, "مشرفة", "al_wathba_1")
    _emp(db_session, "SUP", unit, "مشرفة")
    _emp(db_session, "EMP", unit, None)
    db_session.get(Employee, "EMP").site = "al_wathba_1"
    db_session.commit()
    _leave(db_session, 1, "EMP", date(2026, 7, 5), date(2026, 7, 9))
    assert ds.send_all_digests(db_session, month=date(2026, 7, 1), sent_by=None).sent == 1
    assert [call.employee.id for call in calls] == ["SUP"]
    assert "الوثبة" not in calls[0].body


def test_send_unit_digest_skips_when_no_supervisor(db_session, monkeypatch):
    _stub_send(monkeypatch)
    _emp(db_session, "EMP", "دعم 1", "جندي")
    _leave(db_session, 1, "EMP", date(2026, 7, 5), date(2026, 7, 9))
    res = ds.send_unit_digest(db_session, "دعم 1", month=date(2026, 7, 1), sent_by=None)
    assert res.sent == 0
    assert [s.reason for s in res.skips] == ["no_supervisor"]


def test_send_unit_digest_skips_when_no_leaves(db_session, monkeypatch):
    _stub_send(monkeypatch)
    dsv.add_mapping(db_session, "السرية الأولى", "مسؤول سرية")
    _emp(db_session, "SUP", "السرية الأولى", "مسؤول سرية")
    res = ds.send_unit_digest(db_session, "السرية الأولى", month=date(2026, 7, 1), sent_by=None)
    assert res.sent == 0
    assert [s.reason for s in res.skips] == ["no_leaves"]


def test_send_all_digests_covers_every_mapped_unit(db_session, monkeypatch):
    _stub_send(monkeypatch)
    dsv.add_mapping(db_session, "السرية الأولى", "مسؤول سرية")
    dsv.add_mapping(db_session, "السرية الثانية", "مسؤول سرية")
    _emp(db_session, "S1", "السرية الأولى", "مسؤول سرية")
    _emp(db_session, "S2", "السرية الثانية", "مسؤول سرية")
    _emp(db_session, "E1", "السرية الأولى", "جندي")
    _leave(db_session, 1, "E1", date(2026, 7, 5), date(2026, 7, 9))
    res = ds.send_all_digests(db_session, month=date(2026, 7, 1), sent_by=None)
    assert res.sent == 1
    assert any(s.reason == "no_leaves" and s.duty_unit == "السرية الثانية" for s in res.skips)
