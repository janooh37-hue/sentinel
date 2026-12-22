"""Channel-decision matrix for notify_dispatch.

Tests cover: WhatsApp-registered → WA sent; not registered → SMS fallback;
WA transient error → queued; queued past window → SMS last resort;
no phone → failed (no channel); OpenWA disabled → SMS primary (not fallback).
"""

import contextlib
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from app.config import get_settings
from app.db import session as session_mod
from app.db.models import Book, BookCategory, BookVersion, Employee, Leave, OutboundMessage
from app.services import document_service, notify_dispatch, openwa_client, sms_client


@pytest.fixture()
def emp(db_session):
    e = Employee(
        id="G9001",
        name_en="Test",
        contact="500000000",
        msg_language="ar",
        status="Active",
    )
    db_session.add(e)
    db_session.commit()
    return e


@pytest.fixture()
def leave(db_session, emp):
    lv = Leave(
        employee_id=emp.id,
        leave_type="Annual - سنوية",
        start_date=date(2026, 1, 1),
        end_date=date(2026, 1, 5),
        days=5,
        status="Approved",
    )
    db_session.add(lv)
    db_session.commit()
    return lv


@pytest.fixture(autouse=True)
def _enabled(monkeypatch):
    get_settings.cache_clear()
    for k, v in {
        "GSSG_OPENWA_ENABLED": "1",
        "GSSG_OPENWA_API_BASE": "http://x",
        "GSSG_OPENWA_API_KEY": "k",
        "GSSG_SMS_ENABLED": "1",
        "GSSG_SMS_GATEWAY_URL": "http://g",
        "GSSG_SMS_USERNAME": "u",
        "GSSG_SMS_PASSWORD": "p",
    }.items():
        monkeypatch.setenv(k, v)
    yield
    get_settings.cache_clear()


def test_registered_sends_whatsapp(db_session, leave, monkeypatch):
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=True, message_id="m1")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert row.channel == "whatsapp" and row.status == "sent" and row.fell_back is False


def test_not_registered_falls_back_to_sms(db_session, leave, monkeypatch):
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: False)
    monkeypatch.setattr(
        sms_client, "send", lambda p, t: sms_client.SendResult(ok=True, message_id="s1")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert row.channel == "sms" and row.fell_back and row.fallback_reason == "not_on_whatsapp"


def test_whatsapp_transient_queues_for_retry(db_session, leave, monkeypatch):
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=False, error="503")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert row.channel == "whatsapp" and row.status == "queued" and row.next_retry_at is not None


def test_retry_window_expiry_routes_to_sms(db_session, leave, monkeypatch):
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=False, error="503")
    )
    monkeypatch.setattr(
        sms_client, "send", lambda p, t: sms_client.SendResult(ok=True, message_id="s2")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    # Force the row past the retry window
    row.created_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=6)
    db_session.commit()
    n = notify_dispatch.retry_queued(db_session)
    db_session.refresh(row)
    assert n == 1 and row.channel == "sms" and row.fallback_reason == "whatsapp_unrecoverable"


def test_no_phone_logs_failed(db_session, leave, emp):
    emp.contact = None
    db_session.commit()
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert row.status == "failed" and row.channel is None


def test_openwa_disabled_sends_sms_without_fellback(db_session, leave, monkeypatch):
    monkeypatch.setenv("GSSG_OPENWA_ENABLED", "0")
    get_settings.cache_clear()
    monkeypatch.setattr(
        sms_client, "send", lambda p, t: sms_client.SendResult(ok=True, message_id="s3")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert row.channel == "sms" and row.fell_back is False


def test_send_time_not_registered_falls_back_to_sms(db_session, leave, monkeypatch):
    """send() returning not_registered=True triggers SMS fallback (distinct from is_registered=False)."""
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client,
        "send",
        lambda p, t: openwa_client.SendResult(ok=False, not_registered=True),
    )
    monkeypatch.setattr(
        sms_client, "send", lambda p, t: sms_client.SendResult(ok=True, message_id="s")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert (
        row.channel == "sms" and row.fell_back is True and row.fallback_reason == "not_on_whatsapp"
    )


def test_within_window_transient_reschedules_not_fallback(db_session, leave, monkeypatch):
    """A queued row that is still within the retry window is rescheduled, not finalized."""
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=False, error="503")
    )
    row = notify_dispatch.send_for_event(db_session, "leave_approved", leave.id, sent_by=None)
    assert row.status == "queued" and row.channel == "whatsapp"

    # Make the row due for retry NOW but keep created_at fresh (within the 5-min window)
    row.next_retry_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(seconds=1)
    db_session.commit()

    n = notify_dispatch.retry_queued(db_session)
    db_session.refresh(row)

    assert n == 0
    assert row.status == "queued"
    assert row.channel == "whatsapp"
    assert row.next_retry_at > datetime.now(UTC).replace(tzinfo=None)


