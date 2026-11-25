## 4. Dashboard page

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

### 4.1 Page shell

**Source:** `pages/dashboard/DashboardPage.tsx`.

The hero is unchanged. Below the “My widgets” strap, one packed CSS grid
replaces the former zones and separate quick-actions band.

- Compact canvas: centered `max-w-[1180px]`, 4 logical columns.
- Wide canvas: full available width, 6 logical columns.
- Below `md`: 2 logical columns. Grid rows are fixed at `9.25rem`, with
  `gap-3.5` (`0.875rem`), not fractional-height rows.
- Sizes: S = 1×1, M = 2×1, L = 2×2, W = full-width×1, XL = full-width×3.
  On phones W is full-width×2. `lib/dashboardLayout.ts` places each box explicitly, then
  grows neighbours to absorb gaps. CSS grid mirrors logical columns in RTL.
- `pages/dashboard/widgetRegistry.tsx` removes unavailable widgets before
  packing. The final box determines glance, summary, tall, or list content.
- `components/dashboard/WidgetFrame.tsx` is the shared card frame: two-line
  title, optional count and View all, then a filling, clipped body. Narrow
  cards and compact/glance frames show only the labelled View all chevron.
  While editing, the frame header is omitted in favor of the named in-flow
  controls header (§4.9).
- Quick actions are a regular `quick_actions` widget with `ServiceArtwork`
  link tiles. Tile count follows its final box and every tile retains its
  service-specific capability gate.
- Private layouts use `{ id, visible, order, size }`; legacy zones are read
  only for migration and never written.
  Empty legacy layouts (including those pruned to no surviving ids) restore
  visible W quick actions; explicit v2 visibility, including hidden, wins.

---

### 4.2 Hero

**Source:** `<DashboardHero>` inside `DashboardPage.tsx`.

**Anatomy:**

```
┌──────────────────────────────────────────────────────────────────┐
│ Greeting                                                         │
│ Welcome back, Hamdan                                             │
│ Gregorian and Hijri date · [On-leave status]                     │
│ Leave insight (md+)                                              │
└──────────────────────────────────────────────────────────────────┘
   rounded-2xl px-4 py-4 md:px-8 md:py-6
   background: var(--hero-grad)
```

**Container:**

```
anim-fade-up relative mb-4 flex min-h-0 flex-col gap-4 overflow-hidden rounded-2xl px-4 py-4 md:mb-6 md:min-h-[150px] md:flex-row md:items-stretch md:gap-5 md:px-8 md:py-6
style={{ background: 'var(--hero-grad)', animationDelay: '0ms' }}
```

- Content-driven height, with `md:min-h-[150px]` on wider screens.
- The top bar carries the wordmark; there is no brand mark in the Hero.

**Bottom depth:** a decorative `h-14` overlay fades from transparent
to `black/[0.18]`. `overflow-hidden` keeps it inside the rounded corners.

**Headline:**

```
m-0 text-[1.2em] font-semibold leading-tight tracking-tight md:text-[1.5em]
```

The headline is `dashboard.welcomeBack` with the employee name, or
`dashboard.welcomeBackGuest` without one. A time-of-day greeting sits
above it. While `isLoading && !name`:

```
<Skeleton class="h-7 w-72 bg-white/20"/>
```

(28px tall × 288px wide bar, white at 20% opacity.)

**Date and status strip:**

- Gregorian date, followed by a Hijri date when available. The Hijri
  label uses `dir="rtl"` in either locale.
- Where leave counts are available, show the on-leave count as a button
  that opens leave review, or show “All present today”.
- At `md` and up, the insight line adds on-site and upcoming-leave
  counts or today's returners, with a leave-review link when applicable.

**Dark theme:** hero gradient deepens (`--hero-grad` flips to its dark
recipe). Text stays explicit `text-white`. Skeleton bar uses `bg-white/20`
in both themes — slightly more washed-out against the dark hero, but
still readable.

**RTL:** The date and status strip follows the locale's inline direction;
the bottom overlay spans both edges.

**a11y:**

- Headline is a real `<h2>` (semantic page heading).
- The bottom depth overlay and the returner avatar cluster are
  decorative (`aria-hidden`).

---

