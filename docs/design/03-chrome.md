## 3. Chrome

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

The TopNav and LockOverlay always sit above the Dashboard. Documented here
once so the Dashboard sections (§4) don't repeat the chrome description.

### 3.1 TopNav

**Source:** `components/shell/TopNav.tsx`.

**Anatomy:**

```
┌─────────────────────────────────────────────────────────────────────┐
│ bg-surface · flex-nowrap · border-b                                 │
│                                                                     │
│ [GSSG wordmark │ tagline]  [Destinations]  [Aa · Lang · Theme · …]  │
│  dashboard link            NAV_ITEMS       utilities · ms-auto      │
└─────────────────────────────────────────────────────────────────────┘
   Widest tier shown; see adaptation below.
```

**Container:**

```
flex flex-nowrap items-center gap-7
border-b border-border bg-surface
px-8 pb-3.5 pt-[max(0.875rem, safe-top + 0.75rem)]
```

- Total height scales with `[data-font-scale]` — the 0.875rem bottom padding, the top padding and the tallest
  control (the avatar trigger) determine it. Approximately 64px at root 16px; ~76px at root 19px.
- The top padding is `max(0.875rem, --safe-top + 0.75rem)`: with no inset (a desktop, a landscape phone) it is
  the unchanged 0.875rem; under a status bar / notch inset (a standalone iPad, any >= 768px touch window with a
  top inset) the controls start >= 12px below it, like the phone bar. `[data-topnav]` side padding already
  follows the side insets.
- Header gap: `gap-7` (1.75rem) at 1960px and up; `0.5rem` below, with
  side padding `max(1rem, --safe-left/--safe-right)` per physical side.
  Content scales 20–24 also use the compact gap and padding.

**Brand link:**

- `BrandWordmark` (`surface`, `w-[126px] shrink-0`), linking to `/`
  with the localized Dashboard label.
- Tagline sits beside the mark behind a hairline divider
  (`border-s border-border ps-4`), in `text-[0.8em]` with
  `rtl:tracking-normal`. It is visible only from 1960px, and is also
  hidden at content scales 20–24.

**Nav:**

- `NAV_ITEMS` order (`components/shell/navItems.ts`): Dashboard,
  Employees, Vehicles, Assets, Ledger, Leaves, Services, Records,
  Permits. Visibility follows role and capabilities.
- `.topnav-destinations` uses `ms-5` and `gap-1` in the widest tier.
  Below 1960px, `margin-inline-start: 0.75rem` keeps the mark from
  reading as destination zero, and the link gap is `0.125rem`.
  At content scales 20–24 the extra start margin is zero.
- `text-[0.95em]`.
- Inactive / active states: see §2.6.

**Adaptation** (`index.css`, changes accumulate):

| Width | Change |
| ----- | ------ |
| Below `1960px` | Hide the tagline; tighten the header and destination gaps. |
| Below `1640px` | Hide the Aa range and language word; keep the Aa buttons and language icon. |
| Below `1380px` | Set destination link inline padding to `0.5rem`. |
| Below `1280px` | Show icon-only destinations; each link keeps its accessible name. |

Content scales 20–24 use icon-only destinations and hide the tagline,
Aa range and language word at any width; the header font is capped at
`18px`.

**Right cluster:**

- `ms-auto flex shrink-0 items-center gap-3.5` — pinned to the inline-end.
- AaSlider, LanguageToggle and ThemeToggle lead; AccountMenu is last.
  Intake, email baskets, gateway status, notifications, debug and
  settings appear between them as permitted.

**Dark theme:** TopNav inherits `bg-surface` and `border-border` which both
flip via the dark token set — chrome darkens to `#131826` with a `#2a3148`
underline. The wordmark follows the app theme via `tone="surface"` (§1.8).

**RTL:**

- `ms-/me-` utilities flip correctly.
- The nav itself doesn't reverse — DOM order is preserved; only the
  cluster mirrors via `ms-auto`.
- Active underline (`after:left-0 after:right-0`) spans both edges, so
  it's symmetric in both directions.

---

### 3.2 AaSlider

**Source:** `components/shell/AaSlider.tsx`. Snaps to one of `[16, 19, 22, 24]`.

**Anatomy:**

```
┌─────────────────────────────────────┐
│ [ A ]  ▬▬●▬▬▬▬▬▬▬▬▬▬  [ A ]         │
│  small   track + thumb   large       │
└─────────────────────────────────────┘
   rounded-full bg-surface-tinted px-3 py-1.5 gap-2
```

