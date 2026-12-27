"""A group announcement is on record before it is sent, group by group."""

from __future__ import annotations

import sqlite3
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker

from app.config import get_settings
from app.db.models import (
    Base,
    Employee,
    GroupAnnouncement,
    GroupAnnouncementSend,
    OutboundMessage,
)
from app.db.session import attach_sqlite_pragmas
from app.services import announce_service, notify_dispatch, openwa_client, scheduler_service

GROUPS = [("1@g.us", "A"), ("2@g.us", "B"), ("3@g.us", "C")]


class Stopped(BaseException):
    """The process dies: nothing after the gateway call runs."""


@pytest.fixture()
def sessions(tmp_path, monkeypatch):
    """A file database, so a second session sees only what was committed."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'announce.db'}", connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(engine, wal=False)
    Base.metadata.create_all(engine)
    monkeypatch.setenv("GSSG_OPENWA_ENABLED", "1")
    get_settings.cache_clear()
    yield sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    get_settings.cache_clear()
    engine.dispose()


def _states(sessions) -> list[tuple[str, str | None]]:
    with sessions() as db:
        rows = db.scalars(select(GroupAnnouncementSend).order_by(GroupAnnouncementSend.id))
        return [(row.status, row.error) for row in rows]


def _announce(db):
    return announce_service.send_announcement(
        db, groups=GROUPS, text="notice", attachment=None, book_id=None, sent_by=1
    )


def test_a_broadcast_stopped_halfway_keeps_what_happened(sessions, monkeypatch):
    seen: list[list[str]] = []
    jobs: list[int] = []

    def send(chat_id, text, mentions=None):
        seen.append([status for status, _ in _states(sessions)])
        # The retry job running meanwhile must leave the live broadcast alone.
        with sessions() as db:
            jobs.append(announce_service.fail_interrupted_sends(db))
        if chat_id == "2@g.us":
            raise Stopped
        return openwa_client.SendResult(ok=True, message_id="m")

    monkeypatch.setattr(openwa_client, "send_to_chat", send)
    with sessions() as db, pytest.raises(Stopped):
        _announce(db)
    assert seen == [["queued", "queued", "queued"], ["sent", "queued", "queued"]]
    assert jobs == [0, 0]
    assert [status for status, _ in _states(sessions)] == ["sent", "queued", "queued"]

    with sessions() as db:
        claimed = db.scalars(select(GroupAnnouncementSend.claimed_at)).all()
        later = max(t for t in claimed if t) + notify_dispatch.CLAIM_TIMEOUT + timedelta(seconds=1)
        assert announce_service.fail_interrupted_sends(db, now=later) == 2
        assert announce_service.fail_interrupted_sends(db, now=later) == 0
    assert _states(sessions) == [
        ("sent", None),
        ("failed", notify_dispatch._OUTCOME_UNKNOWN),
        ("failed", "Interrupted before sending; not sent"),  # never reached
    ]


def test_the_scheduler_job_closes_interrupted_sends(sessions, monkeypatch):
    with sessions() as db:
        parent = GroupAnnouncement(body="x", created_at=notify_dispatch._now() - timedelta(hours=1))
        db.add(parent)
        db.flush()
        db.add(
            GroupAnnouncementSend(
                announcement_id=parent.id, group_id="1@g.us", group_name="A", status="queued"
            )
        )
        db.commit()
    monkeypatch.setattr(scheduler_service, "SessionLocal", sessions)
    scheduler_service._run_notify_retry()
    assert _states(sessions) == [("failed", "Interrupted before sending; not sent")]


def test_a_group_post_that_timed_out_is_not_posted_again(sessions, monkeypatch):
    requests: list[httpx.Request] = []

    def accept_then_time_out(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        raise httpx.ReadTimeout("timed out", request=request)

    monkeypatch.setattr(openwa_client, "_transport", httpx.MockTransport(accept_then_time_out))
    with sessions() as db:
        result = _announce(db)
    assert (result.sent, result.failed, len(requests)) == (0, 3, 3)
    unknown = "Interrupted while sending; outcome unknown"
    assert [r.error for r in result.results] == [unknown] * 3
    assert _states(sessions) == [("failed", unknown)] * 3


def test_a_file_sent_to_one_employee_is_on_record_before_the_call(sessions, monkeypatch):
    with sessions() as db:
        db.add(Employee(id="G1", name_en="One", contact="0501234567", status="Active"))
        db.commit()
    seen: list[tuple[str, str | None]] = []

    def die(chat_id, **_):
        with sessions() as db:
            seen.extend((r.status, r.body) for r in db.scalars(select(OutboundMessage)))
        raise Stopped

    monkeypatch.setattr(openwa_client, "send_file", die)
    with sessions() as db, pytest.raises(Stopped):
        announce_service.send_direct_announcement(
            db,
            employee_ids=["G1"],
            text="see file",
            attachment=announce_service.Attachment(filename="x.pdf", data=b"%PDF"),
            sent_by=1,
        )
    assert seen == [("queued", "see file")]
    with sessions() as db:
        later = notify_dispatch._now() + notify_dispatch.CLAIM_TIMEOUT + timedelta(seconds=1)
        assert notify_dispatch.retry_queued(db, now=later) == 1
        row = db.scalars(select(OutboundMessage)).one()
        assert (row.status, row.error) == ("failed", notify_dispatch._OUTCOME_UNKNOWN)


def _busy_quickly(sessions) -> sqlite3.Connection:
    """A second writer's connection; the app's own gives up after 100 ms, not 5 s."""
    engine = sessions.kw["bind"]
    event.listen(engine, "connect", lambda c, _: c.execute("PRAGMA busy_timeout=100"))
    engine.dispose()
    return sqlite3.connect(engine.url.database, isolation_level=None)


def _two_employees(sessions, monkeypatch) -> None:
    with sessions() as db:
        for number in (1, 2):
            db.add(
                Employee(
                    id=f"G{number}",
                    name_en=f"N{number}",
                    contact=f"050123456{number}",
                    status="Active",
                )
            )
        db.commit()
    monkeypatch.setattr(openwa_client, "is_registered", lambda phone: True)


_PDF = announce_service.Attachment(filename="x.pdf", data=b"%PDF")


def _direct(db, attachment, employee_ids=("G1", "G2")):
    try:
        return announce_service.send_direct_announcement(
            db, employee_ids=list(employee_ids), text="t", attachment=attachment, sent_by=1
        )
    except Exception as exc:
        pytest.fail(f"the broadcast stopped: {exc!r}")


@pytest.mark.parametrize("attachment", [None, _PDF], ids=["text", "file"])
def test_a_busy_database_fails_one_employee_not_the_broadcast(sessions, monkeypatch, attachment):
    _two_employees(sessions, monkeypatch)
    lock = _busy_quickly(sessions)
    called: list[str] = []

    def answer(chat_id, *_args, **_kwargs):
        called.append(chat_id)
        return openwa_client.SendResult(ok=True, message_id="m")

    monkeypatch.setattr(openwa_client, "send", answer)
    monkeypatch.setattr(openwa_client, "send_file", answer)
    log_row, tries = notify_dispatch._log_row, []

    def busy_once(db, **kw):
        tries.append(1)
        if len(tries) == 2:
            lock.execute("ROLLBACK")
        return log_row(db, **kw)

    monkeypatch.setattr(notify_dispatch, "_log_row", busy_once)
    lock.execute("BEGIN IMMEDIATE")
    with sessions() as db:
        results = _direct(db, attachment)
    lock.close()

    assert [(r.employee_id, r.ok) for r in results] == [("G1", False), ("G2", True)]
    assert "locked" in results[0].error
    assert len(called) == 1


@pytest.mark.parametrize("attachment", [None, _PDF], ids=["text", "file"])
def test_a_direct_message_whose_outcome_cannot_be_saved_is_not_failed(
    sessions, monkeypatch, attachment
):
    """Saying it failed would make the operator send a second copy."""
    _two_employees(sessions, monkeypatch)
    lock = _busy_quickly(sessions)
    monkeypatch.setattr(notify_dispatch, "_WRITE_TRIES", 1)

    def answer_then_block(*_args, **_kwargs):
        if not lock.in_transaction:
            lock.execute("BEGIN IMMEDIATE")
        return openwa_client.SendResult(ok=True, message_id="m")

    monkeypatch.setattr(openwa_client, "send", answer_then_block)
    monkeypatch.setattr(openwa_client, "send_file", answer_then_block)
    with sessions() as db:
        first = _direct(db, attachment, ["G1"])[0]
    lock.close()

    assert (first.ok, first.error) == (False, "Interrupted while sending; outcome unknown")


def test_a_broadcast_to_no_groups_is_empty_and_records_nothing(sessions):
    with sessions() as db:
        try:
            result = announce_service.send_announcement(
                db, groups=[], text="t", attachment=None, book_id=None, sent_by=1
            )
        except Exception as exc:
            pytest.fail(f"no groups: {exc!r}")
    assert (result.announcement_id, result.sent, result.failed, result.results) == (None, 0, 0, [])
    with sessions() as db:
        assert db.scalars(select(GroupAnnouncement)).all() == []
