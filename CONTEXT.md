# GSSG Manager

GSSG Manager is the operational domain for employee records, official documents,
attendance, correspondence, access control, scan intake, and fleet records.

## Language

### Records and artifacts

**Record**:
An official registered document with a reference, filing state, and zero or more
committed revisions; it may pass through review, signing, and archival workflows.
_Avoid_: Book in product prose, General Book as an umbrella term

**General Book**:
One form kind that a Record may carry, with content authored either in Word or in
the rich editor against the General Book form.
_Avoid_: Record as a synonym, generic book

**Generated artifact**:
The official DOCX output for a Record and its available PDF rendition, whether
produced from structured form data or finalized from a Word-authored DOCX.
_Avoid_: Template output, when the source is a Word-authored document

**Reference barcode**:
The Code 39 symbol printed on a General Book's first page carrying its reference
and paper date, rendered from the template's barcode font rather than stamped on.
_Avoid_: QR, Aztec, code stamp

**Paper date**:
The date printed on a General Book at first commit, fixed for the life of the
Record so later renditions and the Reference barcode repeat it.
_Avoid_: Render date, signing date, created date

**Scan-back match**:
The linking of an inbound scan to its source Record by decoding its Reference
barcode; a matching reference with a different Paper date is weak evidence that
needs a person's confirmation.
_Avoid_: OCR match, auto-file, ref lookup

**Revision**:
One committed version of a Record's generated artifact, ordered within that
Record and carrying its own review or signing state.
_Avoid_: Edit, draft, file version

**Send state**:
A three-value lifecycle (`unsent` → `sent` → `confirmed`) tracked on a Record
independently of its approval state. `unsent` is the default for every Record
and never advances on its own. `sent` is set automatically when the Record's
Outlook handoff is reconciled against the mailbox's Sent folder. `confirmed`
is set automatically by either a Scan-back match or a Threaded reply
confirmation, whichever happens first.
_Avoid_: Book status, delivery status, read receipt

**Threaded reply confirmation**:
An incoming email whose In-Reply-To/References chain names the Message-ID of
the Record's own Outlook handoff, carrying at least one file attachment. It
is strong evidence and sets Send state to `confirmed` automatically. An
incoming email that only matches by subject or reference number, with no
thread chain, is not a Threaded reply confirmation — it is weak evidence that
needs a person's confirmation, the same standard a Scan-back match applies to
a mismatched Paper date.
_Avoid_: Scan-back match (reserved for the barcode path), auto-reply, email
reply

**Approval worklist**:
A person's approval-related Records grouped by responsibility, with one entry
per Record rather than separate entries for each submission attempt. It shows
current information where authorized, otherwise only information from
assigned Revisions the person may read.
A Report's author signs the artifact; its manager is assigned review work,
not signing work. Ordinary Records keep their approver/signing responsibility.
_Avoid_: Submission-history ledger, decision audit log

**Late advisory feedback**:
An advisory review completed after the signer has approved, returned, or
rejected the reviewed Revision. It provides feedback without reopening or
changing the signing decision.
_Avoid_: Reapproval, reversal, blocking review

**Retained revision access**:
A completed assignee's continuing right to read the Revisions they were
assigned, without automatic expiry, subject to explicit administrative
revocation. It does not authorize later Revisions or confer editing/signing
authority.
_Avoid_: Record ownership, permanent access to the whole Record

**Level**:
A Record's confidentiality: General (عام), Personal (شخصي, creator only),
Secret (سري, users with Secret clearance) or Directed (موجه, creator plus
Direct send recipients). Separate from the التبويب classification code.
_Avoid_: Classification (that is the filing tab)

**Direct send**:
Delivering a Record to named users with a purpose (للاطلاع, للتنفيذ, للإفادة,
للتعميم) and an optional note. It is a read grant for that one Record that can
be recalled; it never grants editing, signing or relabelling. A recipient
sending it on is a forward. Marking done also marks it read; undo keeps the
read time. Archiving hides it from the received inbox and counts, not access;
the Archived filter supports unarchive.
_Avoid_: Send state (external email delivery)

**Secret clearance**:
The `books.secret` capability that admins and managers grant per user; it
opens every Secret Record.

### Employee records

