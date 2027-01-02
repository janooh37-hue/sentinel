# GSSG Manager

A local/LAN web application for HR document generation, approvals, leave tracking,
and correspondence — **FastAPI** (Python) backend + **React** (TypeScript/Vite)
frontend, served same-origin.

This is the **live (production) build** of the app — the clean, deployable
application only. It is pulled to the office server.

## Features

- Document generation from tokenized Word templates (per-form workflows)
- Approvals with reviewer chains and manager routing
- Per-user email mailboxes (IMAP/SMTP) with a private inbox + admin "All mail" view
- Leave tracking and lifecycle management
- Instant in-app notifications (SSE) + installable PWA with Web Push
- Shared vehicle-photo library with reusable named images and lightweight WebP previews
- Runs as an always-on Windows service on the office LAN

Arabic employee search matches name components in order within one stored name.
You can search for a first name with a second, third, or last name, or search by
surname alone. Matches starting with the stored first component rank above
matches found only later in the name. Autocomplete can match a prefix of the
final query component; it cannot match text inside a word.

Search tolerates common alef spellings, diacritics, and spacing, including
explicit variants of common Abd compounds such as `عبد الله` and `عبدالله`.
Displayed names stay unchanged. Arabic name searches do not use raw substring
or fuzzy matching. English keeps its existing raw and typo fallback, and
G-number, former-number, and document searches retain their existing behavior.
Filters, totals, pagination, and date-priority sorting for pending departures
still apply.

The employee search dropdown highlights matching parts of names and current or
former employee numbers. A typo result is labeled as a similar name. Passport
and Emirates ID results identify which document matched without revealing its
stored number in the dropdown.

Expanded leave details show the original filer's G-number beside the submission
date in English and Arabic, including the mobile detail drawer. For generated
leaves this comes from the first primary document's Record creator, not the
employee taking leave, the chosen signature representative, or a later approver
or editor. New manually entered National Service leaves retain the authenticated
creator's stable user id in their creation audit payload. Legacy/imported leaves,
older manual entries, and creators without a linked employee show only the date;
the app does not infer an identity from historical email text.

Email messages, drafts, attachments, and employee-linked mail metadata are private
to their mailbox owner. Admins can explicitly select **All mail** to read other
mailboxes (including legacy messages without an owner); editing, deleting,
starring, flags, and read-state changes remain limited to their own mailbox.
Opening another owner's message does not mark it read. Non-email correspondence
remains shared, subject to the linked Record's visibility; smart-folder counts
and suggestions respect that same Record visibility.

Material Request is one service in Services. An `English | العربية` tab in its
form picks the paper to preview and save, and opens on the interface language.
Switching keeps the delivery date, items, and manager, which both papers share
with the same in-app manager-signing workflow. The Arabic paper has 17 item
slots and asks only for delivery date, items, and the center manager.
English-only delivery location, shipping address, and justification fields are
not offered on the Arabic form. Neither paper prints the operator or the
manager's signing date. On the English paper the selected manager is printed
and signs under "Requested by", and "Verified by" stays blank for the company's
officials. On the Arabic paper the selected manager fills the center-manager
approval; the contract-manager and final approvals stay blank for hand signing.

Approval preserves the original generated paper when its form has no manager
signature slot (including salary-transfer and salary-deduction requests): employee
signatures, blank signature choices, dates, and other content stay unchanged.
The manager's approval is recorded without adding a signature to an arbitrary
position. This also applies to pending older papers without signing snapshots
or signature markers; the original DOCX must still be available.
Material Requests carry no employee signature. Existing manager-slot papers without a generation-time signing snapshot
are not automatically recovered or repaired by this change.

Record printing uses the displayed PDF-canvas surface and waits for every source
page to paint, including attached and landscape PDF pages. Print media removes
the viewer's inter-page flex gap, which otherwise creates a blank trailing sheet
on multipage records. It also resets paper width independently of screen zoom:
an oversized page box can add a blank sheet and clip content even for a one-page
record. On-screen spacing and zoom are unchanged.
The regression runs the actual record Print controls and reads Chromium's printed
PDF back, checking page count and opposite-corner content in Arabic/English,
desktop/mobile, and at Fit/100%/150%/200% zoom:
`pnpm -C frontend exec playwright test e2e/record-page-v2.spec.ts -g "print output"`.

