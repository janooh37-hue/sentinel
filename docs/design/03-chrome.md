## 3. Chrome

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

The signed-in shell switches navigation by viewport ([§6 Phone navigation](06-phone-navigation.md)). The privacy lock sits above either layout.

### 3.1 TopNav

[TopNav](../../frontend/src/components/shell/TopNav.tsx) links the wordmark to Home, then shows the destinations available to this user. At narrower desktop widths, labels collapse before utilities become unreachable. Icon-only destinations retain a translated accessible name and the active-page indicator. Touch users can scroll an overflowing destination strip.

### 3.2 Text size

[AaSlider](../../frontend/src/components/shell/AaSlider.tsx) offers four stops: 16, 19, 22 and 24 px. The end buttons and slider control the same setting. Keep them usable with a keyboard and on a coarse pointer.

### 3.3 Language

[LanguageToggle](../../frontend/src/components/shell/LanguageToggle.tsx) switches the working language. Navigation, panels and their accessible labels follow the language; employee IDs and references keep their reading direction.

### 3.4 Theme

[ThemeToggle](../../frontend/src/components/shell/ThemeToggle.tsx) switches between the light and dark palettes. Use the app's `data-theme` attribute for themed assets, not the operating system's color preference.

### 3.5 Notifications

[NavBell](../../frontend/src/components/shell/NavBell.tsx) shows a bell glyph, no badge for zero, and `99+` above 99. Assistive technology gets the actual unread count and expanded state. The [popover](../../frontend/src/components/shell/NavBellPopover.tsx) keeps “Mark all read” disabled while it is pending. Give the panel room to wrap at large text sizes and one scroll surface on touch.

### 3.6 Account menu