**Employee added**:
The moment an employee's entry is created in GSSG Manager, whatever their
joining date; an employee entered today who joined in 2019 is added today.
Employees created by bulk imports and scripted batches were never added.
Arabic label: موظفون جدد. Most additions are loaned staff, so it is not called
a hire (تعيين).
_Avoid_: Hire, joining, onboarding, تعيين جديد (those mean the date of joining)

### Attendance and leave

**Attendance case**:
One employee's expected attendance for one scheduled work window on an
operational date.
_Avoid_: Punch, shift, attendance row

**Automatic verdict**:
The system-derived assessment of an Attendance case from its schedule, approved
policy, identity mapping, attendance punches, synchronization state, and leave.
_Avoid_: Final verdict, correction

**Attendance correction**:
An authorized user's replacement of the attendance values shown for an Attendance
case; it supersedes an earlier active correction and remains in force until revoked.
Revocation may reveal an earlier unrevoked correction, and no correction replaces
or recalculates the Automatic verdict.
_Avoid_: Adjustment in product prose, override

**Effective attendance**:
The latest Automatic verdict with the active Attendance correction applied at
read time, or the Automatic verdict alone when no correction is active.
_Avoid_: Automatic verdict when a correction is active

**Approved attendance policy**:
An attendance policy that has recorded approval and whose effective window
contains the operational date, including its start and excluding its end. A
shift-specific policy outranks a general policy; within that level, the latest
effective start wins, followed by a stable newest-policy tie-break.
_Avoid_: Current policy, latest policy

**Lifecycle-live leave**:
A non-deleted leave whose dates and status cover the operational date for
its kind. Approved and Completed Annual leave cover the approved dates up
to and including the end date, but never the day of return or later.
_Avoid_: Approved leave, active leave

**Excusing leave**:
A Lifecycle-live leave that removes the attendance expectation for an Attendance
case. Examples include Annual leave, Approved Sick leave and Pending or
Completed National Service. A clock-in during any Excusing leave counts as
Present for that shift without cancelling the leave or changing its dates.
An exit alone is not a clock-in.
_Avoid_: Superseding leave, any leave

**Superseding leave**:
A non-void leave whose paper explains covered absence days, causing the separate
day-level absence facts to be removed. The current kinds are Sick leave, Annual
leave, Leave Permit, and Administrative Leave; the legacy Unknown leave marker
follows Annual leave only for this timesheet operation.
_Avoid_: Excusing leave, replacement leave

**Absence episode**:
A contiguous run of recorded absence dates for one employee; any missing calendar
date splits the run into separate episodes.
_Avoid_: Leave, attendance case


### Inmate conduct

**Inmate violation occurrence**:
One inmate line on one Inmate Conduct Violations Record. Every occurrence counts
independently, even when the same inmate appears more than once on one Record or
across several Records.
_Avoid_: Inmate when counting violations, deduplicated inmate

**Violation month**:
The calendar month containing the occurrence date recorded on the Inmate Conduct
Violations Record. Every inmate violation occurrence on that Record belongs to
that month; filing time does not move it to another month.
_Avoid_: Filing month, creation month

**Violation narrative**:
The report-level description of the conduct violation, shared by every inmate
violation occurrence on the same Record.
_Avoid_: Per-inmate details

**Monthly violation register entry**:
The monthly view of one inmate violation occurrence. It retains the occurrence's
full source facts even when only a subset appears as columns. While the month is
open, only the latest version of an approved, non-deleted, non-voided Record
contributes entries. Closing the month freezes each entry's facts and order.
_Avoid_: Record, inmate summary

**Inmate population**:
One of the two groups a monthly violation register entry is sorted into by the
inmate's nationality: citizens or non-citizens. Membership is derived from the
nationality, never stored as its own flag, and a stateless inmate is a
non-citizen.
_Avoid_: Expatriates as the group's meaning, nationality table

**Pending completion entry**:
A monthly violation register entry with no resolvable nationality, and therefore
no inmate population. It appears in its own group in the register, is counted
there, blocks the month close, and is sealed in that group when an administrator
forces the close over it.
_Avoid_: Incomplete row, outstanding completion, unspecified nationality entry