def test_poll_deliveries_routes_to_correct_client(db_session, emp, monkeypatch):
    """poll_deliveries calls sms_client for SMS rows and openwa_client for WhatsApp rows."""
    now = datetime.now(UTC).replace(tzinfo=None)

    sms_row = OutboundMessage(
        employee_id=emp.id,
        event_type="leave_approved",
        event_ref="leave_approved:99",
        language="ar",
        phone="500000000",
        channel="sms",
        status="sent",
        provider_msg_id="s1",
        created_at=now,
    )
    wa_row = OutboundMessage(
        employee_id=emp.id,
        event_type="leave_approved",
        event_ref="leave_approved:98",
        language="ar",
        phone="500000000",
        channel="whatsapp",
        status="sent",
        provider_msg_id="w1",
        created_at=now,
    )
    db_session.add_all([sms_row, wa_row])
    db_session.commit()

    monkeypatch.setattr(
        sms_client,
        "get_delivery",
        lambda mid: sms_client.DeliveryResult(ok=True, state="Delivered"),
    )
    monkeypatch.setattr(
        openwa_client,
        "get_ack",
        lambda mid, chat_id: openwa_client.DeliveryResult(ok=True, state="read"),
    )

    notify_dispatch.poll_deliveries(db_session)
    db_session.refresh(sms_row)
    db_session.refresh(wa_row)

    assert sms_row.delivery_state == "Delivered"
    assert wa_row.delivery_state == "read"


# ── poll_deliveries edge-case tests ──────────────────────────────────────────


def _make_outbound(db_session, emp, *, channel="sms", **kwargs) -> OutboundMessage:
    """Create and persist a minimal OutboundMessage row for poll tests."""
    defaults: dict[str, object] = dict(
        employee_id=emp.id,
        event_type="leave_approved",
        event_ref="leave_approved:1",
        language="ar",
        phone="500000000",
        channel=channel,
        status="sent",
        created_at=datetime.now(UTC).replace(tzinfo=None),
    )
    defaults.update(kwargs)
    row = OutboundMessage(**defaults)
    db_session.add(row)
    db_session.commit()
    return row


def test_poll_skips_terminal_delivery_state(db_session, emp, monkeypatch):
    """A row already in a terminal delivery_state is excluded by the query — client never called."""
    called = []
    monkeypatch.setattr(sms_client, "get_delivery", lambda mid: (called.append(mid), None)[1])

    _make_outbound(db_session, emp, provider_msg_id="t1", delivery_state="Delivered")
    n = notify_dispatch.poll_deliveries(db_session)

    assert n == 0
    assert called == []


def test_poll_skips_row_older_than_24h(db_session, emp, monkeypatch):
    """A row created more than 24 h ago is excluded from the poll window."""
    called = []
    monkeypatch.setattr(sms_client, "get_delivery", lambda mid: (called.append(mid), None)[1])

    old_time = datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=25)
    _make_outbound(db_session, emp, provider_msg_id="t2", created_at=old_time)
    n = notify_dispatch.poll_deliveries(db_session)

    assert n == 0
    assert called == []


def test_poll_skips_row_without_provider_msg_id(db_session, emp, monkeypatch):
    """A row with no provider_msg_id (never accepted by the gateway) is excluded."""
    called = []
    monkeypatch.setattr(sms_client, "get_delivery", lambda mid: (called.append(mid), None)[1])

    _make_outbound(db_session, emp, provider_msg_id=None)
    n = notify_dispatch.poll_deliveries(db_session)

    assert n == 0
    assert called == []