Employee identity links are assigned by administrators during registration
approval or through user management; accounts cannot claim employee records.
Linked accounts and manager aliases share the employee's canonical signature.
Manager settings editors also need `employees.edit` to assign/change an
employee-linked account or replace/delete its signature; standalone manager
signatures require only `settings.edit`.

Assets includes bilingual Uniform stock, hand-outs, returns, and employee holdings.
Users with `uniform.edit` can maintain catalogue metadata and size order, remove
empty sizes, archive items with history, and delete unused items. Physical counts
send each size's opening balance with the adjustment; concurrent stock changes
reject the whole request with `409 uniform_stale_count`. Reopen the item to review
fresh balances before retrying. Each submitted adjustment line retains its own
ledger and audit row. Receipt voids reverse the entire receipt, and their history
shows every affected item and size before confirmation.
Uniform posting and archive timestamps are serialized with an explicit UTC offset,
so the browser does not interpret stored UTC values as local wall-clock time.
Voids cannot change archived items or sizes. History retains archived size labels.
Background refresh failures keep cached Uniform lists, employee history, search
results, and every open dialog mounted, with inline errors and Retry actions.
Draft entries are retained through failures and successful retries. Losing
`uniform.edit` closes edit drafts and releases pinned recipients and records;
restoring access does not reopen those discarded drafts.
The shared Assets entry accepts Store or Uniform view access and opens a permitted
section. Return deep links identify the exact ledger entry independently of list
search, and an open void confirmation stays bound to the entry originally chosen.
Recipient panels stay pinned while a hand-out, return or void draft is open, even
when a successful refresh removes or reorders the recipient. Posting forms retain
requested quantities and unavailable selected lines across successful refreshes;
changed availability blocks submission until the user explicitly revises or clears
those selections. Removing and re-adding an editor size restores its existing
draft values and saved identity. Replacing a one-size item with named sizes, or
named sizes with one size, removes the old empty sizes before creating replacements.
Saving with a typed, unstaged size validates and stages it without posting changes;
the keeper reviews the resulting sizes before saving again.
Uniform catalogue and posting IDs are never reused in SQLite, so open drafts and
void confirmations cannot silently target a replacement record after deletion.
Voided employee-history badges retain full opacity and theme-safe text contrast
on both desktop and phone layouts.

## Requirements

- Python 3.12
- Node.js + pnpm
- (Windows) for the always-on service: NSSM (see `deploy/`)

## Run (development)

```bash
# Backend deps
python -m venv venv
venv/Scripts/python -m pip install -r requirements.txt

# DB migrations
venv/Scripts/python -m alembic upgrade head

# Frontend
pnpm -C frontend install
pnpm -C frontend run build      # builds into the backend's static dir

# Serve (headless, binds the LAN)
venv/Scripts/python backend/serve.py
```

Then open `http://<server>/` from any device on the network.

The frontend uses TypeScript 7, Vitest 5, and pdf.js 6. Keep
`frontend/pnpm-workspace.yaml` alongside the manifest and lockfile: it isolates
TypeScript 6 for ESLint and API generation, overrides FortuneSheet's vulnerable
UUID dependency, and applies the Sileo patch. Run
`pnpm -C frontend install --frozen-lockfile` to reproduce the dependency set.

### Migration history recovery (0110–0114)

Keep both merged `0110` identities: `0110_employee_statement_prints` and
`0110_step_outcome_seen` independently follow `0109_book_folder_shares`.
`0111_step_outcome_seen` reconciles them without DDL; `0112_store` and
`0113_store_room` retain their IDs and parents. PR #273 had renamed
the original outcome revision, leaving historical databases unable to resolve
their version. Restoring that revision, rather than stamping or replaying its
backfill, preserves unread redecisions and later acknowledgement timestamps.
Databases already at `0111`, `0112` or `0113` already contain the outcome
schema and do not rerun the restored ancestor.
`0114_store_count` now follows `0113_store_room` as the sole head, adding
nullable item-presentation fields and delivery-only carton contents. It
backfills only the 13 exact approved item names; official names, recorded
conversions and existing count/delivery/handover/disposal values are unchanged.
Downgrading to `0113_store_room` removes only this new presentation/annotation
schema, not the retained historical revisions or Store ledger.