**Pill (outer container):**

```
inline-flex items-center gap-2
rounded-full bg-surface-tinted
px-3 py-1.5
```

**Small "A" button:** `text-[0.78em] font-semibold text-muted-foreground`.
Click decrements one stop. Disabled at min.

**Big "A" button:** `text-[1.15em] font-bold text-foreground`. Click
increments one stop. Disabled at max.

**Range input:** Native `<input type="range">`, `h-1 w-[100px]`,
`appearance-none rounded-full bg-border`. The thumb is custom-styled via
the `.aa-slider::-webkit-slider-thumb` + `::-moz-range-thumb` rules in
`index.css`:

```css
.aa-slider::-webkit-slider-thumb {
  width: 16px; height: 16px; border-radius: 50%;
  background: var(--primary);
  border: 2px solid var(--surface);
  box-shadow: 0 1px 4px rgba(0,0,0,0.2);
  cursor: pointer;
  transition: transform 0.15s;
}
.aa-slider::-webkit-slider-thumb:hover { transform: scale(1.2); }
```

- Thumb is a navy disc, ringed by `--surface` so it pops against the
  tinted pill.
- Hover scales 1.2× over 150ms.
- Firefox version uses `::-moz-range-thumb` with no transition (Firefox
  parity intentionally simpler).

**a11y:**

- Range carries `aria-label="Text size"`, `aria-valuemin`,
  `aria-valuemax`, `aria-valuenow` (the current snapped px value).
- Buttons carry `aria-label="Decrease text size"` / `"Increase text size"`.

**Dark theme:** Pill stays on `--surface-tinted` (dark navy). Thumb
becomes the dark-mode `--primary` (light blue) ringed by the dark
`--surface`.

---

### 3.3 LanguageToggle

**Source:** `components/shell/LanguageToggle.tsx`.

**Anatomy:** Single button showing 🌐 + the *other* language's name.

```
inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[0.9em]
transition-colors
hover:bg-surface-tinted
```

- When current language is EN: shows `🌐 العربية` (with `text-[0.9em]`
  rendering in Noto Sans Arabic because of `[dir="rtl"]` … wait — the
  *button label* renders in Arabic font even in LTR because the `:lang(ar)`
  selector matches on the *element*'s language attribute. The toggle
  button itself doesn't carry `lang="ar"`, so this *doesn't* auto-swap.
  In practice the Arabic glyphs in "العربية" use whatever font supports
  them in the user agent's fallback — Inter doesn't have Arabic so it
  cascades to a system Arabic font.) **Behavior:** the label is always
  legible in both modes regardless.
- When current language is AR: shows `🌐 English` (LTR-flowed even inside
  an RTL document because the Latin glyphs force LTR layout on the span).

**`aria-label`:** "Switch to English" / "Switch to Arabic" — always
describes the destination, matching the label text's meaning.

**Click handler:**

```
i18n.changeLanguage(isAr ? 'en' : 'ar')
```

`lib/i18n.ts` listens for `languageChanged` and writes `<html lang>` +
`<html dir>`. Tailwind RTL utilities react immediately.

---

### 3.4 ThemeToggle

**Source:** `components/shell/ThemeToggle.tsx`.

**Anatomy:** Sliding switch with a sun on the right and a moon on the left.
The thumb (white circle) hides the active mode and reveals the other.

```
<label class="theme-switch relative inline-block h-[30px] w-[56px] cursor-pointer">
  <input type="checkbox" role="switch" .../>            (visually hidden)
  <span class="theme-switch-slider absolute inset-0 rounded-[30px]"/>  (track)
  <span class="theme-switch-sun absolute left-[32px] top-[6px] h-[18px] w-[18px]">   (sun SVG)
  <span class="theme-switch-moon absolute left-[6px] top-[4px] h-[18px] w-[18px]">    (moon SVG)
</label>
```

**Track:**

- Light theme (checked = false): `background-color: #73C0FC` (a sky blue —
  **hard-coded color, does not theme**).
- Dark theme (checked = true): `background-color: #183153` (a deep navy —
  also hard-coded).
- Transition: `transition-colors duration-300`.

**Thumb (`::before` pseudo-element):**

- `26 × 26 px`, `border-radius: 16px`, `background-color: #e8e8e8` (off-
  white, hard-coded).
- Positioned `left: 2px; bottom: 2px` when off (sun visible on right).
- `transform: translateX(26px)` when on (moon visible on left).
- Transition: `transition: transform 0.4s`.

**Icons:**