### 4.3 Records, approvals and unread mail widgets

**Sources:** `pages/dashboard/widgets/MyDocumentsWidget.tsx`,
`WaitingApprovalsWidget.tsx`, `SentApprovalsWidget.tsx`, `InboxWidget.tsx`,
`MyDraftsWidget.tsx`, `UnreadMailWidget.tsx`.

Every size uses `WidgetFrame`, never a nested card or a self-hidden body.
Glance and summary show linked metrics; tall and list use compact two-line
rows, capped by the packed box's `rows`. The remainder stays in a separate
`shrink-0` “+N more” link outside the clipped list. Loading skeletons and
load-error/retry feedback remain inside the same frame. Empty states use
short copy plus a direct, capability-appropriate action, not a long
instruction sentence squeezed into a truncated line (§4.5).
Colors, focus rings and surfaces use the existing tokens;
references and numeric metrics use isolated Western digits.

Preview lists share `components/dashboard/useFitCount.ts`: viewport and row
measurements reserve whole rows after each resize or font-scale change.
`WidgetProps.rows` limits preview fetching/candidates, not measured capacity;
remainder links subtract only rows actually displayed.

Glance and summary secondary text uses the shared support scale. Compact
state labels truncate with complete tooltip text; oldest-approval details
can use `line-clamp-2`. My documents shows at most one secondary state in
glance and two legend states in summary; +N opens that month's complete
Records breakdown. Frame titles use two lines while preserving the full
accessible name.

- **My documents:** title includes the localized month from `my_records.month`.
  The large completed count is `my_records.approved`, not generated-document
  activity. Nonzero approval states form the segmented bar and linked legend.
  Each state opens `/books?mine=1&status=…&from=…&to=…` using the summary's
  exact bounds (`not_submitted` maps to `none`). The tall/list preview shows
  `latest_approved`, links to `/books?open=<book_id>`, and uses a general-record
  label when there is no employee.
  Dashboard-linked mine/status/date/draft filters run server-side before the
  500-row page window; Records loads every matching page. Other entry paths
  retain their existing client filtering.
- **Needs your signature / To review:** received signing work takes priority,
  then received review work. Idle reviewers retain their received queue.
  Glance shows oldest age; summary adds its subject; tall/list preview the
  existing approval log. Queue and assigned-revision row links use
  `approvalQueueUrl` and `approvalRecordUrl`, preserving kind, version and
  pending status. Additional review work has its own filtered link.
- **Sent for approval:** number, View all and remainder use the pending sent
  queue. The needs-changes chip is a separate returned queue. Summary shows
  the oldest submission and signer; tall/list show real approval-log rows.
- **Sent to me:** keeps unread, incoming/outgoing and purpose summaries.
  Tall/list use the existing received-books query; rows open the supported
  `/ledger?tab=books&scope=incoming&book=<id>` overlay. Purpose counts describe
  the received set, not the unread count.
- **My drafts:** `my_records.drafts`, all months, links to
  `/books?mine=1&drafts=1`. All sizes intentionally remain summary-only: the
  existing Books list API has no exact drafts filter, so an arbitrary page
  must not be presented as a complete drafts preview.
- **Unread mail:** count and rows come from owner-scoped `unread_mail`, gated
  by `ledger.view`; linked Records the caller cannot read are excluded from
  both the count and preview before the row limit.
  View all opens `/ledger?tab=email`; rows open `/ledger?mail=<id>`.
  Email sync is the footer, not a separate widget. Its received-today value
  is explicitly separate from unread. Sync now requires `ledger.view` and
  refreshes dashboard, email-account and ledger caches; Configure requires
  `settings.view`. Sync failure offers an inline retry.

---

### 4.4 Workforce and operational widget content

**Sources:** `pages/dashboard/widgets/WorkforceWidget.tsx`,
`OnLeaveTodayWidget.tsx`, `ReturningWidget.tsx`, `OpenViolationsWidget.tsx`,
`ExpiringSoonWidget.tsx`, `PendingDeparturesWidget.tsx`,
`ViolationMonthsWidget.tsx`, `PermitsWidget.tsx`, `WorkforcePulseWidget.tsx`.

