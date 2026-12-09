## 6. Phone navigation

[Design guide](../../DESIGN.md) · [Shell](../../frontend/src/App.tsx) · [Viewport query](../../frontend/src/lib/useIsMobile.ts)

At widths up to 767 CSS px the shell uses [MobileTopBar](../../frontend/src/components/shell/MobileTopBar.tsx), the [navigation drawer](../../frontend/src/components/shell/NavDrawer.tsx) and the bottom tab bar. A landscape phone wide enough for TopNav still needs touch targets. Do not infer the input method from width.

- The header is a non-scrolling sibling above the page scroller (`[data-ptr-scroller]`); nothing is
  `position: fixed` to it. The shell root is `h-dvh` (not `h-screen`), so on a browser whose dynamic toolbars
  make 100vh taller than the visible area the shell still matches the visible viewport.
- Header padding clears the larger horizontal safe inset, with a 0.75rem minimum. Use 0.25rem above and below the controls beyond the top inset. At widths up to 180px the horizontal minimum falls to 0.25rem and gaps collapse.
- The bar uses the theme background and a 124px `surface` wordmark. Hide the mark if its container is narrower than 72px; do not shrink 44px menu, bell or avatar targets.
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
- Popover panels are anchored to the header, height-capped to the viewport below the header and scroll inside
  themselves (see §3.6); the placement follows the bar that renders (`phone` prop), never an `md:` variant,
  so a larger or smaller BROWSER default font size (which moves Tailwind's rem-based `md`, not the px query that
  picks the bar) cannot detach them. On a phone/touch screen the panel is the only scroller (no nested
  notification list scroller). The drawer is capped at `100% − 48px`, scrolls, clears the notch on its
  inline-start side, keeps scrolled-to controls clear of the status bar / home indicator (`scroll-pt/pb`),
  reveals whatever the focus trap focuses (Radix wraps Tab with `preventScroll`), and returns focus to
  the menu button by reference (`returnFocusRef`).

[Mobile header browser tests](../../frontend/e2e/mobile-header.spec.ts) cover reflow and simulated insets. They do not establish how Safari's real toolbars, keyboard or notch behave.