**Incomplete mark**:
The flag an entry carries when a value it should hold is permanently missing,
because a forced close froze it or because a historical nationality matched
nothing. It marks values, not group membership, and any inmate population may
contain marked entries.
_Avoid_: Pending, draft, invalid entry

**Register serial number**:
The one-based chronological position of an inmate violation occurrence within its
inmate population, or within the pending completion group, in a Violation month.
It is recalculated while the month is open and frozen when the month closes; it is
not the occurrence's identity.
_Avoid_: Row ID, inmate number, position within the month

**Month close**:
The administrator action that freezes a Violation month's entries as the register's
source of truth. It is refused while the month is still running, and refused over
incomplete entries unless the administrator forces it with a recorded reason.
_Avoid_: Lock, seal, submit

**Month reopen**:
The administrator action that returns a closed Violation month to live projection.
It is the only way to correct a closed month, and the entries of the previous close
survive it until the month is closed again.
_Avoid_: Unlock, unfreeze

**Arrived after close**:
An inmate violation occurrence whose source Record was edited to an occurrence date
inside an already-closed Violation month. It is listed against that month without
entering its frozen entries or counts.
_Avoid_: Late violation, orphan row

### Access and organization

**Capability**:
A named application action that may come from a role default and then be granted
or denied for a particular user, with an English and Arabic label for operators.
_Avoid_: Permission when referring to the key, right

**Sensitive capability**:
An administrator-only Capability that cannot be granted by a per-user override
or requested through the access-request workflow.
_Avoid_: Hidden capability, elevated permission

**Workforce scope**:
The union of employee populations a user may see or change in workforce features,
including self and assigned organization, department, duty-unit, or duty-post
populations; request filters may only narrow it.
_Avoid_: Capability, role, filter

**Scoped role**:
A built-in role with a fixed ceiling of Capabilities that no per-user grant can
widen; everything outside the ceiling is absent for its users. The inmate reporter
and the Fleet reporter are scoped roles.
_Avoid_: Restricted user, limited operator, custom role

**Correspondence author**:
A guard or supervisor who writes General Books and Reports under their own name and
works in Books Ledger. They open only papers they wrote, received or review; their job
position, not the role, decides the review route and whether they see their
department's shared correspondence.
_Avoid_: Ledger user, guard account, scoped role

**Line manager**:
The approving account an administrator assigns to one Fleet reporter account; that
reporter's papers go to it first. It is chosen by the administrator, never by the
reporter, and is separate from the employee's supervisor in the org tree.
_Avoid_: Supervisor, direct manager when meaning the org tree, approver

**Branch stage**:
The optional second approval stage a Line manager may forward a Fleet reporter's
paper into, choosing the branch manager. Whoever finishes the chain is the final
approver and, on a General Book, its signer.
_Avoid_: Escalation, second approval when it is mandatory

### Correspondence and intake

**Mailbox**:
A user's configured email account whose folders the application synchronizes and
whose Drafts folder can receive prepared outgoing messages.
_Avoid_: Outlook when referring to the account, shared inbox

**Outlook handoff**:
The transfer of a prepared outgoing message to the user's email client, either by
placing a MIME draft in the configured Mailbox or by opening a `mailto:` link. A
pending correspondence entry tracks the handoff until Sent-folder reconciliation.
_Avoid_: Send, delivery confirmation

**Scan**:
An inbound file waiting to be classified and filed, together with its source and
processing state.
_Avoid_: OCR result, attachment

**Triage decision**:
The proposed filing route for a Scan, including its document classification,
candidate Record or employee, confidence tier, and supporting classification
evidence such as alternatives, field confidence, and source snippets.
_Avoid_: Flattened field map, OCR text

### Fleet

**Vehicle fine**:
A monetary traffic violation associated with a fleet vehicle and, when known, an
employee, whether recorded manually or imported from EVG.
_Avoid_: Penalty as the record name, accident

**Vehicle accident**:
A dated incident involving a fleet vehicle, with its location, description,
open-or-closed state, and available driver, police, damage, photo, and letter details.
_Avoid_: Vehicle fine, damage report

**Maintenance event**:
A dated service, repair, tyre, or other maintenance occurrence for a fleet vehicle,
with any available cost, vendor, odometer, receipt, and next-due details.
_Avoid_: Reminder, maintenance schedule