Every widget uses `WidgetFrame` and its packed-box tier. Glance and summary
show compact metrics; tall/list preview candidates are capped by the supplied
`rows`, with whole visible rows measured by `useFitCount` and a separate
`+N more` footer. Loading skeletons, errors with Retry, and short empty-state
copy with direct actions stay inside the same clipped frame.

- **Workforce:** working headcount links to `working=true`; our staff to
  `status=Active`, on site to `present=true`, loaned to `status=Loaned`, and
  on leave to `status=Approved&on=…` in Leaves. Employee-derived destinations
  need `employees.view`; on-site filtering additionally needs `leaves.view`,
  and the leave chip needs `leaves.view`. Denied links remain count/label text.
  The API likewise denies leave-derived filters without `leaves.view` and
  open-violation filters without `violations.view`. The filtered Employees
  section displays the total, paginates and scopes roster search.
  The Arabic loaned-status chip reads **ملحق**, matching the canonical employee
  status label; the English label and `Loaned` API/filter value are unchanged.
- **Leave:** the Dubai operational day drives links. `status=Approved&on=…`
  means date overlap, not a leave starting that day. Returning uses inclusive
  `end_from`/`end_to` covering today through today+7. Both the mobile list and
  desktop report read these filters. Counts represent leave records (one
  employee can have more than one record); rows open `/leaves?open=<id>`.
  The desktop report's filter chip bidi-isolates each interpolated ISO date
  with the shared `bidi()` helper, preserving YYYY-MM-DD order in Arabic text.
  Dashboard leave-row end dates use Western-digit `DD/MM/YYYY` via
  `formatDmy`, wrapped in `bidi()` before interpolation into the translated
  “Until” label. Returning rows keep translated relative-end labels.
- **Expiring documents:** all working-employee documents within 90 days,
  including expired ones. Rows open the employee Documents tab only with
  `employees.view`; otherwise they remain informational.
- **Pending departures:** all scheduled departures, with a true next-seven-day
  count. View all keeps `pending=1`. Cancel is offered only with
  `employees.edit` and clears only `end_date`, never reactivating an employee.
- **Open violations:** use `open_violations.count/latest`, not fabricated
  breakdown states. `violations.view` gates this projection and its legacy
  total independently of employee access; denied totals remain `null`, not zero.
  Rows open the exact employee violation; View all selects employees with an open violation.
  Employee destinations require `employees.view`; otherwise counts, labels,
  and violation previews remain informational.
- **Monthly inmate reports:** real awaiting-close months, workflow stage,
  row/pending counts and closability, linked to that month's statistics.
- **Permits:** zone-scoped security and item summaries; no 500-row item count
  proxy. Every count/preview/register link retains zone. List previews share
  the row budget; security and item remainders link to their own register.
  An XL box (≥3 columns × ≥3 rows; the default size, and the size legacy
  layouts migrate to) shows a zone toggle above two panes, security and
  item permits, each with linked count tiles and its own fitted latest list.
  Narrower XL boxes on phones use the compact list.
  Item-permit create, edit, submit and delete invalidate the summary prefix,
  refreshing every cached zone alongside the register.
- **Store:** `store_expiring` combines expired batches first with batches expiring
  within the server-provided window (60 days by default), retaining explicit
  expiry-state labels. `store_low_stock` shows items below their Minimum level.
  Both require `store.view`, share the `store-dashboard` query, link to
  `/assets/store`, and use fitted previews for tall/list boxes. Names and
  quantity units follow the UI language with bilingual fallback.
- **Workforce pulse:** glance shows coverage as a percentage; other aggregate
  tiers show scheduled/on-duty/coverage. Missing values remain unknown, reason
  codes are translated, and Open coverage opens the existing coverage sheet.

Count-dependent month, leave-record and needs-changes labels use English
one/other and all six Arabic plural categories.

---

### 4.5 WidgetFrame

**Source:** `components/dashboard/WidgetFrame.tsx`.

One `section` fills every packed widget box using
`@container/widget flex h-full min-h-0 min-w-0 flex-col overflow-hidden`,
`rounded-2xl border border-hairline bg-surface` and `p-4`.
Its accessible name is the translated title.

