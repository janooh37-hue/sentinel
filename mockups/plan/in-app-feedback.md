# In-app feedback (MVP)

Staff send a **Feedback submission** from inside the app and follow it; the owner
works through them in the **Feedback inbox**. Vocabulary: `CONTEXT.md` → "App
feedback". Storage and GitHub boundary: `docs/adr/0012-feedback-lives-in-the-app-github-gets-briefs.md`.
Use the domain terms in code, UI copy, and tests; never "ticket", "issue",
"report", or "request" for a submission.

## Out of scope for the MVP

Attachments and screenshots of any kind; AI classification or duplicate
suggestions; automatic GitHub issue creation or sync; status changes driven by
GitHub or by deploys; WhatsApp and SMS; a public or shared board; "Report this"
on error toasts; retention/purge jobs.

## Domain rules

- **Kinds:** `problem`, `improvement`, `help_question`.
- **Feedback statuses:** `received` → `waiting_for_reply` → `planned` →
  `awaiting_rollout` → `resolved`, or `closed`. The owner may move a submission to
  any status. `closed` always carries a **Closure reason**; `resolved` and
  every other status never do.
- **Closure reasons:** `already_available`, `not_planned`, `not_about_the_app`
  (owner), `withdrawn` (Submitter only).
- **Submitter actions** (own submissions only):
  - *Reply*: adds a Submitter message. If the status is `waiting_for_reply` it
    returns to `received`.
  - *Withdraw*: allowed in `received`, `waiting_for_reply`, `planned` →
    `closed` + `withdrawn`.
  - *Reopen* ("This doesn't solve my problem"): allowed in `resolved` and
    `closed`; requires a message; → `received`, clears the Closure reason.