def test_poll_ok_false_leaves_delivery_state_unchanged(db_session, emp, monkeypatch):
    """When the client lookup returns ok=False, delivery_state stays None and the row is not finalized."""
    monkeypatch.setattr(
        sms_client,
        "get_delivery",
        lambda mid: sms_client.DeliveryResult(ok=False, error="gateway timeout"),
    )

    row = _make_outbound(db_session, emp, provider_msg_id="t3")
    n = notify_dispatch.poll_deliveries(db_session)
    db_session.refresh(row)

    # n counts rows that reached a TERMINAL delivery state this poll cycle; n==0
    # means no terminal transition occurred, not that the row was skipped —
    # the row WAS processed (evidenced by delivery_checked_at being set below).
    assert n == 0
    assert row.delivery_state is None
    # delivery_checked_at is still updated (the poll ran) even on ok=False
    assert row.delivery_checked_at is not None


def test_refresh_delivery_returns_none_for_nonexistent_id(db_session):
    """refresh_delivery returns None when the message id does not exist."""
    result = notify_dispatch.refresh_delivery(db_session, msg_id=999999)
    assert result is None


def test_send_leave_status_swaps_sick_to_registered(db_session, monkeypatch):
    from datetime import date as _date

    from app.db.models import Employee, Leave
    from app.services import notify_dispatch as nd

    emp = Employee(
        id="G9", name_en="Sick Tester", name_ar="مريض", msg_language="en", contact="0501234567"
    )
    db_session.add(emp)
    db_session.commit()
    leave = Leave(
        employee_id="G9",
        leave_type="Sick Leave - الإجازة المرضية",
        start_date=_date(2026, 7, 13),
        end_date=_date(2026, 7, 15),
        days=3,
        status="Approved",
    )
    db_session.add(leave)
    db_session.commit()

    captured: list[str] = []
    monkeypatch.setattr(
        nd,
        "send_for_event",
        lambda db, event, rid, *, sent_by, wait=True: captured.append(event),
    )
    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    nd.auto_send_leave_status(db_session, leave.id)
    assert captured == ["sick_leave_registered"]


def test_send_leave_status_annual_stays_leave_approved(db_session, monkeypatch):
    from datetime import date as _date

    from app.db.models import Employee, Leave
    from app.services import notify_dispatch as nd

    emp = Employee(
        id="G10", name_en="Annual Tester", name_ar="سنوي", msg_language="en", contact="0501234568"
    )
    db_session.add(emp)
    db_session.commit()
    leave = Leave(
        employee_id="G10",
        leave_type="Annual Leave",
        start_date=_date(2026, 8, 1),
        end_date=_date(2026, 8, 25),
        days=25,
        status="Approved",
    )
    db_session.add(leave)
    db_session.commit()

    captured: list[str] = []
    monkeypatch.setattr(
        nd,
        "send_for_event",
        lambda db, event, rid, *, sent_by, wait=True: captured.append(event),
    )
    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    nd.auto_send_leave_status(db_session, leave.id)
    assert captured == ["leave_approved"]


# ── send_ending_reminders tests ───────────────────────────────────────────────


def _mk_emp_leave(db, *, emp_id, leave_type, status, end, deleted=False, returned=False):
    from datetime import date as _date
    from datetime import datetime as _dt

    from app.db.models import Employee, Leave

    emp = Employee(
        id=emp_id, name_en=f"E {emp_id}", name_ar="م", msg_language="en", contact="0501112233"
    )
    db.add(emp)
    db.commit()
    leave = Leave(
        employee_id=emp_id,
        leave_type=leave_type,
        start_date=_date(2026, 6, 1),
        end_date=end,
        days=30,
        status=status,
        deleted_at=_dt(2026, 6, 2) if deleted else None,
        return_date=_date(2026, 6, 20) if returned else None,
    )
    db.add(leave)
    db.commit()
    return leave