- Header: `flex shrink-0 items-start justify-between gap-1 pb-2`.
- `h3`: `flex min-w-0 items-start text-[0.85em] font-medium leading-snug text-muted-foreground`;
  title span: `line-clamp-2`, with the complete title in `title`.
- Optional count: `ms-1.5 inline-flex shrink-0 rounded-full bg-surface-tinted px-1.5 font-mono tabular-nums text-foreground`.
- View all: `inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded-sm text-[0.75em] font-medium text-primary`,
  with hover underline and a visible focus ring. The text uses
  `hidden @[20rem]/widget:inline` and is omitted entirely with `compact`.
  The `size-3.5 rtl:rotate-180` chevron remains; translated `aria-label` and
  tooltip name the destination even when text is hidden.
- Editing: omit the entire frame header and use `px-3 py-2`. The named
  in-flow controls header supplies the title, without duplicating it (§4.9).

The filling body is `flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden`.
There is no fixed minimum content height and no card-wide button containing
other links. Widgets own their explicit metric, row, state and footer
contents. Every actual action has a visible focus ring; dots are decorative
and always accompanied by a textual status.

**Shared widget type scale:**

- `BIG_NUMBER` / `PEOPLE_BIG`: `font-mono text-[2em] font-bold leading-none tracking-tight`,
  `tabular-nums text-foreground`.
- Frame titles and `PEOPLE_NAME`: `text-[0.85em] font-medium`;
  names also use `block truncate`.
- `WIDGET_SUPPORT`: `text-[0.75em] leading-tight`, shared by record rows,
  people metadata, remainder links and empty-state copy. Metadata adds
  `text-muted-foreground`; direct actions use `text-primary`.

**Empty states:** `WidgetEmpty` keeps a short message and a direct action in
`flex shrink-0 flex-col items-start gap-0.5 pt-1` with `WIDGET_SUPPORT`.
Its link uses `rounded-sm font-medium text-primary hover:underline` and
the shared visible focus ring. Omit the link when no permitted destination
is supplied. Create-oriented record actions open Services only when allowed;
otherwise they open the relevant register. Keep the state inside the existing
frame, not a nested or dashed card. Quick actions retains its own instructional
empty state (§4.6).

---

### 4.6 ServiceTile (shared service tile)

**Source:** `components/ui/service-tile.tsx`.

Shared whole-surface service button. The packed dashboard does not render
this component: `QuickActionsWidget` uses `ServiceArtwork` link tiles inside
`WidgetFrame`, with a tier-dependent count and column layout (§1.3).

**Surface:**

```
button.group.relative
.flex.min-h-[190px].w-full.flex-col.overflow-hidden
.rounded-2xl.bg-surface.p-5.text-start
.border-t-[4px].border-t-primary
.transition-all.duration-200
.hover:-translate-y-1.hover:shadow-lg
.focus-visible:* (same as §2.2)
```

- **Distinctive feature:** `border-t-[4px] border-t-primary` — a 4px navy
  cap on the top edge. Every service tile shares the same primary cap;
  the visual rhythm reads as a "rail" of uniform GSSG-branded tiles.

**Content:**

```
1. Artwork       ServiceArtwork when artwork is supplied; otherwise
                 emoji text-[2em] leading-none, aria-hidden
                 wrapper: block w-14 transition-transform duration-300
                 group-hover:-translate-y-1.5 group-focus-visible:-translate-y-1.5
2. Title         mt-3 text-[0.95em] font-semibold tracking-tight text-foreground
3. Description   mt-1 text-[0.72em] leading-relaxed text-muted-foreground
```

- `ServiceTile` receives `artwork`, fallback `emoji`, `title` and `description`
  as props. It does not select dashboard translation keys itself.
- Dashboard tiles use `QUICK_ACTION_META` from `lib/quickActions.ts`:
  `ServiceArtwork` with `size="gallery"` and `className="shrink-0"`,
  then `dashboard.quickActionLabels.${meta.slug}`. They have no description;
  `dashboard.quickActionDesc.*` keys have been removed.
- Dashboard links use `rounded-md px-2 py-0.5 text-[0.8em] font-semibold leading-normal text-foreground`,
  `hover:bg-surface-tinted`, `focus-visible:bg-surface-tinted` and an inset
  focus ring. Glance uses `gap-2 text-start`; other tiers use
  `flex-col justify-center gap-1 text-center`. No shared `ServiceTile`
  border cap, lift or shadow is applied.