**License renewal**:
The replacement of a vehicle's current license validity period with a new period,
while retaining the ended period, renewal cost, and prior license scan in its history.
_Avoid_: License edit, expiry reminder

**Fleet reporter**:
A scoped-role user who runs the fleet hub and authors vehicle papers (Fines and
Accident letters, Reports, and General Books under Financial affairs or Maintenance
works) under their own name, sending each to their Line manager. They see their own
papers and the fleet's vehicle letters, never other people's General Books or Reports.
_Avoid_: Vehicle user, fleet operator, driver

### Assets and store

**Assets**:
The product area (الأصول) for GSSG's physical holdings. The Store is its first
part; equipment held on site is a separate, later part, and a Store item is never
one of those site holdings.
_Avoid_: Store as the area name, inventory

**Store**:
GSSG's one store (المخزن) of materials supplied by HQ, tracked by quantity and
expiry only; HQ handles all money. It is one part of Assets.
_Avoid_: Warehouse, inventory, Assets as a synonym

**Store item**:
One kind of material the store holds (صنف), identified by its Item code and
filed under one category. The store holds only what HQ supplies.
_Avoid_: Asset, product, SKU

**Item code**:
The code GSSG assigns to a Store item (رمز الصنف), a running number of the form
`ST-0001` that never encodes the category. HQ issues no codes of its own, so this
is the only code a Store item has, and it is the code a material request lists.
_Avoid_: HQ code, stock number

**HQ material request**:
A request to HQ for Store items, made on the English Material Request Form.
_Avoid_: MRF as a synonym for both papers, order

**Client material request**:
A request to the client for materials, made on the Arabic Material Request Form.
It follows its own approval chain, separate from an HQ material request, and what
the client supplies stays out of the store's stock.
_Avoid_: Arabic MRF as the meaning, internal request

**Monthly delivery**:
The once-a-month arrival of Store items from HQ (الاستلام الشهري), logged as what
actually arrived, optionally with HQ's delivery note attached.
It often falls short of what was requested and is not reconciled against the HQ
material request.
_Avoid_: Receipt against order, fulfilment

**Batch**:
All of one Store item on the shelf that shares one expiry date (دفعة), whichever
Monthly delivery brought it; a delivery with that date adds to the Batch. An
expiry given only as a month expires at the end of that month. Stock with no
expiry date forms the Store item's single undated Batch, which never expires.
_Avoid_: Lot, shipment, delivery line

**Counting unit**:
The one unit a Store item is requested, delivered, counted, and disposed in,
usually a carton. A Store item may also state how many smaller units one Counting
unit contains, so an opened carton can be counted as whole units plus loose ones.
_Avoid_: UOM, pack, piece

**Stock count**:
The monthly count of what is on the store's shelves (الجرد الشهري), taken
shortly before the Monthly delivery arrives and recorded per Batch, read from
the expiry date printed on the stock.
_Avoid_: Inventory check, audit, stocktake

**Disposal**:
Stock removed from the store because it expired or was damaged (إتلاف), recorded
against its Batch with the reason. A Disposal is not Monthly usage.
_Avoid_: Write-off, loss, usage

**Handover**:
Stock handed out of the store to a named person (صرف), recorded with who took
it, who recorded it and when. One Handover can cover several Store items. It
takes from each item's earliest-expiring Batch first.
_Avoid_: Issue, withdrawal, handout, consumption log

**Monthly usage**:
The quantity of a Store item that left the store between two consecutive Stock
counts (الاستهلاك الشهري): the earlier count plus the Monthly delivery received in
between, minus Disposals in between, minus the later count. It is derived, never
entered. A Handover reduces what is on the shelf but is not added to Monthly
usage; the next Stock count already reflects it.
_Avoid_: Consumption log, issues, handouts

**Minimum level**:
The quantity below which a Store item counts as low stock, set per Store item.
_Avoid_: Reorder point, threshold

**Suggested request quantity**:
What the next HQ material request should ask for a Store item: its average
Monthly usage less what is on the shelf. A suggestion the requester may change.
_Avoid_: Auto-order, forecast

### Walker

**Walker**:
The agent that uses the app as a signed-in persona to find UX friction, seeing
both the user's screen and the backend's reaction.
_Avoid_: Tester bot, UX agent, crawler

