"""App feedback vocabulary: kinds, Feedback statuses, Closure reasons and rules.

Terms follow CONTEXT.md ("App feedback"); storage and the GitHub boundary follow
ADR 0012. A Feedback submission is never called a ticket, issue, report or
request.
"""

from __future__ import annotations

from typing import Final, Literal, get_args

FEEDBACK_MANAGE_CAP: Final[str] = "feedback.manage"

FeedbackKind = Literal["problem", "improvement", "help_question"]
FeedbackSolutionKind = Literal["problem", "help_question"]
FeedbackCategory = Literal[
    "general", "employees", "leave", "documents", "vehicles", "attendance", "permits", "other"
]
FeedbackPriority = Literal["normal", "high", "urgent"]
FeedbackQueue = Literal["new", "awaiting_response", "overdue", "resolved"]
FEEDBACK_CATEGORIES: Final[tuple[str, ...]] = get_args(FeedbackCategory)
FEEDBACK_PRIORITIES: Final[tuple[str, ...]] = get_args(FeedbackPriority)
FeedbackStatus = Literal[
    "received", "waiting_for_reply", "planned", "awaiting_rollout", "resolved", "closed"
]
ClosureReason = Literal["already_available", "not_planned", "not_about_the_app", "withdrawn"]
#: Timeline entries: the Submitter's words, an owner Reply, an Owner note, a status change.
FeedbackEventKind = Literal["submitter", "reply", "owner_note", "status_change"]

FEEDBACK_KINDS: Final[tuple[str, ...]] = get_args(FeedbackKind)
FEEDBACK_SOLUTION_KINDS: Final[tuple[str, ...]] = get_args(FeedbackSolutionKind)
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
SOLUTION_QUESTION_MAX: Final[int] = 180
SOLUTION_ANSWER_MAX: Final[int] = 2000
PATH_MAX: Final[int] = 300
ERROR_MESSAGE_MAX: Final[int] = 500
USER_AGENT_MAX: Final[int] = 300

# Public brief templates may contain the pattern, never caller-supplied text.
_PAGES = frozenset(
    [
        "employees",
        "services",
        "application",
        "friday-duty",
        "books",
        "documents",
        "scan-back",
        "leaves",
        "absences",
        "permits",
        "vehicles",
        "holdings",
        "ledger",
        "settings",
        "debug",
        "expiry",
        "duty-locations",
        "intake",
        "scan-inbox",
        "access-requests",
        "feedback-inbox",
        "messages",
        "permissions",
        "secret-clearance",
        "feedback",
    ]
)
_STATIC_CHILDREN = {
    "feedback": {"faq"},
    "employees": {"timesheet", "attendance", "company-stats", "org-tree"},
    "books": {"approvals", "word-templates"},
    "vehicles": {
        "movements",
        "fines",
        "fines-report",
        "accidents",
        "maintenance",
        "renewals",
        "import",
        "edit",
    },
    "holdings": {"uniform", "store"},
    "messages": {"broadcast"},
    "holdings/store": {"items", "deliveries", "counts", "disposals", "movements"},
    "holdings/store/deliveries": {"scan"},
    "holdings/store/counts": {"new"},
    "employees/:id": {"edit", "activity", "attendance"},
    "employees/:id/activity": {"print"},
    "employees/:id/attendance": {"print"},
    "books/:id": {"word"},
    "documents/:id": {"signature-placement"},
    "vehicles/:id": {"fines-letter"},
    "vehicles/accidents/:id": {"letter"},
}


def feedback_ref(submission_id: int) -> str:
    """``FB-0042``: derived from the id, never stored."""
    return f"FB-{submission_id:04d}"


def route_pattern(path: str) -> str:
    """Keep only known literal route components, including when called directly."""
    bare = path.split("#", 1)[0].split("?", 1)[0].strip("/")
    if not bare:
        return "/"
    page, *children = bare.split("/")
    if page not in _PAGES:
        return "/:id"
    pattern = page
    for child in children[:3]:
        pattern += "/" + (child if child in _STATIC_CHILDREN.get(pattern, ()) else ":id")
    return "/" + pattern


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