**Hover composite:**

- Card lifts 4px + `shadow-lg`.
- Artwork/emoji wrapper bobs upward 0.375rem over 300ms on hover and keyboard
  focus, slower than the shared card lift's 200ms.

**RTL:** No physical-direction utilities used. The whole tile flips
naturally with `dir="rtl"`.

**Dashboard quick-action empty state:** no selected/allowed tiles renders
`text-[0.78em] text-muted-foreground` copy inside the existing frame,
directing the user to Customize, then Edit tiles. The frame's View all
destination remains `/services`; there is no separate dashed-outline card
or inline `WidgetEmpty` action.

**Reduced motion:** Card and artwork/emoji translations use
`motion-reduce:!translate-none motion-reduce:transition-none`.

---

### 4.8 Widget list rows

The current rows are links inside `WidgetFrame`, not card-wide buttons.
Shared primitives live in `pages/dashboard/widgets/peopleWidgetParts.tsx`
and `recordWidgetParts.tsx`; their compact hover and inset-focus patterns
are summarized in §2.3.

#### 4.8a LeaveWidgetRow

`peopleWidgetParts.tsx` supplies both leave lists with a compact semantic
link: token-colored initials avatar, locale-selected name, G-number, translated
leave type and a trailing end-date/relative-end label. Names and metadata
truncate inside the available inline size; the trailing label uses
`WIDGET_SUPPORT max-w-[45%] text-end text-warning`. Leave end dates use
`bidi(formatDmy(item.end_date))` for isolated Western-digit `DD/MM/YYYY`
inside translated copy. Focus rings are inset so clipping does not hide
them. Each row opens `/leaves?open=<leave_id>`.

#### 4.8b Returning rows

Returning uses the same row shape with translated Ends today / Ends tomorrow /
Ends in N days labels. Lists clip to the packed box's supplied row allowance
and expose the remainder as a separate matching filtered-list link.

#### 4.8c Approved-record rows

`MyDocumentsWidget` renders compact links, not the retired Recent Documents
card. Each row shows the record reference in a left-to-right `bdi`, subject,
employee name (or general-record label), completed state and creation date.
The record reference and date use `font-mono`; metadata uses
`text-muted-foreground`. The supported destination is `/books?open=<book_id>`,
never an employee URL with a nullable employee id.

#### 4.8d Unread-mail rows

`UnreadMailWidget` shows only the caller's unread-mail summary rows. Subject
and counterparty truncate inside `min-w-0 flex-1`; the entry-date label
uses an isolated Western-digit date. A small primary dot indicates unread
mail, not a fabricated incoming/outgoing breakdown. Rows link to
`/ledger?mail=<id>`, which selects the Email tab and opens the mail overlay.

#### Row navigation

Use the destination's supported overlay parameter: leaves and Records read
`open`, the Books routing desk reads `book`, Email reads `mail`, and
approvals carry the canonical assigned-version context. Do not use a
generic `?open=` link for unrelated pages.

### 4.9 In-place Customize and quick-action tile editor

**Sources:** `components/dashboard/CustomizeWidgets.tsx`,
`pages/dashboard/DashboardPage.tsx`, `components/dashboard/WidgetEditDialog.tsx`.

Customize edits the dashboard in place, not in a modal. Gap filling is
always on; the packed boxes remain the preview.

- Banner: Compact/Wide native radios and Reset, Cancel, Save layout.
  Below `sm`, instructions use `basis-full` and width/reset controls wrap.
  Reset only replaces the draft with `DEFAULT_LAYOUT`; it never saves.
- Each box has a named in-flow controls header:
  `flex min-h-11 shrink-0 items-center gap-1 border-b border-hairline bg-surface-raised px-2 sm:min-h-10`.
  The title uses `min-w-0 flex-1 truncate text-start text-[0.8125em] font-semibold text-foreground`.
  It replaces the regular frame header, not an overlay over the preview.
- At `sm` and above, show a native drag handle, footprint/chevron menu
  trigger and separate Remove button. On phones, hide drag and the separate
  Remove button; the menu trigger is `MoreHorizontal`.
