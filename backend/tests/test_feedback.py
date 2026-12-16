"""App feedback: Submitter privacy, the Feedback inbox gate, status rules, unread and push.

Plan: mockups/plan/in-app-feedback.md. Requests run through the real
``get_current_user`` so the scoped-role route policy applies.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import Any

import pytest
from fastapi import BackgroundTasks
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
from app.schemas.feedback import FeedbackOwnerMessageCreate
from app.services import feedback_service, notification_service, push_service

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
        _db: Session,
        user_id: int,
        messages: dict[str, tuple[str, str]],
        url: str = "/",
        *,
        feedback: bool = False,
    ) -> int:
        assert feedback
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


def _post_current(client: TestClient, path: str, body: dict[str, Any] | None = None) -> Response:
    version = _ok(client.get(path.rsplit("/", 1)[0]))["version"]
    return client.post(path, json={"version": version, **(body or {})})


def _status(client: TestClient, sid: int, status: str, reason: str | None = None) -> Response:
    version = _ok(client.get(f"/api/v1/feedback/inbox/{sid}"))["version"]
    return client.post(
        f"/api/v1/feedback/inbox/{sid}/status",
        json={"status": status, "closure_reason": reason, "version": version},
    )


def _see(client: TestClient, side: str, detail: dict[str, Any]) -> None:
    seen = client.post(
        f"/api/v1/feedback/{side}/{detail['id']}/seen", json={"version": detail["version"]}
    )
    assert seen.status_code == 204, seen.text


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
        _post_current(
            owner,
            f"/api/v1/feedback/inbox/{mine['id']}/messages",
            {"kind": "owner_note", "body": SECRET_NOTE},
        )
    )
    _ok(
        _post_current(
            owner,
            f"/api/v1/feedback/inbox/{mine['id']}/messages",
            {"kind": "reply", "body": "It is under Leaves.", "link_path": "/leaves"},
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
        _post_current(client, f"/api/v1/feedback/mine/{mine['id']}/messages", {"body": "Thanks"}),
        _post_current(client, f"/api/v1/feedback/mine/{mine['id']}/withdraw"),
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
            '"priority"',
            '"first_response_at"',
            '"waiting_since"',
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
        ("POST", "/messages", {"body": "hello", "version": 1}),
        ("POST", "/withdraw", {"version": 1}),
        ("POST", "/reopen", {"body": "still broken", "version": 1}),
        ("POST", "/confirm", {"version": 1}),
        ("POST", "/seen", {"version": 1}),
    ],
)
def test_foreign_and_unknown_ids_are_404_on_submitter_routes(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    method: str,
    suffix: str,
    body: dict[str, str | int] | None,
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
    ("POST", "/api/v1/feedback/inbox/{id}/messages", {"kind": "reply", "body": "Hi", "version": 1}),
    ("POST", "/api/v1/feedback/inbox/{id}/status", {"status": "planned", "version": 1}),
    ("POST", "/api/v1/feedback/inbox/{id}/seen", {"version": 1}),
    (
        "POST",
        "/api/v1/feedback/inbox/{id}/triage",
        {"category": "leave", "priority": "high", "version": 1},
    ),
    ("POST", "/api/v1/feedback/inbox/{id}/related", {"other_id": 0}),
    ("DELETE", "/api/v1/feedback/inbox/{id}/related/{other}", None),
    ("POST", "/api/v1/feedback/inbox/{id}/briefs", {"issue_number": 412, "url": BRIEF_URL}),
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
            json={"issue_number": 412, "url": BRIEF_URL},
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
            body = {"issue_number": 413, "url": BRIEF_URL.replace("412", "413")}
        if body is not None and "version" in body:
            detail = _ok(owner.get(f"/api/v1/feedback/inbox/{first['id']}"))
            body = {**body, "version": detail["version"]}
        response = owner.request(method, path, json=body)
        if path.endswith("/seen"):
            assert response.status_code == 204, response.text
        else:
            _ok(response)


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
    _ok(_post_current(client, f"/api/v1/feedback/mine/{sid}/messages", {"body": "More detail"}))
    withdrawn = _ok(_post_current(client, f"/api/v1/feedback/mine/{sid}/withdraw"))
    assert (withdrawn["status"], withdrawn["closure_reason"]) == ("closed", "withdrawn")
    reopened = _ok(_post_current(client, f"/api/v1/feedback/mine/{sid}/reopen", {"body": "Still"}))
    assert reopened["status"] == "received"
    resolved = _ok(_status(client_for(admin), sid, "resolved"))
    visible = _ok(client.get(f"/api/v1/feedback/mine/{sid}"))
    assert visible["unread"] is True
    _see(client, "mine", visible)
    confirmed = _ok(
        client.post(f"/api/v1/feedback/mine/{sid}/confirm", json={"version": resolved["version"]})
    )
    assert confirmed["confirmed_at"] is not None
    reopened = _ok(_post_current(client, f"/api/v1/feedback/mine/{sid}/reopen", {"body": "No"}))
    assert reopened["status"] == "received"
    prefix = "INMATE_REPORTER" if role == "inmate_reporter" else "SCOPED_ROLE"
    _error(client.get("/api/v1/feedback/inbox"), 403, f"{prefix}_ROUTE_FORBIDDEN")
    _error(client.get(f"/api/v1/feedback/inbox/{sid}"), 403, f"{prefix}_ROUTE_FORBIDDEN")


# ─── Published general advice ──────────────────────────────────────────────────

_SOLUTIONS_PATH = "/api/v1/feedback/solutions"
_ADVICE = {
    "question_en": "Where can I find a saved request?",
    "question_ar": "أين أجد الطلب المحفوظ؟",
    "answer_en": "Open the requests list and filter for drafts.",
    "answer_ar": "افتح قائمة الطلبات واختر تصفية المسودات.",
}


def _solution_path(sid: int) -> str:
    return f"/api/v1/feedback/inbox/{sid}/solution"


def _solutions(client: TestClient) -> list[dict[str, Any]]:
    response = client.get(_SOLUTIONS_PATH)
    assert response.status_code == 200, response.text
    result: list[dict[str, Any]] = response.json()
    return result


def test_only_authored_general_advice_is_shared_with_all_signed_in_roles(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    sid = _create(submitter, kind="help_question")["id"]
    inbox = f"/api/v1/feedback/inbox/{sid}"
    for kind, text in (("reply", "Private reply"), ("owner_note", SECRET_NOTE)):
        _ok(_post_current(owner, f"{inbox}/messages", {"kind": kind, "body": text}))
    resolved = _ok(_status(owner, sid, "resolved"))
    assert resolved["solution"] is None
    assert _solutions(submitter) == []

    mine_path = f"/api/v1/feedback/mine/{sid}"
    _see(submitter, "mine", _ok(submitter.get(mine_path)))
    mine_before = _ok(submitter.get(mine_path))
    pushes.clear()
    path = _solution_path(sid)
    authored = _ADVICE | {"question_en": f"  {_ADVICE['question_en']}  "}
    published = _ok(_post_current(owner, path, authored | {"confirmed": True}))
    assert published == resolved | {
        "version": resolved["version"] + 1,
        "solution": _ADVICE | {"published": True},
    }

    [item] = _solutions(owner)
    assert 0 < item["id"] <= 2**53 - 1
    assert item["id"] != sid
    expected = _ADVICE | {"id": item["id"], "kind": "help_question"}
    assert item == expected

    anon = create_app()
    anon.dependency_overrides[get_db] = lambda: api_db
    _error(TestClient(anon).get(_SOLUTIONS_PATH), 401, "NOT_AUTHENTICATED")
    for role in ("manager", "inmate_reporter", "fleet_reporter", "operator"):
        staff = client_for(_user(api_db, f"{role}@x.ae", role=role))
        assert _solutions(staff) == [expected]
        body = {"version": published["version"]}
        assert staff.post(path, json=body | _ADVICE | {"confirmed": True}).status_code == 403
        assert staff.post(f"{path}/unpublish", json=body).status_code == 403
    assert _ok(owner.get(inbox)) == published

    revised = _ADVICE | {"answer_en": "Open Requests and select Drafts."}
    _error(
        owner.post(path, json=revised | {"version": resolved["version"], "confirmed": True}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    assert _solutions(submitter) == [expected]
    edited = _ok(_post_current(owner, path, revised | {"confirmed": True}))
    assert edited == published | {
        "version": published["version"] + 1,
        "solution": revised | {"published": True},
    }
    assert _solutions(submitter) == [expected | revised]

    unpublish = f"{path}/unpublish"
    _error(
        owner.post(unpublish, json={"version": published["version"]}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    assert _solutions(submitter) == [expected | revised]
    removed = _ok(owner.post(unpublish, json={"version": edited["version"]}))
    assert removed == edited | {
        "version": edited["version"] + 1,
        "solution": revised | {"published": False},
    }
    assert _solutions(submitter) == []
    _error(
        owner.post(unpublish, json={"version": removed["version"]}),
        409,
        "FEEDBACK_SOLUTION_NOT_PUBLISHED",
    )
    assert _ok(owner.get(inbox)) == removed
    assert _ok(submitter.get(mine_path)) == mine_before | {"version": removed["version"]}
    assert pushes == []


def test_solution_rejects_unconfirmed_blank_and_overlong_publications(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    sid = _create(submitter)["id"]
    _ok(_status(owner, sid, "resolved"))
    path = _solution_path(sid)
    limits = {
        "question_en": "Q" * 180,
        "question_ar": "س" * 180,
        "answer_en": "A" * 2000,
        "answer_ar": "ب" * 2000,
    }
    published = _ok(_post_current(owner, path, limits | {"confirmed": True}))
    before = _solutions(submitter)
    assert len(before) == 1 and before[0]["kind"] == "problem"
    body = _ADVICE | {"version": published["version"]}
    invalid = [
        body,
        body | {"confirmed": False},
        body | {"confirmed": 1},
        body | {"confirmed": "true"},
        body | {"confirmed": True, "submission_id": sid},
    ]
    confirmed = body | {"confirmed": True}
    for key, at_limit in limits.items():
        invalid.extend([confirmed | {key: "\t \n"}, confirmed | {key: at_limit + "x"}])
    for payload in invalid:
        response = owner.post(path, json=payload)
        assert response.status_code == 422, response.text
    assert _ok(owner.get(f"/api/v1/feedback/inbox/{sid}")) == published
    assert _solutions(submitter) == before


def test_solution_publication_requires_a_resolved_problem_or_help_question(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    problem = _create(submitter)
    improvement = _create(submitter, kind="improvement")
    _ok(_status(owner, improvement["id"], "resolved"))
    for sid in (problem["id"], improvement["id"]):
        path = _solution_path(sid)
        inbox = f"/api/v1/feedback/inbox/{sid}"
        before = _ok(owner.get(inbox))
        _error(
            _post_current(owner, path, _ADVICE | {"confirmed": True}),
            409,
            "FEEDBACK_SOLUTION_INELIGIBLE",
        )
        assert _ok(owner.get(inbox)) == before
    assert _solutions(submitter) == []


@pytest.mark.parametrize("reopened_by", ["owner", "submitter"])
def test_reopen_unpublishes_and_resolving_again_does_not_publish(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any], reopened_by: str
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    sid = _create(submitter)["id"]
    _ok(_status(owner, sid, "resolved"))
    path = _solution_path(sid)
    publish_body = _ADVICE | {"confirmed": True}
    _ok(_post_current(owner, path, publish_body))
    [item] = _solutions(submitter)

    if reopened_by == "owner":
        _ok(_status(owner, sid, "received"))
    else:
        reopened = _ok(
            _post_current(
                submitter, f"/api/v1/feedback/mine/{sid}/reopen", {"body": "Still broken"}
            )
        )
        assert reopened["status"] == "received"
        assert "solution" not in reopened
    assert _solutions(submitter) == []

    resolved_again = _ok(_status(owner, sid, "resolved"))
    assert resolved_again["solution"] == _ADVICE | {"published": False}
    assert _solutions(submitter) == []
    _ok(_post_current(owner, path, publish_body))
    assert _solutions(submitter) == [item]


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
    response = _post_current(client_for(alice), f"/api/v1/feedback/mine/{sid}/withdraw")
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
    assert _post_current(client, f"/api/v1/feedback/mine/{sid}/reopen", {}).status_code == 422
    assert (
        _post_current(client, f"/api/v1/feedback/mine/{sid}/reopen", {"body": "   "}).status_code
        == 422
    )
    response = _post_current(client, f"/api/v1/feedback/mine/{sid}/reopen", {"body": "Not fixed"})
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
        _ok(_post_current(client, f"/api/v1/feedback/mine/{sid}/messages", {"body": "a"}))["status"]
        == "planned"
    )
    _ok(_status(client_for(admin), sid, "waiting_for_reply"))
    body = _ok(_post_current(client, f"/api/v1/feedback/mine/{sid}/messages", {"body": "b"}))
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
        _post_current(client, f"/api/v1/feedback/mine/{sid}/messages", {"body": "c"}),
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
    response = _post_current(
        client_for(admin),
        f"/api/v1/feedback/inbox/{sid}/messages",
        {"kind": "reply", "body": "See here", "link_path": link_path},
    )
    assert response.status_code == (200 if ok else 422), response.text


def test_owner_note_cannot_carry_a_link(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    sid = _create(client_for(alice))["id"]
    response = _post_current(
        client_for(admin),
        f"/api/v1/feedback/inbox/{sid}/messages",
        {"kind": "owner_note", "body": "x", "link_path": "/leaves"},
    )
    assert response.status_code == 422


@pytest.mark.parametrize(
    ("issue_number", "url", "ok"),
    [
        (7, "https://github.com/janooh37-hue/sentinel/issues/7", True),
        (8, "https://github.com/janooh37-hue/sentinel/issues/7", False),
        (7, "https://github.com/another/repository/issues/7", False),
        (7, "https://github.com/janooh37-hue/sentinel/issues/latest", False),
        (7, "https://github.com/janooh37-hue/sentinel/pull/7", False),
        (7, "https://github.com/janooh37-hue/sentinel/issues/7?mode=edit", False),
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
            "version": 1,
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
        {"category": "payroll"},
        {"priority": "urgent"},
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
        ("/feedback/faq?q=private", "/feedback/faq"),
        ("/feedback/42", "/feedback/:id"),
        ("/books/123?x=1#y", "/books/:id"),
        ("/books/word-templates/3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b", "/books/word-templates/:id"),
        ("/employees/G1001", "/employees/:id"),
        ("/employees/ALPHA/edit", "/employees/:id/edit"),
        ("/services/General%20Book", "/services/:id"),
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
    initial = _ok(owner.get(f"/api/v1/feedback/inbox/{sid}"))
    assert initial["unread"] is True
    assert _counts(api_db, admin) == (0, 1)
    _see(owner, "inbox", initial)
    assert _counts(api_db, admin) == (0, 0)

    _ok(
        _post_current(
            owner, f"/api/v1/feedback/inbox/{sid}/messages", {"kind": "owner_note", "body": "n"}
        )
    )
    assert _counts(api_db, alice) == (0, 0)  # an Owner note is invisible, so never unread
    _ok(
        _post_current(
            owner, f"/api/v1/feedback/inbox/{sid}/messages", {"kind": "reply", "body": "r"}
        )
    )
    assert _counts(api_db, alice) == (1, 0)
    assert _ok(submitter.get("/api/v1/feedback/mine"))[0]["unread"] is True
    reply = _ok(submitter.get(f"/api/v1/feedback/mine/{sid}"))
    assert reply["unread"] is True
    assert _counts(api_db, alice) == (1, 0)
    _see(submitter, "mine", reply)
    assert _counts(api_db, alice) == (0, 0)

    planned = _ok(_status(owner, sid, "planned"))
    assert _counts(api_db, alice) == (1, 0)
    _see(submitter, "mine", planned)

    _ok(_post_current(submitter, f"/api/v1/feedback/mine/{sid}/messages", {"body": "more"}))
    assert _counts(api_db, admin) == (0, 1)
    _see(owner, "inbox", _ok(owner.get(f"/api/v1/feedback/inbox/{sid}")))
    _ok(_post_current(submitter, f"/api/v1/feedback/mine/{sid}/withdraw"))
    assert _counts(api_db, admin) == (0, 0)  # a withdrawal is pushed, not unread
    _ok(_post_current(submitter, f"/api/v1/feedback/mine/{sid}/reopen", {"body": "back"}))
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
    _see(owner, "inbox", _ok(owner.get(f"/api/v1/feedback/inbox/{new}")))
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
    mention = _create(submitter, summary=f"Same question as FB-{new:04d}")["id"]
    by_exact_ref = _ok(owner.get("/api/v1/feedback/inbox", params={"q": f"fb-{new:04d}"}))
    assert [i["id"] for i in by_exact_ref["items"]] == [new, mention]  # exact Ref outranks unread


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
        _post_current(
            owner, f"/api/v1/feedback/inbox/{sid}/messages", {"kind": "owner_note", "body": "n"}
        )
    )
    _ok(_status(owner, sid, "waiting_for_reply"))
    _ok(
        _post_current(
            owner,
            f"/api/v1/feedback/inbox/{sid}/messages",
            {"kind": "reply", "body": "SECRET-REPLY"},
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
        _ok(_post_current(submitter, path, body))
    assert sorted(uid for uid, _m, _u in pushes) == sorted([admin.id, second_admin.id] * 3)

    # The owner's own submissions never push the owner, and disabled Submitters get nothing.
    pushes.clear()
    own = _create(owner)["id"]
    assert [uid for uid, _m, _u in pushes] == [second_admin.id]
    pushes.clear()
    alice.status = "disabled"
    api_db.commit()
    _ok(
        _post_current(
            owner, f"/api/v1/feedback/inbox/{sid}/messages", {"kind": "reply", "body": "x"}
        )
    )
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


# ─── Versioned lifecycle ────────────────────────────────────────────────────────


def test_create_request_replays_without_a_duplicate_and_rejects_changed_payload(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    other = client_for(_user(api_db, "bob@x.ae"))
    _user(api_db, "admin@x.ae", role="admin")
    request_id = "00000000-0000-4000-8000-000000000001"

    created = _create(submitter, request_id=request_id, category="leave")
    replay = _create(submitter, request_id=request_id, category="leave")
    assert replay["id"] == created["id"]
    _error(
        submitter.post(
            "/api/v1/feedback", json=_payload(request_id=request_id, category="employees")
        ),
        409,
        "FEEDBACK_REQUEST_CONFLICT",
    )
    assert [item["id"] for item in _ok(submitter.get("/api/v1/feedback/mine"))] == [created["id"]]
    another = _create(other, request_id=request_id, category="leave")
    assert another["id"] != created["id"]
    assert [url for _, _, url in pushes] == [
        f"/feedback-inbox/{created['id']}",
        f"/feedback-inbox/{another['id']}",
    ]


def test_message_idempotency_precedes_version_and_status_and_keeps_actors_separate(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    created = _create(submitter)
    sid = created["id"]
    mine = f"/api/v1/feedback/mine/{sid}"
    inbox = f"/api/v1/feedback/inbox/{sid}"
    request_id = "00000000-0000-4000-8000-000000000001"
    for action in ("messages", "withdraw", "reopen"):
        assert (
            submitter.post(
                f"{mine}/{action}", json={"body": "No version"} if action != "withdraw" else {}
            ).status_code
            == 422
        )
    assert (
        owner.post(f"{inbox}/messages", json={"kind": "reply", "body": "No version"}).status_code
        == 422
    )
    body = {"body": "Still happening", "request_id": request_id, "version": created["version"]}
    reply = _ok(submitter.post(f"{mine}/messages", json=body))
    assert reply["version"] == created["version"] + 1
    _error(
        submitter.post(
            f"{mine}/messages",
            json={"body": "Another detail", "version": created["version"]},
        ),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )

    owner_body = body | {"kind": "reply", "link_path": "/leaves"}
    _error(owner.post(f"{inbox}/messages", json=owner_body), 409, "FEEDBACK_VERSION_CONFLICT")
    owner_body["version"] = reply["version"]
    pushes.clear()
    answered = _ok(owner.post(f"{inbox}/messages", json=owner_body))
    replay = _ok(owner.post(f"{inbox}/messages", json=owner_body))
    assert replay["version"] == answered["version"]
    assert [event["kind"] for event in replay["events"]] == ["submitter", "reply"]
    assert [url for _, _, url in pushes] == [f"/feedback/{sid}"]
    _error(
        owner.post(f"{inbox}/messages", json=owner_body | {"link_path": "/dashboard"}),
        409,
        "FEEDBACK_REQUEST_CONFLICT",
    )

    _error(
        owner.post(f"{inbox}/status", json={"status": "resolved", "version": reply["version"]}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    resolved = _ok(_status(owner, sid, "resolved"))
    pushes.clear()
    refreshed = _ok(submitter.get(mine))
    staff_replay = _ok(
        submitter.post(f"{mine}/messages", json=body | {"version": refreshed["version"]})
    )
    assert (staff_replay["status"], staff_replay["version"]) == ("resolved", resolved["version"])
    assert [event["kind"] for event in staff_replay["events"]] == [
        "submitter",
        "reply",
        "status_change",
    ]
    _error(
        submitter.post(f"{mine}/reopen", json=body | {"version": resolved["version"]}),
        409,
        "FEEDBACK_REQUEST_CONFLICT",
    )
    assert pushes == []
    reopen_body = body | {
        "request_id": "00000000-0000-4000-8000-000000000002",
        "version": resolved["version"],
    }
    reopened = _ok(submitter.post(f"{mine}/reopen", json=reopen_body))
    reopen_replay = _ok(submitter.post(f"{mine}/reopen", json=reopen_body))
    assert (reopen_replay["status"], reopen_replay["version"]) == ("received", reopened["version"])
    assert [event["kind"] for event in reopen_replay["events"]] == [
        "submitter",
        "reply",
        "status_change",
        "status_change",
        "submitter",
    ]
    assert [url for _, _, url in pushes] == [f"/feedback-inbox/{sid}"]


def test_seen_from_cached_version_cannot_clear_a_concurrent_reply(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    alice = _user(api_db, "alice@x.ae")
    admin = _user(api_db, "admin@x.ae", role="admin")
    submitter = client_for(alice)
    created = _create(submitter)
    sid = created["id"]
    path = f"/api/v1/feedback/mine/{sid}"
    cached = api_db.get(FeedbackSubmission, sid)
    assert cached is not None

    with Session(bind=api_db.get_bind()) as writer:
        current = feedback_service.owner_message(
            writer,
            admin,
            sid,
            FeedbackOwnerMessageCreate(
                kind="reply", body="Please try again", version=cached.version
            ),
            tasks=BackgroundTasks(),
        )
    _error(
        submitter.post(f"{path}/seen", json={"version": created["version"]}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    _error(
        submitter.post(f"{path}/withdraw", json={"version": created["version"]}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    visible = _ok(submitter.get(path))
    assert visible["unread"] is True
    assert visible["version"] == current.version
    _see(submitter, "mine", visible)
    acknowledged = _ok(submitter.get(path))
    assert acknowledged["unread"] is False
    assert acknowledged["version"] == current.version


def test_confirmation_requires_resolved_version_and_reopen_clears_it(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    created = _create(submitter)
    sid = created["id"]
    path = f"/api/v1/feedback/mine/{sid}"
    initial = {"version": created["version"]}
    _error(submitter.post(f"{path}/confirm", json=initial), 409, "FEEDBACK_CANNOT_CONFIRM")
    resolved = _ok(_status(owner, sid, "resolved"))
    _error(submitter.post(f"{path}/confirm", json=initial), 409, "FEEDBACK_VERSION_CONFLICT")
    confirmed = _ok(submitter.post(f"{path}/confirm", json={"version": resolved["version"]}))
    assert confirmed["status"] == "resolved"
    assert confirmed["confirmed_at"] is not None
    assert confirmed["can_reopen"] is True
    assert confirmed["version"] == resolved["version"] + 1
    owner_detail = _ok(owner.get(f"/api/v1/feedback/inbox/{sid}"))
    assert owner_detail["confirmed_at"] == confirmed["confirmed_at"]
    reopened = _ok(
        submitter.post(
            f"{path}/reopen", json={"version": confirmed["version"], "body": "Still affects me"}
        )
    )
    assert (reopened["status"], reopened["confirmed_at"]) == ("received", None)
    assert _ok(owner.get(f"/api/v1/feedback/inbox/{sid}"))["waiting_since"] is not None


def test_first_reply_waiting_clock_and_queue_overview(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instant = datetime(2026, 1, 1, 12)
    monkeypatch.setattr(feedback_service, "utcnow", lambda: instant)
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    inbox = "/api/v1/feedback/inbox"
    old = _create(submitter, category="leave")
    old_id = old["id"]
    instant += timedelta(hours=1)
    _ok(
        _post_current(
            submitter, f"/api/v1/feedback/mine/{old_id}/messages", {"body": "Still waiting"}
        )
    )
    assert _ok(owner.get(f"{inbox}/{old_id}"))["waiting_since"] == old["created_at"]

    instant += timedelta(hours=23)
    fresh = _create(submitter)
    sid = fresh["id"]
    note = _ok(
        owner.post(
            f"{inbox}/{sid}/messages",
            json={"kind": "owner_note", "body": "Checking", "version": fresh["version"]},
        )
    )
    assert note["first_response_at"] is None
    assert (note["version"], note["waiting_since"]) == (fresh["version"], fresh["created_at"])
    staff_view = _ok(submitter.get(f"/api/v1/feedback/mine/{sid}"))
    assert (staff_view["events"], staff_view["version"]) == ([], fresh["version"])

    triaged = _ok(
        owner.post(
            f"{inbox}/{sid}/triage",
            json={"version": fresh["version"], "category": "vehicles", "priority": "urgent"},
        )
    )
    assert triaged["version"] == fresh["version"] + 1
    staff_triaged = _ok(submitter.get(f"/api/v1/feedback/mine/{sid}"))
    assert staff_triaged["category"] == "vehicles"
    assert "priority" not in staff_triaged
    first = _ok(
        _post_current(
            owner, f"{inbox}/{sid}/messages", {"kind": "reply", "body": "We are looking at it"}
        )
    )
    assert first["first_response_at"] == first["events"][-1]["created_at"]
    assert first["waiting_since"] is None

    resolved_id = _create(submitter)["id"]
    _ok(_status(owner, resolved_id, "resolved"))
    overview = {"new": 2, "awaiting_response": 1, "overdue": 1, "resolved": 1}
    for params, expected_id in (
        ({"queue": "overdue"}, old_id),
        ({"queue": "awaiting_response"}, old_id),
        ({"queue": "resolved"}, resolved_id),
        ({"queue": "new", "category": "vehicles", "priority": "urgent"}, sid),
    ):
        page = _ok(owner.get(inbox, params=params))
        assert page["overview"] == overview
        assert [item["id"] for item in page["items"]] == [expected_id]
    assert (
        _ok(owner.get(inbox, params={"category": "vehicles", "priority": "normal"}))["total"] == 0
    )

    instant += timedelta(minutes=1)
    second = _ok(
        _post_current(owner, f"{inbox}/{sid}/messages", {"kind": "reply", "body": "An update"})
    )
    assert second["first_response_at"] == first["first_response_at"]
    waiting = _ok(_status(owner, old_id, "waiting_for_reply"))
    assert waiting["waiting_since"] is None
    staff_reply = _ok(
        _post_current(submitter, f"/api/v1/feedback/mine/{old_id}/messages", {"body": "Here it is"})
    )
    detail = _ok(owner.get(f"{inbox}/{old_id}"))
    assert detail["waiting_since"] == staff_reply["events"][-1]["created_at"]
    assert _ok(owner.get(inbox, params={"queue": "overdue"}))["total"] == 0


def test_owner_reopening_restarts_the_response_clock(
    api_db: Session,
    client_for: Callable[[User], TestClient],
    pushes: list[Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    instant = datetime(2026, 1, 1, 12)
    monkeypatch.setattr(feedback_service, "utcnow", lambda: instant)
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    sid = _create(client_for(_user(api_db, "alice@x.ae")))["id"]
    inbox = "/api/v1/feedback/inbox"
    _ok(_status(owner, sid, "resolved"))
    instant += timedelta(days=2)
    _ok(_status(owner, sid, "received"))
    waiting = _ok(owner.get(inbox, params={"queue": "awaiting_response"}))
    assert [item["id"] for item in waiting["items"]] == [sid]
    assert waiting["overview"]["overdue"] == 0

    instant += timedelta(hours=12)
    _ok(_status(owner, sid, "planned"))
    _ok(_status(owner, sid, "received"))
    instant += timedelta(hours=12)
    overdue = _ok(owner.get(inbox, params={"queue": "overdue"}))
    assert [item["id"] for item in overdue["items"]] == [sid]


def test_related_status_is_atomic_and_only_updates_selected_direct_links(
    api_db: Session, client_for: Callable[[User], TestClient], pushes: list[Any]
) -> None:
    submitter = client_for(_user(api_db, "alice@x.ae"))
    owner = client_for(_user(api_db, "admin@x.ae", role="admin"))
    a, b, c, d = (_create(submitter) for _ in range(4))
    inbox = "/api/v1/feedback/inbox"
    for root, related in ((a, b), (b, c), (a, d)):
        _ok(owner.post(f"{inbox}/{root['id']}/related", json={"other_id": related["id"]}))
    b_current = _ok(
        owner.post(
            f"{inbox}/{b['id']}/triage",
            json={"version": b["version"], "category": "leave", "priority": "high"},
        )
    )
    path = f"{inbox}/{a['id']}/status"
    assert owner.post(path, json={"status": "resolved"}).status_code == 422
    body = {"status": "resolved", "version": a["version"]}
    pushes.clear()
    _error(
        owner.post(path, json=body | {"related": [{"id": b["id"], "version": b["version"]}]}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    _error(
        owner.post(path, json=body | {"related": [{"id": c["id"], "version": c["version"]}]}),
        409,
        "FEEDBACK_INVALID_RELATED_TARGETS",
    )
    assert pushes == []
    untouched = _ok(owner.get(f"{inbox}/{a['id']}"))
    assert (untouched["status"], untouched["version"], untouched["events"]) == (
        "received",
        a["version"],
        [],
    )

    applied = _ok(
        owner.post(
            path, json=body | {"related": [{"id": b["id"], "version": b_current["version"]}]}
        )
    )
    assert (applied["status"], applied["version"]) == ("resolved", a["version"] + 1)
    related = {item["id"]: item for item in applied["related"]}
    assert (related[b["id"]]["status"], related[b["id"]]["version"]) == (
        "resolved",
        b_current["version"] + 1,
    )
    assert related[d["id"]]["status"] == "received"
    assert _ok(owner.get(f"{inbox}/{c['id']}"))["status"] == "received"
    assert {url for _, _, url in pushes} == {f"/feedback/{a['id']}", f"/feedback/{b['id']}"}

    _ok(_status(owner, d["id"], "resolved"))
    a, b, d = (
        _ok(
            _post_current(
                owner,
                _solution_path(target["id"]),
                _ADVICE | {"question_en": question, "confirmed": True},
            )
        )
        for target, question in ((a, "First solution"), (b, "Second solution"), (d, "Keep visible"))
    )
    previously_published = _solutions(submitter)
    before_rejected = [_ok(owner.get(f"{inbox}/{target['id']}")) for target in (a, b)]
    close = {"status": "closed", "closure_reason": "not_planned", "version": a["version"]}
    _error(
        owner.post(path, json=close | {"related": [{"id": b["id"], "version": b["version"] - 1}]}),
        409,
        "FEEDBACK_VERSION_CONFLICT",
    )
    assert _solutions(submitter) == previously_published
    assert [_ok(owner.get(f"{inbox}/{target['id']}")) for target in (a, b)] == before_rejected

    _ok(owner.post(path, json=close | {"related": [{"id": b["id"], "version": b["version"]}]}))
    [still_published] = _solutions(submitter)
    assert still_published["question_en"] == d["solution"]["question_en"]
    for target in (a, b):
        resolved = _ok(_status(owner, target["id"], "resolved"))
        assert resolved["solution"] == target["solution"] | {"published": False}
    assert _solutions(submitter) == [still_published]