Rehearse recovery only with an explicit isolated Alembic URL. For a production
schema-only rehearsal, first compare every reconstructed `sqlite_schema`
object (including FTS shadow objects) with the read-only capture, then seed
synthetic rows; never export business rows or copy credentials. A database
whose recorded revision disagrees with its schema needs separate assessment,
not a stamp, `upgrade heads`, or ad-hoc production DDL. Deployment and live
database mutations require a separate operator safety decision.

The migration regressions cover empty databases, each historical branch,
both branch versions, already-reconciled/store versions, preservation of
existing approval and statement data, integrity/foreign keys and downgrade.
Downgrading the reconciliation itself retains both historical versions and
their schema, even when either parent is the named downgrade target. Relative
`-1` from this merge is ambiguous; use an explicit revision. Downgrading below
a feature's owning revision removes that feature's columns/tables and data:
it is not a production rollback strategy.

## Employee picker permissions

Service forms can look up employee names with `documents.generate` even when
the Employees page (`employees.view`) is blocked. `GET /api/v1/employees/lookup`
returns only the employee ID, English/Arabic names, department, designation, and
duty unit/post. The selected-employee lookup (`/employees/lookup/{id}`) also
returns each release list's prefill only to users who can use that service:
passport number for Passport Release (`books.service.Passport Release List`),
Emirates ID number and expiry for UAE ID Release (`books.service.UAE ID Release List`),
and nationality for either of those or for Work ID Release
(`books.service.Work ID Release List`); those
fields are never included in search results. Employee profiles, photos, vaults, activity,
and HR pages keep their existing permission gates. Announcement recipient and
WhatsApp-mention searches still require `employees.view` because they use
contact numbers rather than only employee identities.

Dashboard sections respect the corresponding employee, leave, violation, and
ledger read capabilities independently: the summary still returns successfully
when a section is denied, with `null` protected counts and empty protected lists.
Dashboard correspondence includes only the caller's email and shared non-email
entries, even for admins; draft counts are owner-scoped. Employee detail and
activity also honor `violations.view`, and linked document metadata inherits the
owning record's exact-revision read policy, including deleted-record restrictions.

## Employee activity statements

Activity print setup excludes leave and absence sections without `leaves.view`,
and violation sections without `violations.view`, including categories supplied
directly in the URL or selected with **All**. The same readable selection drives
the paper, summary, result totals, and issued print's recorded categories.
Excluded sections appear in the paper's **Not included** scope, never as zero
entries or **No records**.

Switching employee activity from **All** to **Custom** seeds the current year
start and retains editable, URL-backed custom dates through printing. Switching
from a bounded preset preserves its existing dates.

## Authorization lifecycle

Temporary capability grants stop at expiry, without waiting for the cleanup
sweep. When the capability belongs to the user's current role defaults (or is
a dynamic capability), expiry restores a deny; an additional non-default grant
simply expires. Single and bulk permission updates follow the same rule, and
role changes during the grant window are evaluated against the current role.

Evaluation-queue listing and retry require organization workforce scope as
well as `workforce.integration.manage`; only terminally failed rows can be retried.

Notification streams revalidate their originating session and current account
eligibility on every polling tick before accessing the per-user counts cache.
Revoking that session, expiry, disabling the account, requiring password setup,
or changing to a role barred from notifications ends the stream, even if another
session for that user remains valid.

## Record category permissions

The Permissions page lists the 15 General Book classifications, then the legacy
record categories. Each legacy category shows the services whose new records it
files (from the form-to-category map in `document_service._FORM_CATEGORY`), so a
deny there also blocks creating and viewing those services' records. Categories
no service writes to are marked "Old records only". Migration `0098` removes the
unused seed categories `1`–`12` that no record references.

Inmate Conduct Violations file under their own category `INV` (Inmate
violations); `NAT` keeps the employee Violation and Warning forms. Migration
`0099` moves existing inmate violation records to `INV` without changing their
ref numbers, and copies every `books.category.NAT` grant/deny, role row, and
`NAT` auto-log rule to `INV`, so access and correspondence filing stay the same.
New inmate violation refs read `INV-NNNN` (same shared counter as other refs).