- **Sun**: stroke yellow `#ffd43b`, rotates 360° over 15s (`linear infinite`).
- **Moon**: filled `#73C0FC`, tilts -10°→+10°→0 over 5s (`linear infinite`).
- Both `pointer-events-none` so the click always lands on the underlying
  checkbox.

**Focus:**

- Visible-focus shows `box-shadow: 0 0 0 2px #183153` around the track.

**Reduced motion:**

- Sun rotation and moon tilt both `animation: none`.
- Thumb `transition: none` — the slide-over still happens, just instantly.

**Theme-toggle is the one component in the chrome that does NOT use the
GSSG color tokens.** The colors are intentionally toy-like (sky-blue +
white pill, navy + white) to read as a recognizable "OS settings toggle"
metaphor. Don't tokenize them.

---

### 3.5 NavBell + NavBellPopover

**Source:** `components/shell/NavBell.tsx`, `NavBellPopover.tsx`.

#### NavBell (trigger only)

```
relative rounded-lg p-2
transition-colors
hover:bg-surface-tinted
pointer-coarse: inline-flex min-h-[44px] min-w-[44px] items-center justify-center
```

- On a coarse pointer (touch) the button is a real 44 x 44 CSS px target (px, not rem, so it stays 44px
  at any text size); a mouse keeps the compact box. In the phone bar (`MobileTopBar`) the trigger also
  drops its padding and line-height so the box is exactly 44px at every text size.
- 🔔 emoji at `text-[1.05em]`, `aria-hidden`.
- Badge (when `count > 0`):

```
absolute -end-0.5 -top-0.5
flex h-[18px] min-w-[18px] items-center justify-center
rounded-full bg-accent
px-1 text-[10px] font-bold leading-none text-white
ring-2 ring-surface
```

- `min-w-[18px]` keeps the badge a circle when the count is a single digit
  and an oval when it's two digits.
- Label is `"99+"` when count > 99.
- White text on `--accent` (red) in both themes — the badge is the one
  place red is allowed to glow brightly.
- `ring-2 ring-surface` provides the "punched-out of the chrome" look.

**Accessibility:** `aria-label` is localised (`appBar.notifications` / `appBar.notificationsUnread`:
`"Notifications, N unread"` in English, `"الإشعارات، N غير مقروءة"` in Arabic); `aria-haspopup="dialog"`,
`aria-expanded` reflects the panel.

#### NavBellPopover (panel)

```
absolute end-0 top-full z-50 mt-2 w-[380px]
rounded-2xl
border border-hairline bg-surface
shadow-xl
```

- 380px wide, anchored to the inline-end of the bell on the TopNav. On the phone bar it uses the shared header
  placement (see §3.6 Panel), and the PANEL is the only scroller on a phone/touch screen.
- `shadow-xl` — heaviest shadow on the page; the panel needs to read
  clearly over arbitrary content beneath it.

**Header:**

```
flex items-center justify-between
border-b border-hairline px-4 py-3
  ├ <h3 text-sm font-semibold text-foreground>Notifications</h3>
  └ "Mark all read" button (§2.4 pattern) — hidden when count = 0; 44 x 44 minimum on touch
```

**Body (3 states):**

| State              | Render                                                        |
| ------------------ | ------------------------------------------------------------- |
| Loading            | 3 fake rows: animated `bg-border` rounds + bars, gap-2, py-6  |
| Empty              | `<EmptyState icon={Inbox}>` with i18n message, `py-10`        |
| Has items          | `<ul>` of row-as-button entries (§2.3). Desktop mouse: `md:max-h-[360px] md:overflow-auto`. Phone and any touch screen: no list scroller — the capped panel scrolls, so the footer link is one drag away |

**Row layout:**

- `h-8 w-8` avatar with initials, `bg-primary-soft text-primary`
- Subject line (truncated, `text-[0.9em] font-semibold`, `dir="auto"`)
  + optional Paperclip icon for attachments
- Date stamp on the end: `font-mono text-[0.7em] text-muted-foreground`,
  format = `HH:mm` if today else `dd MMM`
- Counterparty name below subject (truncated, `text-xs`, `dir="auto"`)
- Preview snippet below that (truncated, `text-xs text-muted-foreground/80`,
  `dir="auto"`)

**Submitter decision rows:**

- Immediately below the awaiting-approval reminder, show up to five unseen signing-manager
  decisions, newest first. They share the mail row's keyboard focus, logical layout,
  truncated subject (`dir="auto"`), and short date format. The shared phone panel remains
  the sole touch scroller; row targets have a 44px minimum on coarse pointers.
