## 6. Not yet documented

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

Things observed in the code that this first pass intentionally doesn't
cover. Add to this list as you discover more — and remove items as they're
documented.

### Out of scope for this pass

- **Mobile / narrow-viewport chrome.** Dashboard compact/wide packing and phone sizes are covered
  in §4.1, and Hero uses responsive padding and layout. The phone chrome — `MobileTopBar`, the
  account / notifications popovers, `NavDrawer` and, for landscape phones >= 768px, the desktop
  `TopNav` — follows these rules (asserted in Chromium by `frontend/e2e/mobile-header.spec.ts`;
  see "Not verified" below for what that cannot show):
  - The header is a non-scrolling sibling above the page scroller (`[data-ptr-scroller]`); nothing is
    `position: fixed` to it. The shell root is `h-dvh` (not `h-screen`), so on a browser whose dynamic toolbars
    make 100vh taller than the visible area the shell still matches the visible viewport.
  - Phone bar padding: inline `max(1rem, --safe-left, --safe-right)`, top `--safe-top + 0.75rem`, bottom
    `0.75rem` — i.e. >= 12px of breathing room above the 44px controls beyond the safe inset (also with no inset,
    e.g. Android or landscape). The `env()` insets are physical, so the larger side is used on both — no LTR/RTL
    variants (`viewport-fit=cover` is set in `index.html`). Pinch zoom stays enabled.
  - Menu, bell and avatar targets stay 44 CSS px at any text size. The `bg-primary` phone bar gives the
    wordmark the remaining width: `on-dark`, up to 138px wide (22px high), scaled down whole and hidden
    below a 72px brand container. Below 180 CSS px (a 360px phone at 200% zoom), gaps and side padding
    collapse so all three targets still fit. The bell trigger uses `leading-none` so its glyph line box
    cannot stretch the header past the popover cap's height calculation.
  - On a coarse pointer (`pointer-coarse:`), EVERY control in the header, the account / notifications panels
    and the drawer is >= 44 x 44: the Aa A / slider / A, language toggle, theme switch, lock-timer steppers,
    layout segments, "Mark all read", "View all in inbox", the nav links and the TopNav utilities. A mouse keeps
    the compact desktop widgets (asserted at 1280 x 800).
  - Narrow panels reflow instead of clipping (a 320 / 390px phone at 200% zoom is a 160 / 195 CSS px viewport, so
    a 136 / 171px panel; root text 32px at 320px is the same problem in rem). The account, notifications and
    drawer panels are `@container`s: below 200 CSS px the lock-timer stepper, the layout segments and the Aa
    A / slider / A stack at the row's full width (every part still 44px); below 11rem the account identity
    strip stacks (avatar, then name, role chip, e-mail) and below 13rem each notification row puts its icon and
    chevron on one line and the text under them. The thresholds are in rem where the cause is rem-sized padding
    and icons (so they follow the text size) and in px where it is the fixed 44px targets. Every label, name,
    role chip and count wraps (`[overflow-wrap:anywhere]`); the only intentional single-line ellipsis is
    message text (e-mail subject / sender / preview, `data-message-text`), which opens in full from the row.
    No panel adds horizontal page overflow at any of these sizes, and zoom is never disabled.
  - Landscape phones (844x390, 932x430) and tablets get `TopNav`: its side padding is `max(1rem, --safe-left/--safe-right)`
    per side, its top padding clears the top inset (see §3.1), and the destination strip scrolls sideways on touch
    when 44px targets do not all fit. A strip with destinations hidden past one physical edge paints a soft
    scroll-shadow on that edge only (`index.css`, `@media (pointer: coarse)`): nothing shows when it fits and the
    shadow moves to the other edge once scrolled, in RTL too.
  - Popover panels are anchored to the header, height-capped to the exact header height and scroll inside
    themselves (see §3.6); the placement follows the bar that renders (`phone` prop), never an `md:` variant,
    so a larger or smaller BROWSER default font size (which moves Tailwind's rem-based `md`, not the px query that
    picks the bar) cannot detach them. On a phone/touch screen the panel is the only scroller (no nested
    notification list scroller). The drawer is capped at `100% − 48px`, scrolls, clears the notch on its
    inline-start side, keeps scrolled-to controls clear of the status bar / home indicator (`scroll-pt/pb`),
    reveals whatever the focus trap focuses (Radix wraps Tab with `preventScroll`), and returns focus to
    the menu button BY REFERENCE (`returnFocusRef`), not by remembering `document.activeElement`. The phone bar is
    not `md:hidden` either. Still keyed on `md` (unchanged, out of this pass): the bottom tab bar and the main
    area's bottom padding, which at a browser font under 16px stop applying between 48rem and 768px.
  - Not verified without a device: real iOS Safari (toolbar/notch/home indicator, whether `100vh` vs `dvh`
    matters, tap-focus and mouse-event synthesis, whether an outside tap on plain content closes the popovers
    — they close on `window` `mousedown`) and real Android Chrome. The e2e emulates `env()` insets with CDP and
    emulates "taps do not focus buttons" by cancelling `mousedown`; both are Chromium models, not WebKit.
    The `h-dvh` change is a spec-based expectation, unverified on a phone.
- **Pages other than Dashboard.** Employees / Application / Ledger /
  Books / Settings each get their own §4.x section in a follow-up pass.
- **AccountMenu when on Settings page.** AccountMenu hides the "Email
  settings" action when `onOpenSettings` isn't passed — happens on the
  Settings page itself but not documented above.

### Token gaps to clean up

- `bg-muted` references in `Avatar`, `Badge` (neutral tone), `EmptyState`
  icon container, `Skeleton`. The token doesn't exist in `@theme inline`.
  Likely renders via a Tailwind v4 default. Should be migrated to
  `bg-surface-tinted` everywhere.
- `Badge` non-neutral tones (`active`, `warning`, `danger`, `info`) hard-
  code the Tailwind palette and **do not theme in dark mode**. The pale
  green / amber / red / blue backgrounds become harsh against `#131826`.
  Migrate to semantic soft-tones (`bg-success-soft text-success` etc.) —
  `ViolationMonthsWidget` already uses those success/warning label pairs.
- (Fixed) shadcn Button `secondary` / `outline` / `ghost` variants now hover to
  `bg-surface-tinted` instead of `bg-accent` (GSSG red).
- (Fixed) shadcn Button and ConfirmDialog use the defined theme-aware
  `bg-destructive` / `text-destructive-foreground` pair with solid hover fills.

### Legacy color tokens (per CLAUDE.md "durable architectural notes")

The following CSS variables exist in older files but no longer have
definitions in the active token set (`--sand-100`, `--sand-200`,
`--navy-700`, `--navy-900`, `--crimson-600`, `--rule`). They no-op
against Phase 17 tokens. Affected files (per CLAUDE.md): LedgerEntryForm,
ItemsTableField, ClearanceTableField, ViolationCheckboxesField,
CounterpartyPicker, StarButton, SendToVaultDialog. None of these render
on the Dashboard, but worth noting since a future "this section also" pass
will trip over them.

### Documentation gaps

- The serif font used in LockOverlay's welcome line ("Georgia, Noto Naskh
  Arabic, serif") is the only serif on the site, and the Naskh family is
  no longer imported (replaced by Sans Arabic per Phase 12 decision §1).
  In Arabic mode the line falls back through the system stack until
  something with Naskh-like proportions is found. Decide whether this is
  intentional (ceremonial fallback) or to be retired.
