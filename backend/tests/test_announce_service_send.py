# backend/tests/test_announce_service_send.py
"""TDD: announce_service group-list + fan-out send functions."""

from types import SimpleNamespace

import pytest
from sqlalchemy.exc import OperationalError

from app.db.models import GroupAnnouncement, GroupAnnouncementSend
from app.services import announce_service as a
from app.services import notify_dispatch


def _enabled(monkeypatch, on=True):
    monkeypatch.setattr(a, "get_settings", lambda: SimpleNamespace(openwa_enabled=on))


def test_send_text_to_each_group(db_session, monkeypatch):
    _enabled(monkeypatch)
    calls = []
    monkeypatch.setattr(
        a.openwa_client,
        "send_to_chat",
        lambda cid, txt, mentions=None: (
            calls.append((cid, txt))
            or a.openwa_client.SendResult(ok=True, message_id="m", error=None)
        ),
    )
    res = a.send_announcement(
        db_session,
        groups=[("1@g.us", "Alpha"), ("2@g.us", "Bravo")],
        text="notice",
        attachment=None,
        book_id=None,
        sent_by=3,
    )
    assert res.sent == 2 and res.failed == 0
    assert [c[0] for c in calls] == ["1@g.us", "2@g.us"]
    assert all(c[1] == "notice" for c in calls)

    announcement = db_session.get(GroupAnnouncement, res.announcement_id)
    assert announcement is not None
    assert announcement.attachment_kind == "none" and announcement.created_at is not None
    sends = db_session.query(GroupAnnouncementSend).filter_by(announcement_id=announcement.id)
    assert {(row.group_id, row.group_name, row.status) for row in sends} == {
        ("1@g.us", "Alpha", "sent"),
        ("2@g.us", "Bravo", "sent"),
    }


def test_send_file_when_attachment(db_session, monkeypatch):
    _enabled(monkeypatch)
    seen = {}
    monkeypatch.setattr(
        a.openwa_client,
        "send_file",
        lambda cid, *, data, filename, caption, mentions=None: (
            seen.update(cid=cid, filename=filename, caption=caption, n=len(data))
            or a.openwa_client.SendResult(ok=True, message_id="f", error=None)
        ),
    )
    res = a.send_announcement(
        db_session,
        groups=[("1@g.us", "Alpha")],
        text="see doc",
        attachment=a.Attachment(filename="x.pdf", data=b"PDF"),
        book_id=None,
        sent_by=1,
    )
    assert res.sent == 1
    assert seen == {"cid": "1@g.us", "filename": "x.pdf", "caption": "see doc", "n": 3}


def test_failed_group_recorded(db_session, monkeypatch):
    _enabled(monkeypatch)
    monkeypatch.setattr(
        a.openwa_client,
        "send_to_chat",
        lambda cid, txt, mentions=None: a.openwa_client.SendResult(
            ok=False, message_id=None, error="HTTP 500"
        ),
    )
    res = a.send_announcement(
        db_session,
        groups=[("1@g.us", "Alpha")],
        text="x",
        attachment=None,
        book_id=None,
        sent_by=None,
    )
    assert res.sent == 0 and res.failed == 1
    assert res.results[0].error == "HTTP 500"


def test_disabled_raises(db_session, monkeypatch):
    _enabled(monkeypatch, on=False)
    with pytest.raises(notify_dispatch.NotifyDisabledError):
        a.send_announcement(
            db_session,
            groups=[("1@g.us", "Alpha")],
            text="x",
            attachment=None,
            book_id=None,
            sent_by=None,
        )


def test_no_open_write_while_the_gateway_answers(db_session, monkeypatch):
    """Another user's save must not wait for WhatsApp."""
    _enabled(monkeypatch)
    writing = []

    def send(cid, txt, mentions=None):
        writing.append(db_session.connection().connection.driver_connection.in_transaction)
        return a.openwa_client.SendResult(ok=True, message_id="m", error=None)

    monkeypatch.setattr(a.openwa_client, "send_to_chat", send)
    a.send_announcement(
        db_session,
        groups=[("1@g.us", "Alpha"), ("2@g.us", "Bravo")],
        text="notice",
        attachment=None,
        book_id=None,
        sent_by=1,
    )
    assert writing == [False, False]


@pytest.mark.parametrize("busy_times", [1, 99])
def test_busy_database_after_the_send_is_not_a_failed_send(db_session, monkeypatch, busy_times):
    """An error here would make the operator send the message a second time."""
    _enabled(monkeypatch)
    commit, calls, sent = db_session.commit, [], []

    def busy_commit():
        calls.append(1)
        if 1 < len(calls) <= 1 + busy_times:  # the first commit saves the announcement
            raise OperationalError("COMMIT", {}, Exception("database is locked"))
        commit()

    monkeypatch.setattr(db_session, "commit", busy_commit)
    monkeypatch.setattr(
        a.openwa_client,
        "send_to_chat",
        lambda cid, txt, mentions=None: (
            sent.append(cid) or a.openwa_client.SendResult(ok=True, message_id="m", error=None)
        ),
    )
    res = a.send_announcement(
        db_session,
        groups=[("1@g.us", "Alpha"), ("2@g.us", "Bravo")],
        text="notice",
        attachment=None,
        book_id=None,
        sent_by=1,
    )
    # A group whose claim is not on record is not sent to: it could not be told
    # apart later from one that was never reached.
    reached = ["1@g.us", "2@g.us"] if busy_times == 1 else ["1@g.us"]
    assert (res.sent, res.failed, sent) == (len(reached), 2 - len(reached), reached)
    assert [r.error for r in res.results[len(reached) :]] == (
        [] if busy_times == 1 else ["Interrupted before sending; not sent"]
    )
    db_session.expire_all()
    saved = [row.status for row in db_session.query(GroupAnnouncementSend)]
    assert saved == (["sent", "sent"] if busy_times == 1 else ["queued", "queued"])