- The menu offers localized Small · 1×1, Summary · 2×1, Large · 2×2 and
  Full width, plus Extra large · full width (full width, three rows; the
  permits two-pane panel), names (`dashboard.customize.sizes.*`), each with an `aria-hidden`
  SVG footprint. Selected size is `menuitemradio` with `aria-checked` and
  a checkmark. Earlier, Later and Remove share this menu; quick actions
  also includes Edit tiles. Boundary moves and saving controls are disabled.
- Control targets use `min-h-11 min-w-11`, shrinking to
  `sm:min-h-7 sm:min-w-7` on fine pointers; coarse pointers keep
  `[@media(pointer:coarse)]:min-h-11` / `min-w-11`. Menu items use
  `min-h-11 sm:min-h-8 [@media(pointer:coarse)]:min-h-11`.
- Previews stay at full opacity. Their wrapper is `min-h-0 flex-1 overflow-hidden`
  plus `pointer-events-none` and `inert` while editing; content is readable
  but cannot receive pointer or keyboard interaction.
- The available-first Add panel groups addable widgets by source page.
  Already-added widgets move into a collapsed native `details` list with a
  translated on-dashboard count and checkmarks, not disabled Add rows.
  Add appends the widget at S. At `sm` it sits below the board; at `lg`
  it is a sticky `lg:w-64` side panel with `lg:max-h-[75vh] lg:overflow-y-auto`.
- Below `sm`, hide the inline Add panel. Add widget opens a Radix Sheet,
  `w-[min(100%,24rem)] overflow-y-auto`, with safe-area top/bottom padding.
  Add, Cancel and Save layout stay in a phone action bar:
  `fixed inset-x-3 bottom-[calc(5.5rem+var(--safe-bottom))] z-40`.
  The bar is portalled to `document.body`; at `sm` it becomes static.
  The editing canvas adds `max-sm:pb-24` for clearance.
- Moving keeps focus on the moved widget's menu or drag control. Removing
  focuses its enabled Add button, or the phone Add widget trigger; Save
  layout is the fallback. Exiting restores focus to Customize.
- Cancel discards the entire draft, including width, Reset and tile edits.
  Only Save layout persists the full private layout.

Edit tiles opens the existing Radix `WidgetEditDialog` from the quick-actions
menu. Its Save changes only the in-place draft. Its retained visual treatment
follows.

#### Overlay

```
fixed inset-0 z-40 bg-black/40
data-[state=closed]:animate-out data-[state=closed]:fade-out-0
data-[state=open]:animate-in data-[state=open]:fade-in-0
```

- 40%-black scrim, Radix-driven fade in/out.

#### Body

```
Dialog.Content
fixed left-1/2 top-1/2 z-50 w-full max-w-md
-translate-x-1/2 -translate-y-1/2
rounded-2xl bg-surface p-6 shadow-xl
focus:outline-none
```

- 28rem max width (`max-w-md`), centered with negative-half translate.
- `shadow-xl`.

#### Header

```
mb-4 border-b border-hairline pb-4
  ├ Title:         text-[1.05em] font-semibold tracking-tight text-foreground
  ├ Description:   mt-1 text-[0.86em] text-muted-foreground (optional)
  └ Cap hint:      mt-2 text-[0.78em] font-medium text-muted-foreground
                     "Max N visible · 2/3" (only when maxVisible is set)
                   The "2/3" segment is font-mono and text-foreground for emphasis.
```

#### List

```
flex max-h-[60vh] flex-col gap-2 overflow-y-auto
  └ each item:
     flex items-center gap-2.5 rounded-lg
     border border-hairline bg-surface-raised
     px-3 py-2.5
     ├ [GripVertical h-4 w-4 text-faint stroke 1.6, aria-hidden]
     ├ [label flex-1 text-[0.9em] font-medium text-foreground]
     ├ [ChevronUp icon-button] + [ChevronDown icon-button]   (§2.7c)
     └ [VisibilitySwitch]                                     (custom switch, below)
```