The 15 classifications (`1/1`–`15/1`) are also real record categories, so they
appear in the Records category filter. Picking one lists the General Books filed
under that classification (`classification_code`), plus any old records whose
category is that code. Leave and resignation papers carry a classification code
too but are not matched, the same as for a classification deny.

## Vehicle maintenance requests

Set the maintenance contractor beside the reminder window in vehicle settings,
using the existing General Book recipient list. On a vehicle, **Request
maintenance** files an official Arabic General Book under classification `11/1`
and opens its record. The book includes the vehicle and driver, the latest
monthly odometer reading (or the latest maintenance reading), the previous
maintenance, and the requested work. The odometer snapshot can be edited before
submission. A contractor must be configured before requests can be generated.

Use **Mark done** in the vehicle's open requests to record the completed work.
The maintenance form starts with the request's type and odometer; saving links
the maintenance record and closes the request. A request cannot be completed
twice or against a different vehicle. Migration
`0104_vehicle_maintenance_requests` adds the request history without changing
existing maintenance records.

## Vehicle photo library

Choose an existing main photo from **Add vehicle**, **Edit vehicle**, or the
vehicle details page. Uploading a named PNG, JPEG, or WebP adds it to the shared
library; saving a selection changes only that vehicle. Gallery promotion copies
the image into the library without changing the vehicle's original attachment.

New uploads produce 160 px thumbnails, 640 px previews, and a full-resolution
WebP. Full images preserve normalized source pixels; smaller metadata-free WebP
sources are retained without another lossy conversion. Originals remain under
the data directory for recovery. Licences, accident evidence, receipts, and
gallery originals are not compressed by this feature.

### Existing installation cutover

1. During a maintenance window, stop the backend and back up the database and
   its complete data directory before upgrading. Install the aligned dependency
   requirements, including `Pillow>=12.2.0,<13.0`.
2. Apply Alembic migrations. Revision `0087_vehicle_photo_library` preserves
   existing main-photo assignments in the independent library.
3. Preview conversion using the **actual installation data directory**, not a
   copied database paired with another installation's files:

   ```powershell
   venv\Scripts\python.exe backend\scripts\convert_vehicle_photos.py --database "<data-dir>\gssg.db" --data-dir "<data-dir>" --seed-starters
   ```

4. Inspect the JSON report, then repeat with `--apply`. Apply creates a SQLite
   backup before writes. `--report "<report-path>.json"` saves the report.
   Repeating the command reuses exact pixel-identical assets rather than adding
   duplicates. Missing or invalid source files are reported, never silently
   reassigned or deleted.
5. Restart the backend and verify the fleet photos. Keep the pre-upgrade backup
   and original files until the installation is accepted.

`--seed-starters` adds the five supplied Hiace, Hilux, Coaster, Everest, and
Fortuner composites. It does not replace existing vehicle selections or guess
which model should use which photo. Choose the desired library entry explicitly.
Omit that flag to convert existing main photos without adding starter entries.
The command is dry-run by default and never runs automatically at startup.

Rollback requires the matching database **and files**. A downgrade preserves
cleared selections and materializes independent vehicle-owned files for changed
shared selections; it refuses unsafe or missing recovery sources rather than
creating broken references. Review the downgrade error before retrying.

## Deploy (LAN service + HTTPS + backups)

See **`deploy/`** for the reverse-proxy (Caddy) config and runbooks, and the
PowerShell installers under `scripts/`:

- `scripts/install-service.ps1` — register the always-on Windows service
- `scripts/install-portal-service.ps1` — register the employee page's own service ([The employee page](docs/mng.md#the-employee-page))
- `scripts/firewall-lan.ps1` — open the LAN port
- `scripts/install-backup-task.ps1` — schedule the nightly backup ([Backups](docs/mng.md#backups))
- `scripts/secure_key_acls.ps1` — lock down credential key files

See [the `mng` operator guide](docs/mng.md) for service status, health probes, and logs.

HTTPS (required for PWA install + Web Push) is configured via `deploy/Caddyfile`;
set `GSSG_SECURE_COOKIES=1` once TLS is terminated.

## License

See [LICENSE](LICENSE).