**Walk**:
One Walker cycle through one workflow, in one language, as one persona.
_Avoid_: Run, session, test pass

**Friction finding**:
One observed UX obstacle from a Walk, raised as a single issue attributed to
the Walker. It never enters the Feedback inbox; it is not a Feedback submission.
_Avoid_: Bug report, UX ticket, finding batch

### App feedback

**Feedback submission**:
A message a signed-in user sends from inside the app about the app itself: a
Problem, an Improvement, or a Help question. It is private to its Submitter and
the owner, including any attached images. The Submitter can flag a Problem
that stops work. The owner sets its priority independently.
_Avoid_: Ticket, issue, report, request, Friction finding

**Submitter**:
The user who sent a Feedback submission and follows its status.
_Avoid_: Reporter (taken by Fleet reporter and the inmate reporter role), requester

**Problem**:
A Feedback submission saying the app does not behave as the Submitter expected.
_Avoid_: Bug, error report, incident

**Improvement**:
A Feedback submission asking the app to do something it does not do yet.
_Avoid_: Feature request, suggestion, request

**Help question**:
A Feedback submission asking how to do something in the app, often answered by
pointing to a feature that already exists or to the access process.
_Avoid_: Support ticket, question

**Feedback status**:
Where a Feedback submission stands, as its Submitter sees it: Received, Waiting
for your reply, Planned, Awaiting rollout, Resolved, or Closed. Engineering
stages are not Feedback statuses.
_Avoid_: Stage, pending, in progress, queued

**Awaiting rollout**:
The Feedback status of a submission whose fix is merged but not yet running in
production.
_Avoid_: Done, fixed, merged

**Resolved**:
The Feedback status of a submission whose fix is running in production, or whose
Help question is answered. A merged fix or a closed GitHub issue is not enough.
The Submitter can confirm the resolution or reopen the submission with a message.
_Avoid_: Closed, completed, merged

**Closed**:
The Feedback status of a submission that ended without a fix, always with a
Closure reason.
_Avoid_: Rejected, declined, resolved

**Closure reason**:
Why a Feedback submission was Closed: Already available, Not planned, Withdrawn,
or Not about the app.
_Avoid_: Resolution, verdict

**Related submission**:
A link between two Feedback submissions that the owner believes share one cause.
Each keeps its own conversation and Submitter, and the link can be undone.
The owner can apply one status change to selected related submissions together.
_Avoid_: Duplicate, merged submission

**Reply**:
An owner message on a Feedback submission that its Submitter reads.
_Avoid_: Comment, note

**Owner note**:
An owner-only remark on a Feedback submission that its Submitter never sees.
_Avoid_: Comment, internal reply

**Feedback inbox**:
The owner's queue of Feedback submissions.
_Avoid_: Triage queue, support desk, issue list

**Engineering brief**:
A rewritten, de-identified description of the work behind one or more Feedback
submissions, published as a GitHub issue. It never contains a Submitter's words,
names, or screenshots.
_Avoid_: Exported submission, mirrored issue, ticket

## Implementation mappings

These names preserve current database and API spellings while product prose uses
the domain language above.

| Domain term | Current implementation name |
| --- | --- |
| Record | `Book` |
| General Book | `template_id = "General Book"` |
| Generated artifact | `Document` |
| Revision | `BookVersion` |
| Send state | `Book.send_state` |
| Level | `Book.confidentiality` |
| Direct send | `BookRecipient` |
| Threaded reply confirmation | `ScanInbox.source = "email_reply_match"` |
| Attendance case | `AttendanceCase` |
| Automatic verdict | `AttendanceEvaluation` |
| Attendance correction | `AttendanceAdjustment`; API path `/adjustments` |
| Approved attendance policy | `WorkAttendancePolicy` |
| Sensitive capability | `users.manage`, `system.admin` |
| Mailbox | `EmailAccount` |
| Scan | `ScanInbox` |
| Vehicle fine | `VehicleFine` |
| Vehicle accident | `VehicleAccident` |
| Maintenance event | `VehicleMaintenance` |
| License renewal | `VehicleLicenseRenewal`; existing API fields retain `license_*` |