def test_ending_reminders_selects_only_approved_annual_ending_in_2_days(db_session, monkeypatch):
    from datetime import date as _date

    from app.services import notify_dispatch as nd

    target = _date(2026, 6, 30)  # today = 28/06 → end == 30/06
    hit = _mk_emp_leave(
        db_session, emp_id="GA", leave_type="Annual Leave", status="Approved", end=target
    )
    _mk_emp_leave(
        db_session, emp_id="GB", leave_type="Annual Leave", status="Cancelled", end=target
    )
    _mk_emp_leave(db_session, emp_id="GC", leave_type="Sick Leave", status="Approved", end=target)
    _mk_emp_leave(
        db_session, emp_id="GD", leave_type="Annual Leave", status="Approved", end=_date(2026, 7, 5)
    )  # wrong date
    _mk_emp_leave(
        db_session,
        emp_id="GE",
        leave_type="Annual Leave",
        status="Approved",
        end=target,
        deleted=True,
    )
    _mk_emp_leave(
        db_session,
        emp_id="GF",
        leave_type="Annual Leave",
        status="Approved",
        end=target,
        returned=True,
    )

    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    sent: list[int] = []
    monkeypatch.setattr(
        nd, "send_for_event", lambda db, event, rid, *, sent_by, **_mode: sent.append(rid)
    )

    n = nd.send_ending_reminders(db_session, today=_date(2026, 6, 28))
    assert n == 1
    assert sent == [hit.id]


def test_ending_reminders_dedup_and_gating(db_session, monkeypatch):
    from datetime import date as _date

    from app.db.models import OutboundMessage
    from app.services import notify_dispatch as nd

    target = _date(2026, 6, 30)
    leave = _mk_emp_leave(
        db_session, emp_id="GH", leave_type="Annual Leave", status="Approved", end=target
    )
    # A prior reminder row → dedup skips it.
    db_session.add(
        OutboundMessage(
            employee_id="GH",
            event_type="leave_ending",
            event_ref=f"leave_ending:{leave.id}",
            language="en",
            phone="971501112233",
            body="x",
            channel="sms",
            status="sent",
        )
    )
    db_session.commit()

    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    sent: list[int] = []
    monkeypatch.setattr(
        nd, "send_for_event", lambda db, event, rid, *, sent_by, **_mode: sent.append(rid)
    )
    assert nd.send_ending_reminders(db_session, today=_date(2026, 6, 28)) == 0
    assert sent == []

    # Gating: autosend disabled → no query, no sends.
    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: False)
    assert nd.send_ending_reminders(db_session, today=_date(2026, 6, 28)) == 0


def test_ending_reminders_catchup_selects_within_window(db_session, monkeypatch):
    """A leave ending today+1 (within the catch-up window) is selected."""
    from datetime import date as _date

    from app.services import notify_dispatch as nd

    # today=2026-06-29 → window [29, 01-Jul]; leave ends 2026-06-30 (today+1)
    leave = _mk_emp_leave(
        db_session,
        emp_id="GCU",
        leave_type="Annual Leave",
        status="Approved",
        end=_date(2026, 6, 30),
    )
    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    sent: list[int] = []
    monkeypatch.setattr(
        nd, "send_for_event", lambda db, event, rid, *, sent_by, **_mode: sent.append(rid)
    )
    n = nd.send_ending_reminders(db_session, today=_date(2026, 6, 29))
    assert n == 1
    assert sent == [leave.id]


def test_ending_reminders_retries_failed_row(db_session, monkeypatch):
    """A leave whose last outbound row has status='failed' is re-attempted."""
    from datetime import date as _date

    from app.db.models import OutboundMessage
    from app.services import notify_dispatch as nd

    target = _date(2026, 6, 30)
    leave = _mk_emp_leave(
        db_session, emp_id="GFR", leave_type="Annual Leave", status="Approved", end=target
    )
    # A prior *failed* attempt — should NOT block the retry.
    db_session.add(
        OutboundMessage(
            employee_id="GFR",
            event_type="leave_ending",
            event_ref=f"leave_ending:{leave.id}",
            language="en",
            phone="971501112233",
            body="x",
            channel="sms",
            status="failed",
        )
    )
    db_session.commit()

    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    sent: list[int] = []
    monkeypatch.setattr(
        nd, "send_for_event", lambda db, event, rid, *, sent_by, **_mode: sent.append(rid)
    )
    n = nd.send_ending_reminders(db_session, today=_date(2026, 6, 28))
    assert n == 1
    assert sent == [leave.id]


# ── Leave Permit / Administrative Leave routing (spec 2026-07-16) ─────────────