- A 32px tone-soft circle contains Check (`bg-success-soft text-success`) for approval,
  Undo2 (`bg-warning-soft text-warning`) for return, or X (`bg-accent-soft text-accent`)
  for rejection. The verdict word also leads the title, so color is never the only signal.
- Title: `Approved · REF` (or Returned / Rejected); approved reports say Reviewed.
  The reference is direction-isolated. Below it: subject, then the localized manager name
  with a “By” label and the timestamp at inline-end. Returned/rejected notes have one
  muted, truncated, direction-aware preview line.
- Decision totals contribute to the trigger badge and empty-state check. “+N more decisions”
  opens Approvals → Sent; opening a decision marks the record seen and opens its pinned
  version in the Sent context. “Mark all read” is available for unread mail or decisions
  and clears both authorized categories. Inmate reporters do not receive this panel.

**Footer:**

- Optional `"+ N more unread"` line when `total_unread > items.length`.
- `<Link to="/ledger?tab=email">` styled like the inline-button-link pattern, with
  an `ArrowRight` icon (`min-h-[44px]` on touch). The arrow rotates 180° in RTL.

**Open/close:**

- Toggle on bell click.
- Closes on Escape key or outside click (`mousedown` listener).
- Closes when any row is clicked (after navigation fires).

---

### 3.6 AccountMenu

**Source:** `components/shell/AccountMenu.tsx`.

#### Trigger

Avatar-only button (see §2.7d). Renders the linked employee's photo when
available; falls back to initials from `identity.name_en[0]` or the
configured email's local-part initials.

```
<button class="flex items-center justify-center gap-2 rounded-full p-0.5
               transition-colors hover:bg-surface-tinted
               pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]">
  <Avatar h-9 w-9 (phone bar: 36px) bg-primary-soft text-primary ring-1 ring-border>
    [AvatarImage from identity.photo_url] OR
    [AvatarFallback (initials)]
  </Avatar>
</button>
```

#### Panel

```
absolute z-50 mt-2 top-full
rounded-2xl border border-hairline bg-surface shadow-xl
focus-visible:outline-none
TopNav:     end-0 w-80   max-h-[calc(100dvh - safe-bottom - max(0.875rem, safe-top + 0.75rem)
                                    - max(2.5rem, 44px) - 0.5rem - 0.75rem)]
phone bar:  inset-x-[max(0.75rem, safe-left, safe-right)] ms-auto max-w-80
            max-h-[calc(100dvh - safe-top - safe-bottom - 2.75rem - 45px)]
overflow-y-auto overflow-x-hidden overscroll-contain
```

Placement is shared with the notifications popover (`components/shell/headerPopover.ts`) and is chosen by the BAR
THAT RENDERS, not by a breakpoint: `MobileTopBar` passes `phone` to `AccountMenu` / `NavBellPopover`, the TopNav
passes nothing, and no placement class is an `md:` variant. Which bar renders is a JS px query (`useIsMobile`,
767px) while Tailwind's `md` is 48rem, which follows the BROWSER's default font size (864 / 960 / 1152px at
18 / 20 / 24px, 576px at 12px), so a placement keyed on `md` hung the panels off the wrong anchor whenever the
two disagreed. The phone cap mirrors the phone header's real height exactly (`safe-top + 0.75rem + 44px +
0.75rem + 1px` border, then the `mt-2` gap, then 0.75rem of margin above the bottom inset); change `MobileTopBar`
and the cap together. The TopNav cap is the same arithmetic from the TopNav row (`max(0.875rem, safe-top +
0.75rem)` top padding + the `max(2.5rem, 44px)` avatar trigger that sets the row height + `mt-2` + 0.75rem), not
a flat guess, so it grows with the text size and the top inset. At 1024x768 and Aa22 the panel's content
(687px) is taller than the 682px under the header even with no margin, so it scrolls inside itself there (about
20px; every control reachable, nothing clipped): that is the content's height, not the cap's.

- 20rem wide (`w-80`) on the TopNav — scales with font-scale.
- **Phone bar:** the trigger wrapper is `static`, so the panel is positioned against the phone
  `<header>` (`relative`) instead of the 44px avatar. It hangs under the header, spans the width between
  the safe insets (capped at 20rem, flush with the inline-end edge via `ms-auto`, so it mirrors in RTL
  without a variant), is capped to the dynamic viewport and scrolls inside itself. No row can end up
  off-screen at 320px, landscape, or the largest Aa size.
- **Touch targets:** on a coarse pointer every control in the panel is >= 44 x 44 CSS px: the lock-timer
  steppers (`44px` columns), the lock-screen layout segments, the "Link this account" row and all full-width
  rows. The timer and layout rows wrap their stepper under the label instead of overflowing at large text.
  A mouse keeps the compact 28x30 / 36x30 widgets (pinned by the desktop assertion in `mobile-header.spec.ts`).
- `role="dialog"` + `aria-label="Account"`, `tabindex="-1"`. Focus moves into the dialog on open and returns
  to the avatar on Escape, an outside tap or an item (`usePopoverFocus` finds the trigger in the DOM, so it
  works when a tap — as in Safari — never focused the button); a tap that lands on another focusable control
  keeps its focus.

**Identity strip (linked variant):**

```
┌──────────────────────────────────────────────────────────────┐
│ [56px Avatar]   Hamdan Al-Shamsi   [ADMIN]                    │
│                 Operations Manager                            │
│                 G3082 · ops@gssg.ae                          │
│                 ✉ Synced 5 min ago                            │
└──────────────────────────────────────────────────────────────┘
  flex items-center gap-3 border-b border-hairline px-4 py-4
