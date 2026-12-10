"""App feedback vocabulary: kinds, Feedback statuses, Closure reasons and rules.

Terms follow CONTEXT.md ("App feedback"); storage and the GitHub boundary follow
ADR 0012. A Feedback submission is never called a ticket, issue, report or
request.
"""

from __future__ import annotations

import re
from typing import Final, Literal, get_args

FEEDBACK_MANAGE_CAP: Final[str] = "feedback.manage"

FeedbackKind = Literal["problem", "improvement", "help_question"]
FeedbackStatus = Literal[
    "received", "waiting_for_reply", "planned", "awaiting_rollout", "resolved", "closed"
]
ClosureReason = Literal["already_available", "not_planned", "not_about_the_app", "withdrawn"]
#: Timeline entries: the Submitter's words, an owner Reply, an Owner note, a status change.
FeedbackEventKind = Literal["submitter", "reply", "owner_note", "status_change"]

FEEDBACK_KINDS: Final[tuple[str, ...]] = get_args(FeedbackKind)
FEEDBACK_STATUSES: Final[tuple[str, ...]] = get_args(FeedbackStatus)
CLOSURE_REASONS: Final[tuple[str, ...]] = get_args(ClosureReason)
FEEDBACK_EVENT_KINDS: Final[tuple[str, ...]] = get_args(FeedbackEventKind)

#: Only the Submitter withdraws; the owner closes with one of the others.
SUBMITTER_CLOSURE_REASON: Final[str] = "withdrawn"
OWNER_CLOSURE_REASONS: Final[frozenset[str]] = frozenset(CLOSURE_REASONS) - {
    SUBMITTER_CLOSURE_REASON
}
WITHDRAW_FROM: Final[frozenset[str]] = frozenset({"received", "waiting_for_reply", "planned"})
REOPEN_FROM: Final[frozenset[str]] = frozenset({"resolved", "closed"})
#: Owner status changes the Submitter is pushed about.
SUBMITTER_PUSH_STATUSES: Final[frozenset[str]] = frozenset(
    {"waiting_for_reply", "planned", "awaiting_rollout", "resolved", "closed"}
)

SUMMARY_MAX: Final[int] = 120
BODY_MAX: Final[int] = 4000
PATH_MAX: Final[int] = 300
ERROR_MESSAGE_MAX: Final[int] = 500
USER_AGENT_MAX: Final[int] = 300

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
_DIGIT = re.compile(r"\d")
_ESCAPE = re.compile(r"%[0-9a-f]{2}", re.I)


def feedback_ref(submission_id: int) -> str:
    """``FB-0042``: derived from the id, never stored."""
    return f"FB-{submission_id:04d}"


def route_pattern(path: str) -> str:
    """Strip query and hash; replace record-id segments with ``:id``.

    A segment is a record id when it is a UUID or contains a digit outside a
    percent-escape (numeric ids and employee ids such as ``G1001``). Mirrors
    ``routePattern`` in ``frontend/src/lib/feedback.ts``.
    """
    bare = path.split("#", 1)[0].split("?", 1)[0]
    segments = [
        ":id" if _UUID.match(segment) or _DIGIT.search(_ESCAPE.sub("", segment)) else segment
        for segment in bare.split("/")
    ]
    return "/".join(segments)


def is_in_app_path(value: str) -> bool:
    """An in-app link: starts with ``/`` (so it carries no scheme), never ``//`` or a
    backslash (browsers read ``/\\`` as ``//``), no whitespace or control characters."""
    return (
        value.startswith("/")
        and not value.startswith("//")
        and "\\" not in value
        and len(value) <= PATH_MAX
        and not any(ch.isspace() or ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
    )