def test_send_leave_status_admin_leave_swaps_to_admin_leave(db_session, monkeypatch):
    """An Administrative Leave row (born Approved) maps to the admin_leave event,
    not the generic leave_approved."""
    from app.services import notify_dispatch as nd

    emp = Employee(
        id="GAL",
        name_en="Admin Tester",
        name_ar="إداري",
        msg_language="en",
        contact="0501234500",
    )
    db_session.add(emp)
    db_session.commit()
    leave = Leave(
        employee_id="GAL",
        leave_type="Administrative Leave - إجازة إدارية",
        start_date=date(2026, 7, 20),
        end_date=date(2026, 7, 22),
        days=3,
        status="Approved",
    )
    db_session.add(leave)
    db_session.commit()

    captured: list[str] = []
    monkeypatch.setattr(
        nd, "send_for_event", lambda db, event, rid, *, sent_by, wait=True: captured.append(event)
    )
    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    nd.auto_send_leave_status(db_session, leave.id)
    assert captured == ["admin_leave"]


def test_auto_send_for_book_leave_permit_renders_hours_and_local_time(db_session, monkeypatch):
    """An approved Leave Permit sends its body with the book's local creation
    time (document_service already stamps local wall-clock) and duration_hours."""
    from app.db.models import Book, BookCategory, BookVersion
    from app.services import notify_dispatch as nd
    from app.services import openwa_client

    emp = Employee(
        id="GLP",
        name_en="Permit Tester",
        name_ar="تصريح",
        msg_language="en",
        contact="0501234501",
    )
    db_session.add(emp)
    if db_session.get(BookCategory, "HR") is None:
        db_session.add(BookCategory(id="HR", prefix="HR"))
    db_session.flush()
    book = Book(
        category_id="HR", ref_number="HR-7001", employee_id="GLP", approval_state="approved"
    )
    db_session.add(book)
    db_session.flush()
    db_session.add(
        BookVersion(
            book_id=book.id,
            version_no=1,
            template_id="Leave Permit Form",
            fields={"duration_hours": "3"},
        )
    )
    db_session.commit()
    book.created_at = datetime(2026, 7, 16, 10, 30)  # local wall-clock, as stamped
    db_session.commit()

    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=True, message_id="m")
    )

    row = nd.auto_send_for_book(db_session, book.id, sent_by=None)
    assert row is not None
    assert row.event_type == "leave_permit"
    assert "Your leave permit has been issued." in (row.body or "")
    assert "Valid from 10:30 AM on Thursday, 16/07/2026, for 3 hour(s)." in (row.body or "")


def test_load_book_event_keeps_evening_created_at_on_the_same_day(db_session):
    """A permit issued at 21:00 must render 9:00 PM *that* Thursday. The old
    +4h conversion rolled it to 01:00 the next day — wrong hour, date AND
    weekday."""
    from app.db.models import Book, BookCategory, BookVersion
    from app.services import notify_dispatch as nd
    from app.services import notify_format as nf
    from app.services import sms_templates as st

    emp = Employee(id="GLPX", name_en="Evening Permit", name_ar="مساء", msg_language="en")
    db_session.add(emp)
    if db_session.get(BookCategory, "HR") is None:
        db_session.add(BookCategory(id="HR", prefix="HR"))
    db_session.flush()
    book = Book(category_id="HR", ref_number="HR-7002", employee_id="GLPX")
    db_session.add(book)
    db_session.flush()
    db_session.add(
        BookVersion(
            book_id=book.id,
            version_no=1,
            template_id="Leave Permit Form",
            fields={"duration_hours": "2"},
        )
    )
    db_session.commit()
    book.created_at = datetime(2026, 7, 16, 21, 0)  # Thursday 9 PM, local
    db_session.commit()

    rec = nd._load_book_event(db_session, book.id)
    assert rec is not None
    assert rec.created_at == datetime(2026, 7, 16, 21, 0)
    text = st.render_text(nf.EVENT_LEAVE_PERMIT, "en", rec, emp)
    assert "Valid from 9:00 PM on Thursday, 16/07/2026, for 2 hour(s)." in text