The [profile menu](../../frontend/src/components/shell/AccountMenu.tsx) holds identity, account actions, lock timeout and lock layout. Dashboard weather is a separate preference here for accounts using the generic dashboard; the badge itself is not a settings control. Enabling weather explains the location lookup before the first request. Choosing or cancelling returns focus to the trigger. See [§4.2](04-dashboard.md#42-hero).

### 3.7 LockOverlay

**Sources:** `components/shell/LockOverlay.tsx`,
`components/shell/LockOverlay.css`, `lib/useLockState.ts`, and
`lib/appLockContext.ts`.

Full-screen privacy lock rendered above all routes as a controlled,
non-dismissible Radix `Dialog.Root` (`z-index: 99` overlay, lock content
above it). The authenticated session remains valid behind the overlay;
unlocking re-verifies the signed-in user's password through
`/auth/verify-password`. Only a successful verification closes it — Escape,
outside pointer/focus interaction, and any background dialog's own close
control are all suppressed on the lock's root. Toasts are hidden while the
lock is open (`body:has([data-lock-overlay]) [data-sileo-viewport]`).

**Modal focus ownership:** the lock is a real Radix `Dialog.Root`/`Portal`/
`Content`, not a plain `<div>` with dialog ARIA attributes — visual stacking
alone doesn't grant DOM focus/pointer ownership, and an already-open Radix
modal elsewhere in the tree (notably the Word handoff dialog,
`pages/books/WordHandoffDialog.tsx`) keeps its own focus trap and pointer
capture active underneath a lock that isn't itself part of the same
focus-scope stack. Being a real `Dialog.Root` lets the lock join that stack
and reliably become topmost. Password focus is set in `onOpenAutoFocus`
(after the modal has acquired ownership, not on a bare mount effect); a
successful unlock restores focus to the prior workflow's control, or the
next surviving open dialog, or `#main-content` as a last resort — see
`restoreSurvivingWorkflowFocus` in the source. `aria-hidden` on an ancestor
is deliberately **not** treated as non-focusable there: unlike `inert` (see
`CapabilityGate.tsx`), `aria-hidden` alone doesn't remove real DOM focus, and
rejecting it can drop restoration silently when Radix's shared `hideOthers`
bookkeeping has marked a still-usable dialog hidden for an unrelated reason.

**Preserving an in-progress Word handoff across a lock cycle:**
`lib/appLockContext.ts` exposes the shell's existing lock boolean read-only
(`Shell` in `App.tsx` provides it; no second timer or lock store).
`WordHandoffDialog` consumes it to defer presenting a **newly arrived**
session while locked — it keeps polling and retains the session, but
doesn't mount a competing dialog over the password field; unlocking presents
it once, without a second create/reopen request. An already-open handoff
(and any of its own nested dialogs, e.g. the Discard confirmation) stays
mounted through the whole lock cycle untouched. `components/books/
BookWordActions.tsx`'s `WordReopenButton` mounts its dialog whenever it
holds a retained (non-voided) session, not only while the record's
`edit_session` is still absent — that flag can flip active via an
`invalidateQueries` refetch before the user ever sees the dialog, reliably
so once presentation is deferred by a lock, so the button must not read it
as "nothing to show."

**Automatic lock:**

- `useLockState(status === 'authed', timeoutMs)` reads the signed-in user's
  server-persisted timeout. New accounts default to 30 minutes; the profile
  stepper offers 30 seconds, 1, 2, 5, 15, or 30 minutes.
- `gssg.lastActivity` lives in `localStorage` so idle time is shared across
  tabs and survives a window restart. Activity writes are throttled to the
  smaller of 15 seconds or one quarter of the selected timeout.
- Deadline checks run at the smaller of 30 seconds or one sixth of the
  selected timeout (with a 5-second floor), and whenever a hidden tab becomes
  visible. This keeps the 30-second option responsive without waking long
  timers unnecessarily.
- `gssg.locked` remains in `sessionStorage` so an in-app reload stays locked.
  Unlock and fresh login both refresh the activity deadline.

**Frozen Desk visual language:**

- The actual application remains visible but unreadable beneath a dark
  `--hero-grad` scrim and 14px backdrop blur.
- A thin, tabular live clock is paired with Gregorian and Umm al-Qura Hijri
  dates. Arabic uses the same hierarchy in RTL; shift ranges are isolated with
  `<bdi dir="ltr">` so their chronological order never reverses.
- The unlock surface is vertically centered on desktop in all three layouts
  and becomes a frosted bottom sheet at `≤760px`, raised above the on-screen
  keyboard via the Visual Viewport API. It contains the linked employee
  photo/initial, localized welcome, pill password field, show/hide control,
  circular submit control, idle note, inline API error, and localized
  sign-out action.
- All animation is gated by `prefers-reduced-motion: no-preference`.

**Three per-account layouts:**

1. **Command band** — clock above one horizontal operations rail, unlock
   centered below.
2. **Central stack** — the same hierarchy inside one large glass instrument
   panel.
3. **Briefing console** — clock and operational context share a compact
   two-column console; unlock is centered beneath it, with the
   approvals/inbox/expiry digest as a strip below the login.

The layout choice is not made on the lock screen itself — it is a glyph
segmented control (`LockLayoutControl`) grouped with the screen-lock timer in
the account menu, persisted server-side on `User.lock_layout` (mirrors
`idle_lock_seconds`) via `PATCH /auth/me/lock-layout`. The lock screen reads
`SessionUser.lock_layout` once per mount; an unrecognized value falls back to
Command band.

**Privacy-safe operational glance:**

- Current and next shift details come from the viewer's authorized
  `GET /workforce/dashboard/snapshot` scope, for aggregate readers with a
  scope or employees with linked self access.
- Approvals, inbox, and expiry show aggregate counts only from already-cached
  React Query data. Names, subjects, record references, and notification
  details are never rendered on the lock screen.
- Weather uses the explicitly approved client-side flow: BigDataCloud performs
  approximate IP geolocation, then Open-Meteo receives the returned coordinates
  for current temperature, WMO condition, daily high/low, and humidity. Both
  requests are keyless, cached for 30 minutes, localized, abortable, and fail
  closed by omitting weather.
  The Dashboard shares the lookup cache, not its own display preference.

**Accessibility:**

- Root contract: `role="dialog"`, `aria-modal="true"`, localized `aria-label`,
  explicit `dir`, and password autofocus.
- Every icon-only control has an accessible name. Visible controls retain
  keyboard focus rings; the layout switcher is a named `role="group"`.
- English and Arabic keys are peers under `lockScreen`; no inline language
  ternaries or `defaultValue` fallbacks remain.

### 3.8 Toasts (AppToaster)

**Sources:** `lib/toast.ts` (the API), `lib/toastFit.ts` (pill measuring and
clause split), `lib/toastHold.ts` (hover/focus hold), `components/shell/AppToaster.tsx` +
`AppToaster.css` (the Sileo host), `components/shell/toastParts.tsx` (badge
glyphs, countdown, reference chip, server text), `lib/toastAnnouncements.ts`
(screen-reader channel). Notices come from [Sileo](https://sileo.aaryan.design)
`0.1.6`, pinned and patched (`frontend/patches/sileo@0.1.6.patch`, see Hover),
mounted once in `App.tsx` for both the signed-out and signed-in shells.
**Never import `sileo` outside `lib/toast.ts` / `AppToaster.tsx`.**

**API.** `toast`, `toast.success|error|warning|info|loading`, `toast.promise`
and `toast.dismiss(id?)` from `@/lib/toast`; options `id`, `description`,
`reference`, `duration`, `action: { label, onClick }`, `icon`. Behaviour the
adapter owns:

| Concern | Rule |
| ------- | ---- |
| Identity | Every call gets a unique id, so notices stack, and every id a call returns can be passed back as `id` to update that toast in place (`const id = toast.loading(…)` then `toast.success(…, { id })`; `timesheet-cell-locked`). A fixed id raised again after its toast closed is a fresh toast. Sileo's own default shares one id and would replace every notice. |
| Duration | 4 s default (Sonner's, unchanged by the Sileo migration; Sileo's own is 6 s). An explicit `duration` overrides it. `Infinity` stays until dismissed; `loading` always does. A deferred-delete Undo passes its own commit window as `duration`. The body stays open until the toast closes. |
| Pill vs body | The collapsed pill holds one line, measured in the page's font (about 284px of title; 36 characters where nothing can be measured). A message too wide for it leads with its first clause (split after `.` `:` `;` `؛`, after `?` `!` `؟`, or at a spaced dash) and the rest moves into the body; with no clause that fits, the whole message moves into the body under a localized state title (`common.toastState.*`). A short message with a `description` keeps the message as the title. The newest toast opens its body by itself; any toast opens on hover or keyboard focus. |
| Server text | In the Arabic UI, a message with Latin letters and no Arabic (the server's English error detail, a file name, a status) is not used as the title: an error is titled `common.toastServerError` ("تعذّر إكمال الطلب") and the text sits in the body as `lang="en" dir="ltr"`, aligned to the body's start edge. Loading toasts are exempt: Sileo never opens their body, so the text stays in the pill. A 403 never reaches a toast as server text: `apiErrorMessage` (`lib/api.ts`) first maps refusal codes that say more than "no permission" (`ACCOUNT_REJECTED`, `DOCX_LOCKED_AFTER_SIGNING`, … in `CODE_MESSAGE_KEYS`) to their own translated message, and turns any other 403 into `common.forbiddenError` ("لا تملك صلاحية لهذا الإجراء" / "You don't have permission for this") in both languages. A new 403 code with a specific meaning gets a `CODE_MESSAGE_KEYS` entry and EN/AR keys. Error toasts take their text from `apiErrorMessage`, never `err.message`. |
| Reference | `reference` (a record number) rides in the pill as `message · REF`, direction-isolated with U+2068/U+2069, when the toast has no other body and it fits; otherwise it is a mono chip (`.toast-ref`) in the body. Announced either way. |
| Repeats | An id-less, action-less notice raised again while its toast is up updates that toast in place with a count (`Network error ×3`) and restarts its timer. A fixed id or an action is never merged. |
| Neutral | `toast(msg)` is `info`, or `action` when it carries an action. |
| Action | Runs `onClick`, then closes the toast (Sileo does not). The button is sized to its label on its own row at the start of the body; with no body text it is centred in the body (`toast-action-only`). A timed action toast (an Undo) wraps its badge glyph in a countdown ring that drains over the toast's window, pauses while the stack is held by pointer or focus, and restarts with Sileo's timers on release (they restart from the full duration). A follow-up action (open the record, open the Scan Inbox, continue editing, an Undo that is not a deferred delete) passes `duration: 8000`; a deferred-delete Undo passes its commit window and returns `() => toast.dismiss(id)` so the toast never outlives the commit. |
| Glyphs | The badge carries the app's lucide set: Check, X, TriangleAlert, Info, LoaderCircle (spinning), and ArrowRight for actions, mirrored in Arabic (`rtl:-scale-x-100`). `icon` replaces it. |
| Dismiss | Swipe, click (not on a loading toast), or Escape while focused. `dismiss()` with no id clears all. |

**Scan inbox.** Only `auto_filed` scans can be undone. Operator-filed (`filed`)
and dismissed scans are terminal: their success toasts carry no Undo action
and use the default duration. Keep destination references/descriptions and
per-call toast ids; the auto-file follow-up to open the record keeps its 8 s window.

**Save monitoring.** The application preview owns its save loading toast. A
terminal job result updates that same id; five consecutive polling errors
replace it with the localized network warning, not a claim that saving failed.
Leaving the preview or page, replacing the tracked job, or starting another
generation dismisses any unresolved save notice.

**Theme and colour.** The host passes the app theme (`<html data-theme>`) to
Sileo, which draws the *inverse* pill. The pill is filled from the app, not
Sileo's neutrals: the navy `--rail` on the cream page, the light theme's raised
cream `#fafaf6` on the near-black page; the light pill's body text is
`--rail-text`. State tones in `AppToaster.css` are the inverse
theme's `--success`/`--accent`/`--warning`/`--info` values, tuned for ≥ 4.5:1
against the pill (warning on the light pill is `#9a4507`, a shade darker than
`--warning`). A theme change flips live toasts.

**Position and scale.** Placement is the same in both languages. Desktop uses
`bottom-center`, 90px above the bottom edge, at 110% zoom; bodies expand upward.
Phones use `top-center`, 12px plus `env(safe-area-inset-top)` below the top edge,
at 105% zoom; bodies expand downward and may briefly overlay the header. The
existing `useIsMobile` breakpoint (below 768px) chooses the placement. Phone
zoom is capped to `viewport width / 350px` so even a narrow screen holds the
whole toast. Sileo's viewport padding is removed and offsets are divided by
zoom, so the requested distances are rendered pixels. Zoom covers only the
viewport; title-fit probing and Sileo's width/height measurements stay in CSS
pixels. A resize updates the placement for new toasts; Sileo pins existing
toasts to the edge where they were raised until they close.

**RTL.** Position does not change with language. Text, the badge and the
action follow `<html dir>`; the body uses `text-align: start` and Arabic body
text a 1.6 line height. Titles are not title-cased. Sileo positions the pill
header by physical `left` and leaves its 10px of spare room on the right, so in
Arabic the host shifts the header right by that room: the badge sits 8px from the
pill's right edge and the room trails the title, mirroring English.

**Scan-back dock.** `ScanBackDock` (`pages/scanBack/ScanBackDock.tsx` +
`ScanBackDock.css`) is drawn as a toast, collapsed or open, in its own bottom
inline-end corner. Its collapsed pill uses the toast pill's fill (navy `--rail`
on the cream page, `#fafaf6` on the dark page), 40px height, a 24px round badge
(Printer, warning tone at 20% behind it) and the toast title type (0.825em,
500) in the warning tone (`#fbbf24` / `#9a4507`); all Arabic dock text is 5%
smaller than English, in both the collapsed pill and the open body, without
shrinking thumbnails, icons or hit targets. The chevron and dismiss are
the toast description colour. Open, it is an expanded toast: the body grows up
out of the pill in the same fill with Sileo's 16px radius, square at its
inline-end bottom corner where the pill continues it; the pill's top corners go
square and a 16px concave fillet fills the inside corner beside it (the join
Sileo's gooey filter draws). The body re-points the app's colour tokens
(`--text`, `--text-muted`, `--surface-tinted`, `--hairline`, `--border`,
`--border-strong`, `--info`, `--info-soft`, `--primary`) to the toast palette,
so rows, mono ref chips, dashed drop targets and focus rings follow the
toasts: description colour for text, `--rail-faint` / 72% ink for muted text,
the info tone for hover and drop, and "View all" as Sileo's action button
(action tone on a 15% wash). Thumbnails keep their white paper. The body opens
with the toasts' spring (none under reduced motion). `items-end` is logical, so
the pill sits in the corner in both directions; never add an `rtl:` alignment
override. The dock rests 1.5rem from the bottom on desktop and 5.5rem plus the
safe area on mobile (above the BottomTabBar), independently of the toast stack.
The open body is capped to `50dvh` and the available room above the dock; its
rows scroll.

**Hover.** Sileo 0.1.6 gave the hovered toast the single "open" slot, collapsing
the newest under it; when their bodies differed in height the stack shifted, slid
the hovered pill from under the pointer and closed it again. The patch removes
that hand-off: a hovered toast opens on its own and the newest stays open, so
nothing below the pointer moves. On a Sileo upgrade, re-check the patch applies and
`AppToaster.test.tsx` "keeps the newest toast open…" still passes (it fails without it).

**Motion.** Sileo's CSS honours `prefers-reduced-motion`; its pill is animated
by motion's JS springs, which the host switches off with
`MotionGlobalConfig.skipAnimations` when the preference is `reduce`. Two
animations stay under `reduce`: the loading spinner and the Undo countdown, a
slow in-place drain that says how long Undo is on offer.

**Accessibility.** Sileo's viewport is `aria-live` only while a toast exists and
its SVG titles would name the toast, so the host (1) silences the viewport and
hides the canvas and state icon, and (2) announces every notice through two
always-mounted regions — `role="status"` (polite) and `role="alert"` (errors).
Focusing a toast replays Sileo's hover path, so the body opens and the timer
pauses for keyboard users. A collapsed body is `visibility: hidden`, so its
action is neither visible nor tabbable until the toast opens.

**Stacking, lock, print.** `z-index: 999999999` (above dialogs and the document
viewer). The lock overlay hides the viewport and the announcers
(`LockOverlay.css`); print hides both and the wrapper carries `data-print-hide`.

**Known limits (Sileo 0.1.6).** Only the newest toast shows its body without
hover, so in a stack older toasts read as their title until hovered (the
announcers still carry their full text).
`Infinity`-duration toasts with a description open on hover/focus only. Sileo's
body is always its full 350px wide, which is why a lone reference goes in the pill.