- **Messages** on a submission are one timeline of three kinds:
  `submitter` (the Submitter's words), `reply` (owner → Submitter), and
  `owner_note` (owner-only). Status changes are timeline events too
  (`from`, `to`, `closure_reason`, actor, time). A Submitter never receives an
  `owner_note`, another submission's content, a related submission's id, or an
  Engineering brief link through any endpoint.
- **Reply link:** a `reply` may carry an optional `link_path` (an in-app path:
  starts with `/`, not `//`, no scheme, ≤ 300 chars) shown to the Submitter as
  a button, used for "Already available".
- **Related submissions:** the owner links or unlinks two submissions
  (symmetric, no self-link, no duplicate pair). Each keeps its own status and
  conversation. The Submitter sees only that their submission is tracked
  together with another one (a boolean), never which.
- **Engineering briefs:** the owner records zero or more GitHub issue links on a
  submission (`issue_number`, `url` under `https://github.com/`), many-to-many in
  effect. Owner-only. Recording a link never changes the status.
- **Ref:** `FB-` + zero-padded id (`FB-0042`), derived, not stored.
- **Context captured at submit** (shown to the user as "Technical details" before
  sending): `route_pattern` (the client strips the query string and hash and
  replaces numeric or UUID segments with `:id`), `ui_language` (`en`/`ar`),
  `viewport` (`WxH`), optional `crash_report_id` and `error_message` (≤ 500
  chars) when sent from the crash screen. Server-side: `app_commit` (short git
  SHA of the running checkout; null if unavailable) and the `User-Agent`
  header (≤ 300 chars). Nothing else: no query strings, record ids, DOM, console
  or network dumps.
- **Limits:** `summary` 1–120 chars, `body` 1–4000 chars, message bodies 1–4000
  chars. `stops_work` boolean, only meaningful for `problem`.
- **Who:** every signed-in user may submit, list, read, reply to, withdraw, and
  reopen **their own** submissions, including the scoped roles
  `inmate_reporter` and `fleet_reporter`. Only holders of the new capability
  `feedback.manage` see the Feedback inbox and any submission that is not
  theirs.
- **Capability `feedback.manage`:** `sensitive=True`, `requestable=False`, in no
  preset (admin-only). EN "Manage app feedback" / AR "إدارة ملاحظات التطبيق",
  with a real bilingual description.
- **Unread:** a submission is unread for the Submitter when a `reply` or a
  status change happened after they last opened it; unread for the owner when it
  is new or has a Submitter message or reopen after the owner last opened it
  (one shared owner-seen marker is fine: there is effectively one owner).
- **Notifications** (in-app bell/SSE count + Web Push via `push_service`;
  never WhatsApp or SMS; bilingual EN/AR copy; no submission text in push bodies
  beyond the ref and kind):
  - to every active `feedback.manage` holder: new submission, Submitter reply,
    reopen, withdraw;
  - to the Submitter: a `reply`, and a status change to `waiting_for_reply`,
    `planned`, `awaiting_rollout`, `resolved`, or `closed`.
  - Never push to a disabled user.

## API (all under `/api/v1/feedback`)

Submitter (authenticated only, ownership enforced, also allowed for both scoped
roles — add them to `INMATE_REPORTER_ALLOWED_ROUTES` and `SCOPED_SHARED_ROUTES`
in `backend/app/core/scoped_roles.py`):

| Method & path | Purpose |
| --- | --- |
| `POST /feedback` | create a submission |
| `GET /feedback/mine` | own submissions, newest activity first, with unread flag |
| `GET /feedback/mine/{id}` | own submission + Submitter-visible timeline; marks it seen |
| `POST /feedback/mine/{id}/messages` | Submitter reply |
| `POST /feedback/mine/{id}/withdraw` | withdraw |
| `POST /feedback/mine/{id}/reopen` | reopen with a message |

Owner (`require_capability("feedback.manage")` on every route):

| Method & path | Purpose |
| --- | --- |
| `GET /feedback/inbox` | all submissions; filters `status`, `kind`, `unread`, `q` (summary/body text), `route_pattern`; unread first then newest activity |
| `GET /feedback/inbox/{id}` | full submission: context, full timeline incl. owner notes, related submissions (ref, summary, status), brief links, Submitter name; marks it owner-seen |
| `POST /feedback/inbox/{id}/messages` | `{kind: reply|owner_note, body, link_path?}` |
| `POST /feedback/inbox/{id}/status` | `{status, closure_reason?}` |
| `POST /feedback/inbox/{id}/related` / `DELETE /feedback/inbox/{id}/related/{other_id}` | link / unlink |
| `POST /feedback/inbox/{id}/briefs` / `DELETE /feedback/inbox/{id}/briefs/{brief_id}` | record / remove a GitHub issue link |

Unknown or foreign ids answer 404 on Submitter routes (never 403, never leak
existence). The bell counts are exposed where the existing bell counts are
(`notification_service.relevant_counts` / its SSE payload): `feedback_mine`
for everyone, `feedback_inbox` only for `feedback.manage` holders.

## Frontend

- Shared contract (`frontend/src/lib/feedback.ts`): `FEEDBACK_MANAGE_CAP`,
  kind/status/closure-reason lists, `routePattern(pathname)` sanitizer, and the
  API client functions (in `lib/api.ts` style). Labels in
  `frontend/src/locales/{en,ar}.json` under `feedback.kind.*`,
  `feedback.status.*`, `feedback.closure.*`.
- **Entry:** "Help & feedback" in `AccountMenu` (desktop and phone) and in
  `NavDrawer`, for every user including both scoped shells; an unread dot when
  `feedback_mine > 0`. It offers *Report a problem*, *Suggest an improvement*,
  *Ask how to do something*, and *My feedback*. The crash screen
  (`components/ui/error-boundary.tsx`) gets "Report this problem", which opens
  the form prefilled with the crash report id and error message. No new TopNav
  or MobileTopBar icon.
- **Form:** a shell-level dialog (phone: sheet) over the current screen. Kind,
  summary, description with kind-specific prompts (Problem: "What were you
  trying to do?" / "What happened instead?"; Improvement: "What would you like
  to be able to do?"), "Does this stop your work?" for Problem, a
  privacy line ("Don't include employee names, ID numbers, or medical
  details"), and a collapsible "Technical details" preview of the captured
  context. Submitting keeps the form contents on a network failure and shows
  "Not sent"; never persists drafts to browser storage.
- **My feedback** (`/feedback`, `/feedback/:id`): list with ref, kind,
  summary, status, unread dot; detail with the Submitter-visible timeline,
  reply box, Withdraw and Reopen where allowed, the reply link button, and
  "Tracked together with a related submission" when flagged. Must also be in the
  scoped shells' route allowlists (`lib/scopedRole.ts`).
- **Feedback inbox** (`/feedback-inbox`, `<RequireCapability cap="feedback.manage">`):
  list with filters and unread-first ordering; detail with captured context,
  the full timeline (owner notes visibly distinct), Reply / Owner note composer
  (reply link field), status control with Closure reason when closing, Related
  submissions (search by ref, link/unlink), Engineering brief links, and a
  "Copy brief template" action that copies a de-identified skeleton (kind,
  route pattern, app commit, empty repro/acceptance sections — never the
  Submitter's text or name). Entry point: a link in `AccountMenu` for
  `feedback.manage` holders, plus the bell item.
- Desktop and phone both, Arabic and English both, logical CSS only.

## Reviews required

`alembic-migration-reviewer` (migration), `i18n-rtl-reviewer` (all UI and copy),
`notification-template-reviewer` (push copy).