def test_load_book_event_starts_a_signed_permit_at_signing(db_session):
    """A sign-gated permit is notified when signed, so its start time is the
    signing instant (stored naive UTC), not the earlier generation time."""
    from app.db.models import Book, BookCategory, BookVersion
    from app.services import notify_dispatch as nd

    db_session.add(Employee(id="GLPS", name_en="Signed Permit", msg_language="en"))
    if db_session.get(BookCategory, "HR") is None:
        db_session.add(BookCategory(id="HR", prefix="HR"))
    db_session.flush()
    book = Book(category_id="HR", ref_number="HR-7003", employee_id="GLPS")
    db_session.add(book)
    db_session.flush()
    signed_at = datetime(2026, 7, 16, 9, 30)
    db_session.add(
        BookVersion(
            book_id=book.id,
            version_no=1,
            template_id="Leave Permit Form",
            signed_at=signed_at,
            fields={"_signing": {"issued": "15/07/2026"}},
        )
    )
    book.created_at = datetime(2026, 7, 15, 8, 0)
    db_session.commit()

    rec = nd._load_book_event(db_session, book.id)
    assert rec is not None
    assert rec.created_at == signed_at.replace(tzinfo=UTC).astimezone().replace(tzinfo=None)


def test_auto_send_for_book_admin_leave_routes_via_leave_row(db_session, monkeypatch):
    """An approved Administrative Leave routes by its linked Leave row
    rather than trying to load a Leave using the book id."""
    from app.db.models import Book, BookCategory, BookVersion, Document
    from app.services import notify_dispatch as nd
    from app.services import openwa_client

    emp = Employee(
        id="GAL2",
        name_en="Admin Two",
        name_ar="إداري ٢",
        msg_language="ar",
        contact="0501234502",
    )
    db_session.add(emp)
    if db_session.get(BookCategory, "HR") is None:
        db_session.add(BookCategory(id="HR", prefix="HR"))
    db_session.flush()
    leave = Leave(
        employee_id="GAL2",
        leave_type="Administrative Leave - إجازة إدارية",
        start_date=date(2026, 7, 20),
        end_date=date(2026, 7, 22),
        days=3,
        status="Approved",
    )
    db_session.add(leave)
    db_session.flush()
    doc = Document(
        employee_id="GAL2",
        template_id="Administrative Leave Form",
        ref_number="HR-7002",
        docx_path="x.docx",
        submission_id="sub-admin-1",
        leave_id=leave.id,
    )
    db_session.add(doc)
    db_session.flush()
    book = Book(
        category_id="HR", ref_number="HR-7002", employee_id="GAL2", approval_state="approved"
    )
    db_session.add(book)
    db_session.flush()
    db_session.add(
        BookVersion(
            book_id=book.id,
            version_no=1,
            template_id="Administrative Leave Form",
            document_id=doc.id,
        )
    )
    db_session.commit()

    monkeypatch.setattr(nd, "_autosend_enabled", lambda db: True)
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=True, message_id="m")
    )

    row = nd.auto_send_for_book(db_session, book.id, sent_by=None)
    assert row is not None
    assert row.event_type == "admin_leave"
    assert "تم إصدار إجازتك الإدارية." in (row.body or "")
    assert "الفترة: 20/07/2026 إلى 22/07/2026 (3 يوم)." in (row.body or "")


@pytest.fixture()
def gateway(monkeypatch) -> list[str]:
    """A healthy gateway that records what it is asked to send."""
    sent: list[str] = []

    def send(phone, text):
        sent.append(phone)
        return openwa_client.SendResult(ok=True, message_id=f"m{len(sent)}")

    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(openwa_client, "send", send)
    return sent


def test_automatic_message_is_durable_before_the_gateway_is_called(
    db_session, leave, gateway, monkeypatch
):
    """Signing or saving never waits for the gateway, and a stop loses nothing."""
    handed_off: list[int] = []
    monkeypatch.setattr(
        notify_dispatch, "_deliver_soon", lambda db, row_id: handed_off.append(row_id)
    )

    row = notify_dispatch.send_for_event(
        db_session, "leave_approved", leave.id, sent_by=None, wait=False
    )

    assert (row.status, row.attempts, gateway) == ("queued", 0, [])
    assert handed_off == [row.id]
    # The process stopped here for longer than the retry window: still sent on WhatsApp.
    row.created_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=1)
    db_session.commit()
    assert notify_dispatch.retry_queued(db_session) == 1
    assert (row.status, row.channel, row.fell_back, len(gateway)) == ("sent", "whatsapp", False, 1)


@pytest.mark.parametrize("retry_first", [True, False])
def test_background_attempt_and_retry_job_send_once(
    db_session, leave, gateway, monkeypatch, retry_first
):
    monkeypatch.setattr(notify_dispatch, "_deliver_soon", lambda db, row_id: None)
    row = notify_dispatch.send_for_event(
        db_session, "leave_approved", leave.id, sent_by=None, wait=False
    )
    steps = [
        lambda: notify_dispatch.retry_queued(db_session),
        lambda: notify_dispatch.deliver_queued(db_session, row.id),
    ]
    for step in steps if retry_first else reversed(steps):
        step()
    assert (row.status, len(gateway)) == ("sent", 1)


