"""App feedback: Submitter privacy, the Feedback inbox gate, status rules, unread and push.

Plan: mockups/plan/in-app-feedback.md. Requests run through the real
``get_current_user`` so the scoped-role route policy applies.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy.orm import Session

from app.api.deps import get_optional_user
from app.core import git_info
from app.core.feedback import FEEDBACK_MANAGE_CAP, route_pattern
from app.core.permissions import CAPABILITIES, ROLE_DEFAULTS
from app.db.models import FeedbackSubmission, User
from app.db.session import get_db
from app.main import create_app
from app.services import notification_service, push_service

SECRET_NOTE = "owner-only note about payroll"
BRIEF_URL = "https://github.com/janooh37-hue/sentinel/issues/412"
OTHER_SUMMARY = "Another person's private summary"


def _user(db: Session, email: str, role: str = "operator", status: str = "active") -> User:
    user = User(email=email, password_hash="x", role=role, status=status)
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


@pytest.fixture()
def client_for(api_db: Session) -> Callable[[User], TestClient]:
    def make(user: User) -> TestClient:
        app = create_app()
        app.dependency_overrides[get_db] = lambda: api_db
        app.dependency_overrides[get_optional_user] = lambda: user
        return TestClient(app, raise_server_exceptions=True)

    return make


@pytest.fixture()
def pushes(monkeypatch: pytest.MonkeyPatch) -> list[tuple[int, dict[str, tuple[str, str]], str]]:
    sent: list[tuple[int, dict[str, tuple[str, str]], str]] = []

    def record(
        _db: Session, user_id: int, messages: dict[str, tuple[str, str]], url: str = "/"
    ) -> int:
        sent.append((user_id, messages, url))
        return 1

    monkeypatch.setattr(push_service, "send_to_user", record)
    return sent


def _payload(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "kind": "problem",
        "summary": "Leave form will not save",
        "body": "I pressed Save and nothing happened.",
        "stops_work": True,
        "route_pattern": "/leaves",
        "ui_language": "en",
        "viewport": "1280x800",
    }
    return base | overrides


def _ok(response: Response, status: int = 200) -> dict[str, Any]:
    assert response.status_code == status, response.text
    body: dict[str, Any] = response.json()
    return body


def _error(response: Response, status: int, code: str) -> None:
    assert response.status_code == status, response.text
    assert response.json()["error"]["code"] == code


def _create(client: TestClient, **overrides: Any) -> dict[str, Any]:
    return _ok(client.post("/api/v1/feedback", json=_payload(**overrides)), 201)


def _status(client: TestClient, sid: int, status: str, reason: str | None = None) -> Response:
    return client.post(
        f"/api/v1/feedback/inbox/{sid}/status",
        json={"status": status, "closure_reason": reason},
    )


# ─── Privacy ───────────────────────────────────────────────────────────────────


def test_submitter_never_sees_owner_notes_briefs_or_related_content(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    bob = _user(api_db, "bob@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    mine = _create(client_for(alice))
    other = _create(client_for(bob), summary=OTHER_SUMMARY)
    owner = client_for(admin)

    _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{mine['id']}/messages",
            json={"kind": "owner_note", "body": SECRET_NOTE},
        )
    )
    _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{mine['id']}/messages",
            json={"kind": "reply", "body": "It is under Leaves.", "link_path": "/leaves"},
        )
    )
    _ok(owner.post(f"/api/v1/feedback/inbox/{mine['id']}/related", json={"other_id": other["id"]}))
    _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{mine['id']}/briefs",
            json={"issue_number": 412, "url": BRIEF_URL},
        )
    )
    full = _ok(owner.get(f"/api/v1/feedback/inbox/{mine['id']}"))
    assert {event["kind"] for event in full["events"]} == {"owner_note", "reply"}
    assert [item["id"] for item in full["related"]] == [other["id"]]
    assert [brief["url"] for brief in full["briefs"]] == [BRIEF_URL]

    client = client_for(alice)
    responses = [
        client.get("/api/v1/feedback/mine"),
        client.get(f"/api/v1/feedback/mine/{mine['id']}"),
        client.post(f"/api/v1/feedback/mine/{mine['id']}/messages", json={"body": "Thanks"}),
        client.post(f"/api/v1/feedback/mine/{mine['id']}/withdraw"),
    ]
    for response in responses:
        assert response.status_code == 200, response.text
        text = response.text
        for leaked in (
            SECRET_NOTE,
            BRIEF_URL,
            OTHER_SUMMARY,
            "owner_note",
            '"briefs"',
            '"related"',
        ):
            assert leaked not in text

    listed = responses[0].json()
    assert [item["id"] for item in listed] == [mine["id"]]
    assert listed[0]["tracked_with_related"] is True
    detail = responses[1].json()
    assert [event["kind"] for event in detail["events"]] == ["reply"]
    assert detail["events"][0]["link_path"] == "/leaves"
    assert detail["events"][0]["by_submitter"] is False


@pytest.mark.parametrize(
    ("method", "suffix", "body"),
    [
        ("GET", "", None),
        ("POST", "/messages", {"body": "hello"}),
        ("POST", "/withdraw", None),
        ("POST", "/reopen", {"body": "still broken"}),
    ],
)
def test_foreign_and_unknown_ids_are_404_on_submitter_routes(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    method: str,
    suffix: str,
    body: dict[str, str] | None,
) -> None:
    alice = _user(api_db, "alice@x.ae")
    # Even the owner capability does not open someone else's submission here.
    admin = _user(api_db, "admin@x.ae", role="admin")
    foreign = _create(client_for(alice))
    client = client_for(admin)
    for sid in (foreign["id"], 999_999):
        response = client.request(method, f"/api/v1/feedback/mine/{sid}{suffix}", json=body)
        _error(response, 404, "FEEDBACK_NOT_FOUND")
    row = api_db.get(FeedbackSubmission, foreign["id"])
    assert row is not None
    api_db.refresh(row)
    assert row.status == "received"


# ─── The Feedback inbox gate ───────────────────────────────────────────────────

INBOX_ROUTES: list[tuple[str, str, dict[str, Any] | None]] = [
    ("GET", "/api/v1/feedback/inbox", None),
    ("GET", "/api/v1/feedback/inbox/{id}", None),
    ("POST", "/api/v1/feedback/inbox/{id}/messages", {"kind": "reply", "body": "Hi"}),
    ("POST", "/api/v1/feedback/inbox/{id}/status", {"status": "planned"}),
    ("POST", "/api/v1/feedback/inbox/{id}/related", {"other_id": 0}),
    ("DELETE", "/api/v1/feedback/inbox/{id}/related/{other}", None),
    ("POST", "/api/v1/feedback/inbox/{id}/briefs", {"issue_number": 1, "url": BRIEF_URL}),
    ("DELETE", "/api/v1/feedback/inbox/{id}/briefs/1", None),
]


def test_feedback_manage_is_sensitive_admin_only_and_not_requestable() -> None:
    capability = next(c for c in CAPABILITIES if c.id == FEEDBACK_MANAGE_CAP)
    assert capability.sensitive is True
    assert capability.requestable is False
    assert capability.label_ar and capability.description_ar
    holders = {role for role, caps in ROLE_DEFAULTS.items() if FEEDBACK_MANAGE_CAP in caps}
    assert holders == {"admin"}  # admin is "every capability", not a preset entry


@pytest.mark.parametrize("role", ["operator", "manager", "inmate_reporter", "fleet_reporter"])
def test_inbox_routes_are_403_without_feedback_manage(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any], role: str
) -> None:
    user = _user(api_db, f"{role}@x.ae", role=role)
    first = _create(client_for(user))
    second = _create(client_for(user))
    client = client_for(user)
    for method, template, body in INBOX_ROUTES:
        path = template.format(id=first["id"], other=second["id"])
        if body is not None and "other_id" in body:
            body = {"other_id": second["id"]}
        response = client.request(method, path, json=body)
        assert response.status_code == 403, (method, path, response.text)


def test_inbox_routes_work_with_feedback_manage(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    first = _create(client_for(alice))
    second = _create(client_for(alice))
    owner = client_for(admin)
    brief = _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{first['id']}/briefs",
            json={"issue_number": 1, "url": BRIEF_URL},
        )
    )["briefs"][0]
    _ok(
        owner.post(f"/api/v1/feedback/inbox/{first['id']}/related", json={"other_id": second["id"]})
    )
    for method, template, body in INBOX_ROUTES:
        path = template.format(id=first["id"], other=second["id"]).replace(
            "/briefs/1", f"/briefs/{brief['id']}"
        )
        if body is not None and "other_id" in body:
            continue  # linked above; a second link is a duplicate
        if method == "POST" and path.endswith("/briefs"):
            body = {"issue_number": 2, "url": BRIEF_URL.replace("412", "413")}
        _ok(owner.request(method, path, json=body))


# ─── Scoped roles ──────────────────────────────────────────────────────────────


@pytest.mark.parametrize("role", ["inmate_reporter", "fleet_reporter"])
def test_scoped_roles_use_their_own_feedback(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any], role: str
) -> None:
    reporter = _user(api_db, f"{role}@x.ae", role=role)
    admin = _user(api_db, "admin@x.ae", role="admin")
    client = client_for(reporter)
    created = _create(client)
    sid = created["id"]
    assert [item["id"] for item in _ok(client.get("/api/v1/feedback/mine"))] == [sid]
    _ok(client.get(f"/api/v1/feedback/mine/{sid}"))
    _ok(client.post(f"/api/v1/feedback/mine/{sid}/messages", json={"body": "More detail"}))
    withdrawn = _ok(client.post(f"/api/v1/feedback/mine/{sid}/withdraw"))
    assert (withdrawn["status"], withdrawn["closure_reason"]) == ("closed", "withdrawn")
    reopened = _ok(client.post(f"/api/v1/feedback/mine/{sid}/reopen", json={"body": "Still"}))
    assert reopened["status"] == "received"
    _ok(_status(client_for(admin), sid, "resolved"))
    assert (
        _ok(client.post(f"/api/v1/feedback/mine/{sid}/reopen", json={"body": "No"}))["status"]
        == "received"
    )
    prefix = "INMATE_REPORTER" if role == "inmate_reporter" else "SCOPED_ROLE"
    _error(client.get("/api/v1/feedback/inbox"), 403, f"{prefix}_ROUTE_FORBIDDEN")
    _error(client.get(f"/api/v1/feedback/inbox/{sid}"), 403, f"{prefix}_ROUTE_FORBIDDEN")


# ─── Status rules ──────────────────────────────────────────────────────────────


def test_owner_status_rules(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    owner = client_for(admin)

    _error(_status(owner, sid, "closed"), 400, "FEEDBACK_CLOSURE_REASON_REQUIRED")
    _error(_status(owner, sid, "closed", "withdrawn"), 400, "FEEDBACK_CLOSURE_REASON_RESERVED")
    for status in ("received", "waiting_for_reply", "planned", "awaiting_rollout", "resolved"):
        _error(
            _status(owner, sid, status, "not_planned"), 400, "FEEDBACK_CLOSURE_REASON_NOT_ALLOWED"
        )
    _error(_status(owner, sid, "received"), 409, "FEEDBACK_STATUS_UNCHANGED")

    closed = _ok(_status(owner, sid, "closed", "already_available"))
    assert (closed["status"], closed["closure_reason"]) == ("closed", "already_available")
    event = closed["events"][-1]
    assert (event["kind"], event["from_status"], event["to_status"], event["closure_reason"]) == (
        "status_change",
        "received",
        "closed",
        "already_available",
    )
    assert event["actor_user_id"] == admin.id
    reopened = _ok(_status(owner, sid, "planned"))
    assert (reopened["status"], reopened["closure_reason"]) == ("planned", None)


@pytest.mark.parametrize(
    ("status", "reason", "allowed"),
    [
        ("received", None, True),
        ("waiting_for_reply", None, True),
        ("planned", None, True),
        ("awaiting_rollout", None, False),
        ("resolved", None, False),
        ("closed", "not_planned", False),
    ],
)
def test_submitter_withdraw_only_from_open_statuses(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    status: str,
    reason: str | None,
    allowed: bool,
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    if status != "received":
        _ok(_status(client_for(admin), sid, status, reason))
    response = client_for(alice).post(f"/api/v1/feedback/mine/{sid}/withdraw")
    if allowed:
        body = _ok(response)
        assert (body["status"], body["closure_reason"]) == ("closed", "withdrawn")
        assert body["can_reopen"] is True and body["can_withdraw"] is False
    else:
        _error(response, 409, "FEEDBACK_CANNOT_WITHDRAW")


@pytest.mark.parametrize(
    ("status", "reason", "allowed"),
    [
        ("received", None, False),
        ("waiting_for_reply", None, False),
        ("planned", None, False),
        ("awaiting_rollout", None, False),
        ("resolved", None, True),
        ("closed", "not_about_the_app", True),
    ],
)
def test_submitter_reopen_only_from_resolved_or_closed(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    status: str,
    reason: str | None,
    allowed: bool,
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    if status != "received":
        _ok(_status(client_for(admin), sid, status, reason))
    client = client_for(alice)
    # A reopen always needs the Submitter's message.
    assert client.post(f"/api/v1/feedback/mine/{sid}/reopen", json={}).status_code == 422
    assert (
        client.post(f"/api/v1/feedback/mine/{sid}/reopen", json={"body": "   "}).status_code == 422
    )
    response = client.post(f"/api/v1/feedback/mine/{sid}/reopen", json={"body": "Not fixed"})
    if allowed:
        body = _ok(response)
        assert (body["status"], body["closure_reason"]) == ("received", None)
        assert [e["kind"] for e in body["events"][-2:]] == ["status_change", "submitter"]
        assert body["events"][-1]["body"] == "Not fixed"
    else:
        _error(response, 409, "FEEDBACK_CANNOT_REOPEN")


def test_submitter_reply_returns_waiting_for_reply_to_received(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    client = client_for(alice)
    sid = _create(client)["id"]
    _ok(_status(client_for(admin), sid, "planned"))
    assert (
        _ok(client.post(f"/api/v1/feedback/mine/{sid}/messages", json={"body": "a"}))["status"]
        == "planned"
    )
    _ok(_status(client_for(admin), sid, "waiting_for_reply"))
    body = _ok(client.post(f"/api/v1/feedback/mine/{sid}/messages", json={"body": "b"}))
    assert body["status"] == "received"
    last = body["events"][-1]
    assert (last["kind"], last["from_status"], last["to_status"], last["by_submitter"]) == (
        "status_change",
        "waiting_for_reply",
        "received",
        True,
    )
    _ok(_status(client_for(admin), sid, "resolved"))
    _error(
        client.post(f"/api/v1/feedback/mine/{sid}/messages", json={"body": "c"}),
        409,
        "FEEDBACK_NOT_OPEN",
    )


# ─── Validation ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("link_path", "ok"),
    [
        ("/leaves", True),
        ("/feedback/12?tab=mine#top", True),
        ("//evil.example", False),
        ("https://evil.example/leaves", False),
        ("javascript:alert(1)", False),
        ("leaves", False),
        ("/\\evil.example", False),
        ("/leaves page", False),
        ("/" + "a" * 300, False),
    ],
)
def test_reply_link_path_must_be_an_in_app_path(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    link_path: str,
    ok: bool,
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    response = client_for(admin).post(
        f"/api/v1/feedback/inbox/{sid}/messages",
        json={"kind": "reply", "body": "See here", "link_path": link_path},
    )
    assert response.status_code == (200 if ok else 422), response.text


def test_owner_note_cannot_carry_a_link(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    response = client_for(admin).post(
        f"/api/v1/feedback/inbox/{sid}/messages",
        json={"kind": "owner_note", "body": "x", "link_path": "/leaves"},
    )
    assert response.status_code == 422


@pytest.mark.parametrize(
    ("issue_number", "url", "ok"),
    [
        (7, "https://github.com/janooh37-hue/sentinel/issues/7", True),
        (7, "http://github.com/janooh37-hue/sentinel/issues/7", False),
        (7, "https://github.com.evil.example/issues/7", False),
        (7, "https://gist.github.com/x/7", False),
        (7, "https://user@github.com/x/issues/7", False),
        (7, "javascript:alert(1)", False),
        (0, "https://github.com/janooh37-hue/sentinel/issues/7", False),
    ],
)
def test_brief_links_must_be_github_urls(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    issue_number: int,
    url: str,
    ok: bool,
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    owner = client_for(admin)
    response = owner.post(
        f"/api/v1/feedback/inbox/{sid}/briefs", json={"issue_number": issue_number, "url": url}
    )
    assert response.status_code == (200 if ok else 422), response.text
    if ok:
        # Recording a brief never changes the Feedback status; a repeat is refused.
        assert response.json()["status"] == "received"
        _error(
            owner.post(
                f"/api/v1/feedback/inbox/{sid}/briefs",
                json={"issue_number": issue_number, "url": url},
            ),
            409,
            "FEEDBACK_BRIEF_EXISTS",
        )


def test_related_links_are_symmetric_unique_and_undoable(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    a = _create(client_for(alice))["id"]
    b = _create(client_for(alice), summary="Second one")["id"]
    owner = client_for(admin)
    _error(
        owner.post(f"/api/v1/feedback/inbox/{a}/related", json={"other_id": a}),
        400,
        "FEEDBACK_SELF_LINK",
    )
    _error(
        owner.post(f"/api/v1/feedback/inbox/{a}/related", json={"other_id": 999_999}),
        404,
        "FEEDBACK_NOT_FOUND",
    )
    linked = _ok(owner.post(f"/api/v1/feedback/inbox/{b}/related", json={"other_id": a}))
    assert linked["related"] == [
        {
            "id": a,
            "ref": f"FB-{a:04d}",
            "summary": "Leave form will not save",
            "status": "received",
            "closure_reason": None,
        }
    ]
    assert [r["id"] for r in _ok(owner.get(f"/api/v1/feedback/inbox/{a}"))["related"]] == [b]
    _error(
        owner.post(f"/api/v1/feedback/inbox/{a}/related", json={"other_id": b}),
        409,
        "FEEDBACK_ALREADY_RELATED",
    )
    assert _ok(owner.delete(f"/api/v1/feedback/inbox/{a}/related/{b}"))["related"] == []
    _error(
        owner.delete(f"/api/v1/feedback/inbox/{a}/related/{b}"),
        404,
        "FEEDBACK_RELATION_NOT_FOUND",
    )
    assert _ok(client_for(alice).get(f"/api/v1/feedback/mine/{a}"))["tracked_with_related"] is False


@pytest.mark.parametrize(
    "overrides",
    [
        {"summary": ""},
        {"summary": "x" * 121},
        {"body": "x" * 4001},
        {"kind": "bug"},
        {"ui_language": "fr"},
        {"viewport": "wide"},
        {"route_pattern": "leaves"},
        {"error_message": "x" * 501},
        {"crash_report_id": "../../etc"},
        {"app_commit": "deadbeef"},
        {"user_agent": "spoofed"},
        {"dom": "<html>"},
    ],
)
def test_create_rejects_out_of_contract_input(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    overrides: dict[str, Any],
) -> None:
    alice = _user(api_db, "alice@x.ae")
    response = client_for(alice).post("/api/v1/feedback", json=_payload(**overrides))
    assert response.status_code == 422, response.text


def test_context_capture_stores_only_the_listed_fields(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(git_info, "app_commit", lambda: "abc1234")
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    created = _ok(
        client_for(alice).post(
            "/api/v1/feedback",
            json=_payload(
                kind="improvement",
                stops_work=True,
                route_pattern="/employees/G1001/edit?tab=leaves#top",
                ui_language="ar",
                crash_report_id="20261210T113412Z",
                error_message="TypeError: x is undefined",
            ),
            headers={"User-Agent": "U" * 400},
        ),
        201,
    )
    detail = _ok(client_for(admin).get(f"/api/v1/feedback/inbox/{created['id']}"))
    assert detail["context"] == {
        "route_pattern": "/employees/:id/edit",
        "ui_language": "ar",
        "viewport": "1280x800",
        "crash_report_id": "20261210T113412Z",
        "error_message": "TypeError: x is undefined",
        "app_commit": "abc1234",
        "user_agent": "U" * 300,
    }
    # stops_work only means something for a Problem.
    assert detail["stops_work"] is False
    assert detail["ref"] == f"FB-{created['id']:04d}"


@pytest.mark.parametrize(
    ("path", "pattern"),
    [
        ("/leaves", "/leaves"),
        ("/books/123?x=1#y", "/books/:id"),
        ("/books/word-templates/3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b", "/books/word-templates/:id"),
        ("/employees/G1001", "/employees/:id"),
        ("/services/General%20Book", "/services/General%20Book"),
    ],
)
def test_route_pattern_strips_query_hash_and_record_ids(path: str, pattern: str) -> None:
    assert route_pattern(path) == pattern


# ─── Unread, bell counts and push ──────────────────────────────────────────────


def _counts(db: Session, user: User) -> tuple[int, int]:
    db.expire_all()
    counts = notification_service.relevant_counts(db, user)
    return counts.feedback_mine, counts.feedback_inbox


def test_unread_flags_and_bell_counts(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    submitter, owner = client_for(alice), client_for(admin)
    sid = _create(submitter)["id"]

    assert _counts(api_db, alice) == (0, 0)  # no inbox count without feedback.manage
    assert _counts(api_db, admin) == (0, 1)
    assert _ok(owner.get("/api/v1/feedback/inbox"))["items"][0]["unread"] is True
    _ok(owner.get(f"/api/v1/feedback/inbox/{sid}"))
    assert _counts(api_db, admin) == (0, 0)

    _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{sid}/messages", json={"kind": "owner_note", "body": "n"}
        )
    )
    assert _counts(api_db, alice) == (0, 0)  # an Owner note is invisible, so never unread
    _ok(owner.post(f"/api/v1/feedback/inbox/{sid}/messages", json={"kind": "reply", "body": "r"}))
    assert _counts(api_db, alice) == (1, 0)
    assert _ok(submitter.get("/api/v1/feedback/mine"))[0]["unread"] is True
    assert _ok(submitter.get(f"/api/v1/feedback/mine/{sid}"))["unread"] is False
    assert _counts(api_db, alice) == (0, 0)

    _ok(_status(owner, sid, "planned"))
    assert _counts(api_db, alice) == (1, 0)
    _ok(submitter.get(f"/api/v1/feedback/mine/{sid}"))

    _ok(submitter.post(f"/api/v1/feedback/mine/{sid}/messages", json={"body": "more"}))
    assert _counts(api_db, admin) == (0, 1)
    _ok(owner.get(f"/api/v1/feedback/inbox/{sid}"))
    _ok(submitter.post(f"/api/v1/feedback/mine/{sid}/withdraw"))
    assert _counts(api_db, admin) == (0, 0)  # a withdrawal is pushed, not unread
    _ok(submitter.post(f"/api/v1/feedback/mine/{sid}/reopen", json={"body": "back"}))
    assert _counts(api_db, admin) == (0, 1)
    assert _counts(api_db, alice) == (0, 0)  # own actions never make one's own item unread


def test_inbox_orders_unread_first_and_filters(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    submitter, owner = client_for(alice), client_for(admin)
    old = _create(submitter, summary="Printing is slow")["id"]
    new = _create(submitter, kind="help_question", summary="How do I add 100% leave?")["id"]
    _ok(owner.get(f"/api/v1/feedback/inbox/{new}"))  # seen: newest, but no longer unread
    assert [i["id"] for i in _ok(owner.get("/api/v1/feedback/inbox"))["items"]] == [old, new]
    page = _ok(owner.get("/api/v1/feedback/inbox", params={"unread": "false"}))
    assert ([i["id"] for i in page["items"]], page["total"]) == ([new], 1)
    by_kind = _ok(owner.get("/api/v1/feedback/inbox", params={"kind": "help_question"}))
    assert [i["id"] for i in by_kind["items"]] == [new]
    by_text = _ok(owner.get("/api/v1/feedback/inbox", params={"q": "100%"}))
    assert [i["id"] for i in by_text["items"]] == [new]  # % is literal, not a wildcard
    by_ref = _ok(owner.get("/api/v1/feedback/inbox", params={"q": f"fb-{old:04d}"}))
    assert [i["id"] for i in by_ref["items"]] == [old]
    by_route = _ok(owner.get("/api/v1/feedback/inbox", params={"route_pattern": "/nowhere"}))
    assert by_route["items"] == []
    by_status = _ok(owner.get("/api/v1/feedback/inbox", params={"status": "received"}))
    assert by_status["total"] == 2


def test_pushes_reach_the_right_users_with_no_submission_text(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    second_admin = _user(api_db, "admin2@x.ae", role="admin")
    _user(api_db, "gone@x.ae", role="admin", status="disabled")
    _user(api_db, "manager@x.ae", role="manager")
    submitter, owner = client_for(alice), client_for(admin)

    sid = _create(submitter, summary="SECRET-SUMMARY", body="SECRET-BODY")["id"]
    assert sorted((uid, url) for uid, _m, url in pushes) == [
        (admin.id, f"/feedback-inbox/{sid}"),
        (second_admin.id, f"/feedback-inbox/{sid}"),
    ]
    pushes.clear()

    _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{sid}/messages", json={"kind": "owner_note", "body": "n"}
        )
    )
    _ok(_status(owner, sid, "waiting_for_reply"))
    _ok(
        owner.post(
            f"/api/v1/feedback/inbox/{sid}/messages", json={"kind": "reply", "body": "SECRET-REPLY"}
        )
    )
    assert [(uid, url) for uid, _m, url in pushes] == [
        (alice.id, f"/feedback/{sid}"),
        (alice.id, f"/feedback/{sid}"),
    ]
    pushes.clear()
    _ok(_status(owner, sid, "received"))
    assert pushes == []  # a return to Received is not announced

    for path, body in (
        (f"/api/v1/feedback/mine/{sid}/messages", {"body": "SECRET-MORE"}),
        (f"/api/v1/feedback/mine/{sid}/withdraw", None),
        (f"/api/v1/feedback/mine/{sid}/reopen", {"body": "SECRET-REOPEN"}),
    ):
        _ok(submitter.post(path, json=body))
    assert sorted(uid for uid, _m, _u in pushes) == sorted([admin.id, second_admin.id] * 3)

    # The owner's own submissions never push the owner, and disabled Submitters get nothing.
    pushes.clear()
    own = _create(owner)["id"]
    assert [uid for uid, _m, _u in pushes] == [second_admin.id]
    pushes.clear()
    alice.status = "disabled"
    api_db.commit()
    _ok(owner.post(f"/api/v1/feedback/inbox/{sid}/messages", json={"kind": "reply", "body": "x"}))
    _ok(_status(owner, sid, "planned"))
    assert pushes == []
    assert own


def test_push_copy_names_only_ref_kind_and_status(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice), summary="SECRET-SUMMARY", body="SECRET-BODY")["id"]
    _ok(_status(client_for(admin), sid, "closed", "not_planned"))
    ref = f"\u2068FB-{sid:04d}\u2069"
    assert [messages for _uid, messages, _url in pushes] == [
        {
            "en": ("GSSG Manager", f"New feedback\n{ref} · Problem"),
            "ar": ("GSSG Manager", f"ملاحظة جديدة\n{ref} · مشكلة"),
        },
        {
            "en": (
                "GSSG Manager",
                f"Update on your feedback: Closed · Not planned\n{ref} · Problem",
            ),
            "ar": ("GSSG Manager", f"تحديث على ملاحظتك: مغلقة · غير مخطط لها\n{ref} · مشكلة"),
        },
    ]
    assert "SECRET" not in json.dumps(pushes)
