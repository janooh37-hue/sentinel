"""Every message is committed before the gateway is called, and sent once."""

from __future__ import annotations

import json
import threading
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.db.models import Base, Employee, OutboundMessage
from app.db.session import attach_sqlite_pragmas
from app.services import notify_dispatch, openwa_client, sms_client


class Stopped(BaseException):
    """The process dies: nothing after the gateway call runs."""


@pytest.fixture()
def sessions(tmp_path):
    """A file database, so a second session sees only what was committed."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'outbox.db'}", connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(engine, wal=False)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with factory() as db:
        db.add(Employee(id="G1", name_en="One", contact="0501234567", status="Active"))
        db.commit()
    yield factory
    engine.dispose()


def _channels(monkeypatch, *, whatsapp: bool) -> None:
    monkeypatch.setenv("GSSG_OPENWA_ENABLED", "1" if whatsapp else "0")
    monkeypatch.setenv("GSSG_SMS_ENABLED", "1")
    get_settings.cache_clear()
    monkeypatch.setattr(openwa_client, "is_registered", lambda phone: True)


@pytest.fixture(autouse=True)
def _clear_settings():
    yield
    get_settings.cache_clear()


def _press_send(db: Session) -> OutboundMessage:
    return notify_dispatch.send_direct(
        db,
        employee=db.get_one(Employee, "G1"),
        body="hello",
        language="en",
        event_type="announcement_direct",
        event_ref="announcement_direct:G1",
        sent_by=1,
    )


def _rows(sessions) -> list[OutboundMessage]:
    with sessions() as db:
        return list(db.scalars(select(OutboundMessage).order_by(OutboundMessage.id)))


def _gateway(monkeypatch, whatsapp: bool, on_call) -> None:
    client = openwa_client if whatsapp else sms_client

    def send(phone, text, **_):
        on_call()
        return client.SendResult(ok=True, message_id="m1")

    monkeypatch.setattr(client, "send", send)


@pytest.mark.parametrize("whatsapp", [True, False])
def test_row_is_committed_before_the_gateway_is_called(sessions, monkeypatch, whatsapp):
    _channels(monkeypatch, whatsapp=whatsapp)
    seen: list[tuple[str, str | None]] = []
    _gateway(
        monkeypatch,
        whatsapp,
        lambda: seen.extend((r.status, r.idempotency_key) for r in _rows(sessions)),
    )
    with sessions() as db:
        row = _press_send(db)
        assert (row.status, row.channel) == ("sent", "whatsapp" if whatsapp else "sms")
    assert [status for status, _key in seen] == ["queued"]
    assert seen[0][1]


@pytest.mark.parametrize("whatsapp", [True, False])
def test_a_stop_between_send_and_save_is_unknown_and_never_resent(sessions, monkeypatch, whatsapp):
    _channels(monkeypatch, whatsapp=whatsapp)
    channel = "whatsapp" if whatsapp else "sms"
    calls: list[int] = []

    def die() -> None:
        calls.append(1)
        raise Stopped

    _gateway(monkeypatch, whatsapp, die)
    with sessions() as db, pytest.raises(Stopped):
        _press_send(db)
    (row,) = _rows(sessions)
    assert (row.status, row.channel) == ("queued", channel)

    # The other channel is switched on today: the row keeps the one that was used.
    _channels(monkeypatch, whatsapp=not whatsapp)
    with sessions() as db:
        # A claim this young may still be on its way: left alone.
        assert notify_dispatch.retry_queued(db) == 0
        later = row.claimed_at + notify_dispatch.CLAIM_TIMEOUT + timedelta(seconds=1)
        assert notify_dispatch.retry_queued(db, now=later) == 1
        assert notify_dispatch.retry_queued(db, now=later + timedelta(hours=1)) == 0
    (row,) = _rows(sessions)
    assert (row.status, row.channel, row.error) == (
        "failed",
        channel,
        notify_dispatch._OUTCOME_UNKNOWN,
    )
    assert calls == [1]


@pytest.mark.parametrize(
    ("how", "reason"),
    [
        ("number_not_registered", "not_on_whatsapp"),
        ("send_says_not_registered", "not_on_whatsapp"),
        ("retry_gives_up", "whatsapp_unrecoverable"),
    ],
)
def test_a_stop_after_the_fall_back_is_an_interrupted_sms(sessions, monkeypatch, how, reason):
    _channels(monkeypatch, whatsapp=True)
    if how == "number_not_registered":
        monkeypatch.setattr(openwa_client, "is_registered", lambda phone: False)
    elif how == "send_says_not_registered":
        refused = openwa_client.SendResult(ok=False, not_registered=True)
        monkeypatch.setattr(openwa_client, "send", lambda phone, text, **_: refused)

    def die() -> None:
        raise Stopped

    _gateway(monkeypatch, False, die)
    with sessions() as db, pytest.raises(Stopped):
        if how == "retry_gives_up":
            row = _queued("x")
            row.attempts = 1
            row.created_at = notify_dispatch._now() - timedelta(hours=1)
            db.add(row)
            db.commit()
            notify_dispatch.retry_queued(db)
        else:
            _press_send(db)
    (row,) = _rows(sessions)
    assert (row.status, row.channel, row.fell_back, row.fallback_reason) == (
        "queued",
        "sms",
        True,
        reason,
    )

    with sessions() as db:
        later = row.claimed_at + notify_dispatch.CLAIM_TIMEOUT + timedelta(seconds=1)
        assert notify_dispatch.retry_queued(db, now=later) == 1
    (row,) = _rows(sessions)
    assert (row.status, row.channel, row.fell_back, row.error) == (
        "failed",
        "sms",
        True,
        notify_dispatch._OUTCOME_UNKNOWN,
    )


def test_a_row_queued_again_is_released_and_retried(sessions, monkeypatch):
    _channels(monkeypatch, whatsapp=True)
    answers = [
        openwa_client.SendResult(ok=False, error="503"),
        openwa_client.SendResult(ok=True, message_id="m1"),
    ]
    monkeypatch.setattr(openwa_client, "send", lambda phone, text, **_: answers.pop(0))
    with sessions() as db:
        _press_send(db)
    (row,) = _rows(sessions)
    assert (row.status, row.channel, row.claimed_at) == ("queued", "whatsapp", None)
    with sessions() as db:
        assert notify_dispatch.retry_queued(db, now=row.next_retry_at) == 1
    assert [r.status for r in _rows(sessions)] == ["sent"]


def test_a_claim_of_the_old_code_ends_unknown_with_no_guessed_channel(sessions, monkeypatch):
    _channels(monkeypatch, whatsapp=False)
    with sessions() as db:
        row = _queued("x")
        row.channel = None  # how the old code claimed: no channel and no time
        db.add(row)
        db.commit()
        assert notify_dispatch.retry_queued(db) == 1
    (row,) = _rows(sessions)
    assert (row.status, row.error, row.channel) == (
        "failed",
        notify_dispatch._OUTCOME_UNKNOWN,
        None,
    )


def test_retry_job_runs_during_a_manual_send(sessions, monkeypatch):
    """It neither waits for the send nor touches its row."""
    _channels(monkeypatch, whatsapp=True)
    calls: list[int] = []
    finalized: list[int] = []

    def run_job_meanwhile() -> None:
        calls.append(1)

        def job() -> None:
            with sessions() as db:
                finalized.append(notify_dispatch.retry_queued(db))

        thread = threading.Thread(target=job)
        thread.start()
        thread.join(timeout=10)
        assert not thread.is_alive()

    _gateway(monkeypatch, True, run_job_meanwhile)
    with sessions() as db:
        assert _press_send(db).status == "sent"
    assert (calls, finalized) == ([1], [0])


def test_a_manual_send_does_not_wait_for_a_retry_run(sessions, monkeypatch):
    _channels(monkeypatch, whatsapp=True)
    sent: list[str] = []
    pressed: list[str] = []

    def send(phone, text, **_):
        sent.append(text)
        if text == "queued earlier":

            def press() -> None:
                with sessions() as db:
                    pressed.append(_press_send(db).status)

            thread = threading.Thread(target=press)
            thread.start()
            thread.join(timeout=10)
            assert not thread.is_alive()
        return openwa_client.SendResult(ok=True, message_id="m")

    monkeypatch.setattr(openwa_client, "send", send)
    with sessions() as db:
        db.add(_queued("queued earlier"))
        db.commit()
        assert notify_dispatch.retry_queued(db) == 1
    assert (sent, pressed) == (["queued earlier", "hello"], ["sent"])


def _queued(body: str) -> OutboundMessage:
    return OutboundMessage(
        employee_id="G1",
        event_type="leave_approved",
        event_ref="leave_approved:1",
        language="en",
        phone="+971501234567",
        channel="whatsapp",
        status="queued",
        attempts=0,
        body=body,
    )


@pytest.mark.parametrize("second_is_retry_job", [False, True])
def test_two_threads_deliver_the_same_row_once(sessions, monkeypatch, second_is_retry_job):
    _channels(monkeypatch, whatsapp=True)
    sent: list[int] = []
    _gateway(monkeypatch, True, lambda: sent.append(1))
    with sessions() as db:
        row = _queued("x")
        db.add(row)
        db.commit()
        row_id = row.id

    # Both threads read the row as queued before either claims it.
    both_read = threading.Barrier(2)
    real_claim = notify_dispatch._send_claimed

    def claim_together(*args, **kwargs):
        both_read.wait(timeout=10)
        return real_claim(*args, **kwargs)

    monkeypatch.setattr(notify_dispatch, "_send_claimed", claim_together)
    errors: list[BaseException] = []

    def run(retry: bool) -> None:
        try:
            with sessions() as db:
                if retry:
                    notify_dispatch.retry_queued(db)
                else:
                    notify_dispatch.deliver_queued(db, row_id)
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=run, args=(r,)) for r in (False, second_is_retry_job)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert (errors, sent) == ([], [1])
    assert [r.status for r in _rows(sessions)] == ["sent"]


def test_an_sms_timeout_after_the_phone_accepted_is_sent_once(sessions, monkeypatch):
    _channels(monkeypatch, whatsapp=False)
    monkeypatch.setenv("GSSG_SMS_GATEWAY_URL", "http://phone")
    get_settings.cache_clear()
    requests: list[dict[str, object]] = []

    def accept_then_time_out(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        raise httpx.ReadTimeout("timed out", request=request)

    monkeypatch.setattr(sms_client, "_transport", httpx.MockTransport(accept_then_time_out))
    with sessions() as db:
        row = _press_send(db)
        assert (row.status, row.error) == ("failed", notify_dispatch._OUTCOME_UNKNOWN)
        assert [r["id"] for r in requests] == [row.idempotency_key]
        notify_dispatch.retry_queued(db, now=row.created_at + timedelta(days=1))
        assert not notify_dispatch._may_auto_send(db, "announcement_direct", "G1")
    assert len(requests) == 1


@pytest.mark.parametrize("sms", [False, True])
@pytest.mark.parametrize("automatic", [False, True])
def test_a_whatsapp_timeout_is_sent_once_on_one_channel(sessions, monkeypatch, sms, automatic):
    _channels(monkeypatch, whatsapp=True)
    monkeypatch.setenv("GSSG_SMS_ENABLED", "1" if sms else "0")
    get_settings.cache_clear()
    posts: list[str] = []
    texts: list[str] = []

    def gateway(request: httpx.Request) -> httpx.Response:
        posts.append(request.url.path)
        raise httpx.ReadTimeout("timed out", request=request)

    _gateway(monkeypatch, False, lambda: texts.append("sms"))
    monkeypatch.setattr(openwa_client, "_transport", httpx.MockTransport(gateway))
    with sessions() as db:
        if automatic:
            row = _queued("hello")
            row.event_ref = "announcement_direct:G1"
            db.add(row)
            db.commit()
            notify_dispatch.deliver_queued(db, row.id)
        else:
            _press_send(db)
        for minutes in (1, 6, 60 * 24):
            later = notify_dispatch._now() + timedelta(minutes=minutes)
            notify_dispatch.retry_queued(db, now=later)
        assert not notify_dispatch._may_auto_send(db, "announcement_direct", "G1")
    (row,) = _rows(sessions)
    assert (row.status, row.channel, row.error) == (
        "failed",
        "whatsapp",
        notify_dispatch._OUTCOME_UNKNOWN,
    )
    assert (len(posts), texts) == (1, [])