- Row background is `bg-surface-raised` (subtly lighter than the dialog
  body's `bg-surface`) → reads as a "card-on-card" rhythm.
- Up/down arrows are disabled at row boundaries (opacity-40, cursor-not-
  allowed).
- The "Up/down arrows" approach was chosen over drag-and-drop to avoid
  pulling in `@dnd-kit` for a short list (per the source comment).

#### VisibilitySwitch (custom)

Hand-rolled because the codebase doesn't ship a shadcn `Switch`.

**Track:**

```
relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border
transition-colors
+ [checked]   border-primary bg-primary
+ [unchecked] border-hairline bg-surface-tinted
```

- 36×20px track (`w-9 h-5`).
- Checked: navy fill + matching border.
- Unchecked: cream tint with a hairline border.

**Thumb (`absolute start-[2px]`):**

```
inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm
transition-transform
+ [checked]   translate-x-4 rtl:-translate-x-4
+ [unchecked] translate-x-0
```

- 14×14px white disc.
- `start-[2px]` anchors to the inline-start edge so the translate math is
  identical in LTR and RTL. The `rtl:-translate-x-4` flips the sign so
  the thumb slides toward the inline-end direction.

**`role="switch" aria-checked"`** — proper switch semantics.

#### Footer

```
mt-5 flex items-center justify-between border-t border-hairline pt-4
  ├ "Reset to defaults" (inline-button-link, §2.4)
  └ flex items-center gap-2
       ├ Cancel (outline pill, §2.5)
       └ Save   (primary pill, §2.5; shows Loader2 spinner when isSaving)
```

**Save behavior:**

- Clamps visibility to `maxVisible` before calling `onSave`; the dialog also
  blocks the off→on toggle once the cap is hit.
- Saves the quick-action tile list into the in-place layout draft. No widget
  pair is locked outside this editor; Save layout persists the full draft.

**Open/close behavior:**

- The dialog mounts its `<DialogBody>` only when `open === true`, so the
  local draft state is fresh on every open. Avoids a `useEffect` to sync
  props → state.
- Outside-click / Escape / overlay-click all close.

---

### 4.10 Monthly inmate report workspace

**Sources:** `pages/application/statistics/StatisticsTab.tsx`,
`WorkflowControls.tsx`, `ExportWorkspace.tsx`, `RegisterDocument.tsx`, and
`registerPresentation.ts`.

The surrounding workspace is ordinary bilingual application UI: controls,
task labels, validation, actor selection, history, and notifications resolve
from the active English or Arabic locale and follow the document direction.
Control layout uses logical start/end properties, action labels may wrap, and
the same preparation, review, approval, return, and reasoned-reopen controls
must remain reachable at desktop and narrow widths and at every supported font
scale.

The report paper is intentionally different from its shell. Preview, print,
PDF, and rich clipboard table content initiated by this workspace are always
Arabic and RTL. The paper is fixed to A4 portrait and retains physical
reference proportions; application language, theme, and font scale do not
change the official document's language, colors, measurements, or typography.
IDs, dates, references, and wing codes inside the RTL report use explicit LTR
change the official document's language, colors, measurements, or typography.
IDs, dates, references, and wing codes inside the RTL report use explicit LTR
direction. There are no report language or orientation controls. Save as PDF
suggests the Arabic report title plus the selected year and month
(`سجل مخالفات المسلكية الشهـري_2026-09`), never the application's generic tab
title, and the tab title is restored once the print dialog closes.

Save as PDF suggests the Arabic report title plus the selected year and month
(`سجل مخالفات المسلكية الشهـري_2026-09`), never the application's generic tab
title, and the tab title is restored once the print dialog closes.

The report contains an Arabic masthead, exactly two four-cell metadata rows,
the selected population tables, an optional eight-row whole-month summary,
and three performed-actor identity blocks. A partial extract keeps its extract
caption even when the summary is disabled. Rich clipboard output includes the
selected tables, extract caption when applicable, and optional summary, but
excludes masthead, metadata, and actor blocks. Its plain-text twin preserves
the same values. Table headers repeat across printed pages; rows have no fixed
height or clipping, and the complete actor block appears once at the end.

Workflow status is separate from the paper. The controls show the month's
current state and the server's allowed actions and blockers remain
authoritative; a draft shows no performed actors and no closure timestamp. A
month closed before this lifecycle existed prints empty actor blocks rather
than invented approvals.