def test_background_attempt_falls_back_and_requeues_like_a_direct_send(
    db_session, leave, monkeypatch
):
    monkeypatch.setattr(openwa_client, "is_registered", lambda p: False)
    monkeypatch.setattr(
        sms_client, "send", lambda p, t: sms_client.SendResult(ok=True, message_id="s9")
    )
    row = notify_dispatch.send_for_event(
        db_session, "leave_approved", leave.id, sent_by=None, wait=False
    )
    assert (row.channel, row.status, row.fell_back, row.fallback_reason) == (
        "sms",
        "sent",
        True,
        "not_on_whatsapp",
    )

    monkeypatch.setattr(openwa_client, "is_registered", lambda p: True)
    monkeypatch.setattr(
        openwa_client, "send", lambda p, t: openwa_client.SendResult(ok=False, error="503")
    )
    row = notify_dispatch.send_for_event(
        db_session, "leave_approved", leave.id, sent_by=None, wait=False
    )
    assert (row.channel, row.status, row.attempts) == ("whatsapp", "queued", 1)
    assert row.next_retry_at is not None and row.error == "503"


def _busy(times: int, real, applies=lambda **_kw: True):
    """``real``, refused ``times`` times the way SQLite refuses a second writer."""
    left = [times]

    def write(*args, **kwargs):
        if left[0] and applies(**kwargs):
            left[0] -= 1
            raise OperationalError("write", {}, Exception("database is locked"))
        return real(*args, **kwargs)

    return write


@pytest.mark.parametrize("stopped", [False, True])
def test_message_is_not_lost_when_the_database_is_busy(
    db_session, leave, gateway, monkeypatch, stopped
):
    """Another person's document can hold the writer longer than a request waits.

    The employee is told before the request returns, so a stop right after it can
    lose only the log row.
    """
    later: list = []
    monkeypatch.setattr(notify_dispatch, "_log_row", _busy(2, notify_dispatch._log_row))
    monkeypatch.setattr(
        notify_dispatch, "_executor", SimpleNamespace(submit=lambda *work: later.append(work))
    )
    monkeypatch.setattr(
        session_mod, "SessionLocal", lambda: contextlib.nullcontext(db_session), raising=False
    )
    shown = notify_dispatch.send_for_event(
        db_session, "leave_approved", leave.id, sent_by=None, wait=False
    )
    assert (shown.status, shown.channel, len(gateway)) == ("sent", "whatsapp", 1)
    if stopped:
        return
    for work, *args in later:
        work(*args)
    row = db_session.scalars(select(OutboundMessage)).one()
    assert (row.status, row.attempts, row.provider_msg_id) == ("sent", 1, "m1")
    assert notify_dispatch.retry_queued(db_session) == 0
    assert len(gateway) == 1


@pytest.mark.parametrize("busy", [3, 1000])
def test_message_is_never_sent_twice_when_its_outcome_cannot_be_saved(
    db_session, leave, gateway, monkeypatch, busy
):
    monkeypatch.setattr(notify_dispatch, "_deliver_soon", lambda db, row_id: None)
    row = notify_dispatch.send_for_event(
        db_session, "leave_approved", leave.id, sent_by=None, wait=False
    )
    real = db_session.commit
    commits = iter(range(10_000))
    monkeypatch.setattr(  # the claim (first commit) goes through, then the writer is taken
        db_session, "commit", lambda: _busy(int(0 < next(commits) <= busy), real)()
    )
    with contextlib.suppress(OperationalError):
        notify_dispatch.deliver_queued(db_session, row.id)
    assert len(gateway) == 1
    monkeypatch.setattr(db_session, "commit", real)
    for _ in range(2):
        notify_dispatch.retry_queued(db_session)
    assert len(gateway) == 1
    db_session.expire_all()
    assert row.status == ("sent" if busy == 3 else "failed")


