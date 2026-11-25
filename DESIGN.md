# DESIGN.md

Visual + interaction reference for the GSSG Manager web app. **Token-first.**
Read this when you need to know what something looks like, what tokens it
pulls from, or how a button should behave. Each numbered section lives in its
own file under `docs/design/`; the index below maps every `§N.M` reference to
its file. Open only the section your task needs. Document a new page as the
next numbered section in a new file, and add it to the index.

**Conventions used throughout these files:**

- Color and other design tokens are referenced by CSS custom-property name
  (`--primary`, `--surface-tinted`). The Tailwind class that consumes a token
  is shown alongside (e.g. `text-foreground` → `--text` → `#1c1f24`).
- Pixel and class values are quoted **verbatim from the code**. No rounding,
  no idealisation — if the code says `min-h-[280px]`, this doc says
  `min-h-[280px]`. The doc tracks what *is*, not what *should be*.
- **Light theme + LTR** is the baseline description. Dark theme and RTL
  deltas are called out per section only where they differ.
- All sources are in `frontend/src/`. Paths are relative to that root unless
  noted otherwise.
- Tokens live in `index.css` (`:root` for light, `[data-theme="dark"]` for
  dark, and a Tailwind v4 `@theme inline` block that wires CSS variables to
  utility classes).

---

## Index

- [§1 Foundations](docs/design/01-foundations.md): 1.1 Color tokens · 1.2 Typography ·
  1.3 Spacing & layout · 1.4 Radius scale · 1.5 Motion tokens · 1.6 Focus & a11y ·
  1.7 RTL conventions · 1.8 GSSG wordmark
- [§2 Button system](docs/design/02-button-system.md): 2.1 Shadcn `<Button>` matrix ·
  2.2 Card-as-button · 2.3 Row-as-button · 2.4 Inline button-link · 2.5 Pill button ·
  2.6 Nav-link (TopNav) · 2.7 Icon-button · 2.8 Disabled state convention
- [§3 Chrome](docs/design/03-chrome.md): 3.1 TopNav · 3.2 AaSlider · 3.3 LanguageToggle ·
  3.4 ThemeToggle · 3.5 NavBell + NavBellPopover · 3.6 AccountMenu · 3.7 LockOverlay ·
  3.8 Toasts (AppToaster)
- [§4 Dashboard page](docs/design/04-dashboard.md): 4.1 Page shell · 4.2 Hero ·
  4.3 Records, approvals and unread mail widgets · 4.4 Workforce and operational widget
  content · 4.5 WidgetFrame · 4.6 ServiceTile (shared service tile) · 4.8 Widget list rows ·
  4.9 In-place Customize and quick-action tile editor · 4.10 Monthly inmate report workspace
- [§5 Animation appendix](docs/design/05-animation.md): every named animation on the
  Dashboard and chrome
- [§6 Not yet documented](docs/design/06-not-yet-documented.md): out-of-scope areas, token
  gaps to clean up, legacy color tokens, documentation gaps
- [§7 Ledger Books workspace](docs/design/07-ledger-books.md)
- [§8 Store delivery-note scanning](docs/design/08-store-delivery-scan.md)