```

- Photo `h-14 w-14`, same `bg-primary-soft text-primary ring-1 ring-border`
  base as the trigger but bigger.
- Name: `text-[0.95em] font-semibold text-foreground truncate`.
- **Role chip** (inline next to name):
  - Admin: `bg-primary-soft text-primary` + `text-[0.65em] font-semibold
    uppercase tracking-[0.08em]` + `rounded-full px-2 py-0.5`. Light: navy
    on pale blue. Dark: light-blue on deep navy.
  - Manager: same shape but `bg-success-soft text-success`. Light:
    forest-green text on pale green. Dark: emerald on deep green.
  - Operator: no chip.
- Position: `text-[0.78em] text-muted-foreground`.
- Employee ID + email: `text-[0.78em] text-muted-foreground`, ID in
  `font-mono`.
- Last sync row: `text-[0.78em] text-muted-foreground` + Mail icon
  (`h-3 w-3` stroke 1.7). Label updates every minute via a local interval
  (`setInterval(setNow, 60_000)`).

**Identity strip (un-linked variant):**

Shows just `account.email` (or "No account configured") + the same last-sync
label below — no name/position/role/G-id rows.

**Link CTA** (renders only when an account is configured but identity is
not linked):

```
flex w-full items-center gap-2
border-b border-hairline bg-warning-soft
px-4 py-2.5
text-start text-[0.82em] font-medium text-warning
transition-colors
hover:bg-warning-soft/80
```

- Amber callout. `LinkIcon` `h-3.5 w-3.5` stroke 1.7.
- Click opens Settings page (parent's `onOpenSettings`).

**Actions block:**

```
flex flex-col py-1.5
  ├ "Lock app"          — Lock icon + text
  ├ LockTimerControl    — Timer icon + discrete stepper
  ├ "Settings"          — Settings icon + text (when onOpenSettings is passed)
  └ "Sign out"          — LogOut icon + text (when onSignOut is passed)
```

Regular action buttons use `flex w-full items-center gap-2.5 px-4 py-2.5
text-start text-[0.9em] text-foreground`, a `bg-surface-tinted` hover, and
`h-4 w-4 text-muted-foreground` icons at stroke 1.7.

The timer row is a `min-h-[54px]` `bg-surface-raised` band between hairline
rules. Its compact `[-] value [+]` stepper moves only through 30 seconds, 1,
2, 5, 15, and 30 minutes. The current value is a mono `role="status"`
output; boundary and in-flight controls are disabled. RTL reverses the
physical order naturally, while Arabic labels keep the app's prevailing
Western digits.

**Open/close:** Same `Escape` + outside-click pattern as NavBellPopover.

---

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

- Current/next shift times come from the existing
  `GET /workforce/dashboard/snapshot` projection and render only when the user
  has `workforce.self.view` or `workforce.dashboard.view`.
- Approvals, inbox, and expiry show aggregate counts only from already-cached
  React Query data. Names, subjects, record references, and notification
  details are never rendered on the lock screen.
- Weather uses the explicitly approved client-side flow: BigDataCloud performs
  approximate IP geolocation, then Open-Meteo receives the returned coordinates
  for current temperature, WMO condition, daily high/low, and humidity. Both
  requests are keyless, cached for 30 minutes, localized, abortable, and fail
  closed by omitting weather.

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