@pytest.mark.parametrize(
    ("interrupted", "manual_retry_failed"), [(True, False), (True, True), (False, False)]
)
def test_automatic_sends_repeat_a_known_failure_but_not_an_unknown_outcome(
    db_session, gateway, monkeypatch, interrupted, manual_retry_failed
):
    """An interrupted send may have arrived, so only a person may repeat it."""
    leave = _mk_emp_leave(
        db_session,
        emp_id="GUNK",
        leave_type="Annual Leave",
        status="Approved",
        end=date(2026, 6, 30),
    )
    book = Book(category_id="HR", ref_number="HR-1", employee_id="GUNK", approval_state="none")
    if db_session.get(BookCategory, "HR") is None:
        db_session.add(BookCategory(id="HR", prefix="HR"))
    db_session.add(book)
    db_session.flush()
    db_session.add(BookVersion(book_id=book.id, version_no=1, template_id="Leave Permit Form"))
    for event in ("leave_ending", "leave_approved"):
        db_session.add(
            OutboundMessage(
                employee_id="GUNK",
                event_type=event,
                event_ref=f"{event}:{leave.id}",
                language="en",
                phone="971501112233",
                body="x",
                channel=None if interrupted else "whatsapp",  # no channel: claimed, then stopped
                status="queued" if interrupted else "failed",
                error=None if interrupted else "503",
            )
        )
    db_session.commit()
    notify_dispatch.retry_queued(db_session)
    if manual_retry_failed:  # a later plain failure must not hide the unknown one
        for event in ("leave_ending", "leave_approved"):
            db_session.add(
                OutboundMessage(
                    employee_id="GUNK",
                    event_type=event,
                    event_ref=f"{event}:{leave.id}",
                    language="en",
                    phone="971501112233",
                    body="x",
                    channel="sms",
                    status="failed",
                    error="timed out",
                )
            )
        db_session.commit()
    assert notify_dispatch.last_status(db_session, "leave_ending", leave.id).status == "failed"

    target = ("leave_approved", leave.id)
    monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda db: True)
    monkeypatch.setattr(notify_dispatch, "book_event", lambda db, book: target)
    monkeypatch.setattr(notify_dispatch, "send_timing", lambda template_id: "on_generate")
    monkeypatch.setattr(document_service, "inherited_notify_employee", lambda book: None)
    eligible = notify_dispatch.approval_notification_eligible(
        db_session,
        book,
        template_id="Leave Permit Form",
        target=target,
        gated=False,
        status_changed=True,
    )
    resent = notify_dispatch.auto_send_for_book(db_session, book.id)
    reminders = notify_dispatch.send_ending_reminders(db_session, today=date(2026, 6, 28))
    assert (eligible, resent is not None, reminders, len(gateway)) == (
        (False, False, 0, 0) if interrupted else (True, True, 1, 2)
    )


def test_ending_reminder_is_recorded_before_it_is_sent(db_session, gateway, monkeypatch):
    """Otherwise a stop during the send leaves no trace, and tomorrow's run repeats it."""
    leave = _mk_emp_leave(
        db_session,
        emp_id="GREM",
        leave_type="Annual Leave",
        status="Approved",
        end=date(2026, 6, 30),
    )
    monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda db: True)
    monkeypatch.setattr(notify_dispatch, "_deliver_soon", lambda db, row_id: None)
    assert notify_dispatch.send_ending_reminders(db_session, today=date(2026, 6, 28)) == 1
    assert notify_dispatch.last_status(db_session, "leave_ending", leave.id).status == "queued"
    assert gateway == []
    assert notify_dispatch.send_ending_reminders(db_session, today=date(2026, 6, 29)) == 0


def test_ending_reminder_waits_for_the_next_run_when_it_cannot_be_recorded(
    db_session, gateway, monkeypatch
):
    """Sending it unrecorded would repeat it tomorrow; tomorrow's run is soon enough."""
    _mk_emp_leave(
        db_session,
        emp_id="GBSY",
        leave_type="Annual Leave",
        status="Approved",
        end=date(2026, 6, 30),
    )
    monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda db: True)
    monkeypatch.setattr(notify_dispatch, "_log_row", _busy(1, notify_dispatch._log_row))
    assert notify_dispatch.send_ending_reminders(db_session, today=date(2026, 6, 28)) == 0
    assert gateway == []
    for day in (29, 30):
        notify_dispatch.send_ending_reminders(db_session, today=date(2026, 6, day))
    assert len(gateway) == 1
