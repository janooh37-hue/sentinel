## 1. Foundations

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

### 1.1 Color tokens

All colors are defined as CSS custom properties in `index.css`. Light theme is
the default (set on `:root`); dark theme switches them via `[data-theme="dark"]`
on the `<html>` element (driven by `<ThemeToggle>` via `persistTheme`).

The `@theme inline` block at the top of `index.css` aliases each CSS variable
into a Tailwind v4 token, which is how `bg-primary`, `text-foreground` etc.
get their values. **Adding a new color token requires updating both the
variable and the alias.**

#### 1.1.1 Surface & background

| Tailwind class            | CSS var                | Light       | Dark        | Purpose                                                 |
| ------------------------- | ---------------------- | ----------- | ----------- | ------------------------------------------------------- |
| `bg-background`           | `--bg`                 | `#f5f4f1`   | `#0a0e18`   | Page background behind all surfaces (cream / near-black) |
| `bg-surface`              | `--surface`            | `#ffffff`   | `#131826`   | Card and panel background                                |
| `bg-surface-raised`       | `--surface-raised`     | `#fafaf6`   | `#1a2034`   | Slightly elevated row in lists, dialog body items        |
| `bg-surface-tinted`       | `--surface-tinted`     | `#f0eee8`   | `#1f263b`   | Hover wash for rows + interactive surfaces               |
| `bg-store-art-surface`    | `--store-art-surface`   | `#fafaf6`   | `#fafaf6`   | Fixed light backing for Store item artwork previews, not text/UI surfaces |

Store item Picture pickers use `bg-store-art-surface` behind the large preview
and every drawing option. The backing intentionally stays light in both themes
so the brown carton, jar and glove details retain their intended contrast;
selection rings/checkmarks and surrounding form controls remain theme-aware.

#### 1.1.2 Primary (GSSG navy)

| Tailwind class                | CSS var               | Light       | Dark        | Purpose                                          |
| ----------------------------- | --------------------- | ----------- | ----------- | ------------------------------------------------ |
| `bg-primary`, `text-primary`  | `--primary`           | `#0d2845`   | `#5778cf`   | Brand color. Buttons, active nav, action arrows. |
| `bg-primary-hover`            | `--primary-hover`     | `#1d3a5e`   | `#7491db`   | One step lighter; hover state on primary buttons |
| `bg-primary-soft`             | `--primary-soft`      | `#e8edf3`   | `#1c2849`   | Tinted background for primary-tone chips & avatars |
| `text-primary-text`           | `--primary-text`      | `#0d2845`   | `#8aa4e8`   | Primary-tone **text** (links, selected chip label/count, inline figures). ≥ 4.5:1 on surface, raised, tinted and `primary-soft` in both themes; dark `--primary` is only 3.4:1 on `primary-soft`. |
| `text-primary-foreground`     | `--on-primary`        | `#ffffff`   | `#0a0e18`   | Foreground when on primary bg. **Dark theme flips to dark text** (because primary is now light blue). |

> **Dark-theme note:** primary becomes a mid-blue rather than navy, and
> `--on-primary` flips to near-black. Anywhere code writes white text over
> `bg-primary`, this still reads cleanly in dark mode because Tailwind's
> `text-primary-foreground` resolves to the token, not literal white.

#### 1.1.3 Accent (GSSG red)

Used **sparingly**: `MyDocumentsWidget` returned-state dot,
`SentApprovalsWidget` needs-changes chip, `WaitingApprovalsWidget`
high-priority label, and error/destructive text.

| Tailwind class           | CSS var            | Light       | Dark        |
| ------------------------ | ------------------ | ----------- | ----------- |
| `bg-accent`, `text-accent` | `--accent`       | `#c8102e`   | `#ef4858`   |
| `bg-accent-hover`        | `--accent-hover`   | `#a30d24`   | `#f56b78`   |
| `bg-accent-soft`         | `--accent-soft`    | `#fbe5e8`   | `#3a1820`   |
| `text-destructive-text`  | `--destructive-text` | `#b91c1c` | `#fca5a5` |

`text-destructive-text` is the error **text** colour for alerts and query
errors on a destructive/accent tint (≥ 5.3:1 light, ≥ 8:1 dark); plain
`--destructive` drops to ~4.1:1 on its own tint.

#### 1.1.4 Status tones (success / warning / info)

| Tailwind class    | CSS var            | Light       | Dark        | Where used                                  |
| ----------------- | ------------------ | ----------- | ----------- | ------------------------------------------- |
| `bg-success`      | `--success`        | `#047857`   | `#34d399`   | WorkforceWidget on-site dot, UnreadMailWidget sync-enabled dot |
| `bg-success-soft` | `--success-soft`   | `#d6f0e4`   | `#142d23`   | ViolationMonthsWidget closable label, Manager chip |
| `bg-warning`      | `--warning`        | `#b45309`   | `#fbbf24`   | WorkforceWidget on-leave dot, UnreadMailWidget sync-off dot |
| `bg-warning-soft` | `--warning-soft`   | `#fbedd8`   | `#3a2a10`   | ViolationMonthsWidget blocked label, link-account banner |
| `bg-caution`      | `--caution`        | `#ca8a04`   | `#facc15`   | Attendance's middle rung: arrived inside the grace |
| `bg-caution-soft` | `--caution-soft`   | `#fef3c7`   | `#3b2f11`   | The same day's wash in the month grid       |
| `bg-info`         | `--info`           | `#1d4ed8`   | `#60a5fa`   | WorkforceWidget loaned dot, MyDocumentsWidget pending dot |
| `bg-info-soft`    | `--info-soft`      | `#e0e8f8`   | `#1c2940`   | NavBellPopover approval and scan-inbox icons |

#### 1.1.5 Text

| Tailwind class           | CSS var          | Light     | Dark      | Use                                      |
| ------------------------ | ---------------- | --------- | --------- | ---------------------------------------- |
| `text-foreground`        | `--text`         | `#1c1f24` | `#e6e9f2` | Default text. Card titles, big numbers.  |
| `text-muted-foreground`  | `--text-muted`   | `#5a6068` | `#8a93a7` | Secondary text, captions, meta lines.    |
| `text-faint`             | `--text-faint`   | `#8b9098` | `#5f6678` | Tertiary — chevron icons in card corners |

#### 1.1.6 Borders & rules

| Tailwind class       | CSS var            | Light     | Dark      | Use                                          |
| -------------------- | ------------------ | --------- | --------- | -------------------------------------------- |
| `border-border`      | `--border`         | `#e6e4dd` | `#2a3148` | Default global border (`* { border-color }`) |
| `border-border-strong` | `--border-strong` | `#d4d1c8` | `#3a4360` | Slider track. Rarely used.                   |
| `border-hairline`    | `--hairline`       | `#efece5` | `#1f263b` | Internal card dividers (header→body, breakdown→action) |

#### 1.1.7 Composite tokens

| CSS var       | Light value                                                       | Dark value                                                        | Used by                                                |
| ------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| `--hero-grad` | `linear-gradient(135deg, #0a1f3a 0%, #0d2845 50%, #1d3a5e 100%)` | `linear-gradient(135deg, #050816 0%, #0d1428 50%, #1a2540 100%)`  | DashboardHero background, LockOverlay backdrop         |
| `--mountain`  | `rgba(13, 40, 69, 0.18)`                                          | `rgba(87, 120, 207, 0.22)`                                        | Defined in index.css; no current consumer in frontend/src |

> **Smart-link chips** (employee G-numbers and book refs auto-detected in
> ledger email bodies) are defined inline in `index.css` via `color-mix(in
> oklab, var(--primary) 10%, transparent)` (employee) and the same recipe
> with `var(--accent)` (book). Not Tailwind classes — selectors are
> `[data-smart-link='employee']` / `[data-smart-link='book']`.

#### 1.1.8 Token gaps to be aware of

- `bg-muted` and `text-muted` are referenced by `Avatar`, `Badge` (neutral
  tone), `EmptyState` icon container, `Skeleton` — but no `--color-muted`
  exists in `@theme inline`. These render fine in practice because Tailwind
  v4 falls back to a built-in muted shade, but they don't theme via the
  GSSG token system. **Don't introduce new `bg-muted` usages.** Use
  `bg-surface-tinted` instead.
- `Badge` non-neutral tones (`active`, `warning`, `danger`, `info`) hard-code
  Tailwind palette colors (`bg-emerald-50 text-emerald-700` etc.) **and do
  not switch in dark theme**. This is a known wart; flagged in §6.

---

### 1.2 Typography

Three families are bundled offline via `@fontsource`:

| CSS var          | Family                                                                     | Loaded by                                                          |
| ---------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `--font-sans`    | `"Inter Variable", "Inter", ui-sans-serif, system-ui, sans-serif`         | `@fontsource-variable/inter/index.css`                             |
| `--font-mono`    | `"IBM Plex Mono", ui-monospace, "SF Mono", Consolas, monospace`            | `@fontsource/ibm-plex-mono/{400,500}.css`                          |
| `--font-arabic`  | `"Noto Sans Arabic", "Inter Variable", system-ui, sans-serif`              | `@fontsource/noto-sans-arabic/{400,500,700}.css`                   |

**Family switching:**

- Sans is the default applied to `body`.
- Arabic kicks in automatically via `:lang(ar), [dir="rtl"] { font-family:
  var(--font-arabic) }`. **`<html lang="ar">` flips the whole tree.**
- Monospace is applied via the `font-mono` class (and the `[class*="tabular"]`
  selector). Used for: G-numbers, dates, ID labels, ref numbers, counts.
  Always pair with `font-variant-numeric: tabular-nums` (already on by
  default via the `[class*="tabular"]` selector and `tabular-nums` utility).
- Body has `font-feature-settings: "ss01", "cv11"` for Inter — slightly
  geometric `0`/`a` variants.
- `body` has `-webkit-font-smoothing: antialiased` and `text-rendering:
  optimizeLegibility`.

**Font scale (page-level zoom):**

Controlled by `[data-font-scale="N"]` on `<html>`, set by `AaSlider` via
`persistFontScale`. The attribute value is an integer; out-of-band integers
snap to the nearest declared stop.

| `data-font-scale` value | Resolved `html { font-size }` | Use                          |
| ----------------------- | ----------------------------- | ---------------------------- |
| `13`–`16`               | `16px`                        | Smallest                     |
| `17`–`19`               | `19px`                        | Default                      |
| `20`–`22`               | `22px`                        | Larger                       |
| `23`–`24`               | `24px`                        | Largest                      |

`AaSlider` snaps to exactly **16 / 19 / 22 / 24** (see `FONT_SCALE_STOPS` in
`lib/theme.ts`). Legacy persisted values from older builds map to the
nearest stop without a server round-trip.

**em-relative sizing convention:**

The Dashboard does **not** use `text-sm` / `text-base` / `text-lg` for
most labels. It uses Tailwind arbitrary `text-[0.86em]` etc. so the text
scales relative to the inherited size — which means a card label gets
larger as the font scale moves up. Standard em stops seen on the dashboard:

| Class            | Use                                                                |
| ---------------- | ------------------------------------------------------------------ |
| `text-[2em]`     | Record and people widget metrics (`BIG_NUMBER`, `PEOPLE_BIG`) |
| `text-[1.2em]` / `md:text-[1.5em]` | Hero headline                                    |
| `text-[1.15em]`  | LockOverlay welcome line                                           |
| `text-[1.05em]`  | NavBell glyph, WidgetEditDialog title                              |
| `text-[1em]`     | LockOverlay account email                                          |
| `text-[0.95em]`  | TopNav nav links, AccountMenu name                                 |
| `text-[0.92em]`  | LockOverlay Unlock button                                          |
| `text-[0.9em]`   | LanguageToggle label, dropdown actions                             |
| `text-[0.86em]`  | WidgetEditDialog description                                       |
| `text-[0.85em]`  | Widget frame titles, people names, WidgetEditDialog Save button    |
| `text-[0.82em]`  | LockOverlay paragraph, dialog reset link                           |
| `text-[0.8em]`   | Quick-action tile labels, TopNav tagline                           |
| `text-[0.78em]`  | Footnotes, breakdown rows, last-sync labels                        |
| `text-[0.75em]`  | Widget support copy, record rows, metadata, footers and View all    |
| `text-[0.72em]`  | Service-tile description, smaller meta, role chips                 |
| `text-[0.7em]`   | NavBell-popover row timestamp                                      |
| `text-[0.65em]`  | Admin/Manager role chips                                           |

Standard Tailwind sizes (`text-xs` = 0.75rem, `text-sm` = 0.875rem,
`text-base` = 1rem) are also used, but **rem-based**. Both approaches honor
the font-scale slider; the em-based ones additionally cascade inside cards.

**Tracking & weight conventions:**

- Big numbers: `font-bold` + `tracking-tight` + `tabular-nums`
- Headings (`h2`/`h3`/`h4`): `font-semibold tracking-tight` (rarely
  `font-bold`)
- Card labels (the `header` line above big numbers): `font-medium`,
  muted color
- Tabs / nav links / action arrows: `font-semibold` for active, `font-medium`
  for inactive
- Role chips & uppercase labels: `font-semibold uppercase
  tracking-[0.06em]` (badges) or `tracking-[0.08em]` (Admin/Manager chip) or
  `tracking-[0.18em]` (LockOverlay "APP LOCKED" strap)
- `leading-none` is used on big numbers and pills so the line-box matches
  the glyph height

---

### 1.3 Spacing & layout

The Dashboard supports compact and wide canvases. Compact is centered at
`max-w-[1180px]`; wide uses the available width.

**Page shell** (`<DashboardPage>` root):

```
flex flex-1 flex-col overflow-hidden bg-background
  └ min-h-0 flex-1
      └ PullToRefresh
          └ w-full px-4 pb-12 pt-6 md:px-7
             + compact: mx-auto max-w-[1180px]
```

- Horizontal padding: `px-4`, switching to `md:px-7`.
- Top padding: `pt-6`; bottom padding: `pb-12`.
- The packed widget board replaces separate top, bottom and section grids.

> All `rem`-based values scale with the `[data-font-scale]` stops in §1.2.
> At root font-size = 16px, `1rem = 16px`; at root 19px, `1rem = 19px`;
> etc. Don't translate rem to fixed px — the whole point of the rem-first
> approach is that the AaSlider resizes paddings and gaps too.

**Card padding:** `WidgetFrame` uses `p-4`, switching to `px-3 py-2`
while editing; the shared `ServiceTile` uses `p-5`. The Hero uses
`px-4 py-4 md:px-8 md:py-6`.

**Widget board:** `grid w-full min-w-0 flex-1 gap-3.5` with inline
``gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` `` and
`gridAutoRows: '9.25rem'`. Each packed article receives explicit
`gridColumn` and `gridRow`; see §4.1 for sizes and tiers.

**Quick actions:** `QuickActionsWidget` owns an internal
`grid min-h-0 flex-1 auto-rows-fr gap-x-2 gap-y-1`. Glance stacks two
horizontal artwork-and-label links in one column; other tiers center artwork
above labels. The column budget is 2 on a two-column board, otherwise
`Math.min(box.w * 2, 8)`, capped to the number of visible actions. Other tiers
show at most `columns * Math.max(box.h, 1)` actions, not a separate page-level
four-column grid.

**Vertical rhythm:** Hero `mb-4 md:mb-6`; the “My Widgets” heading container
uses `mb-3.5`. The board and Add widgets panel sit in
`flex flex-col items-start gap-4 lg:flex-row`.

**Chrome (TopNav):** `pb-3.5 pt-[max(0.875rem, safe-top + 0.75rem)]`.
At 1960px and up the header uses `px-8` and `gap-7`, with `ms-5` on the
destination strip. Below 1960px the header gap is `0.5rem` and the strip
adds `0.75rem` at inline-start. The right cluster uses `ms-auto`; see
§3.1 for the compact and large-text rules.

---

### 1.4 Radius scale

The system declares four radii in `@theme inline`:

| Class           | CSS var          | Value  | Use                                                  |
| --------------- | ---------------- | ------ | ---------------------------------------------------- |
| `rounded-sm`    | `--radius-sm`    | `8px`  | Small interactive surfaces (NavLink, dialog row containers) |
| `rounded-md`    | `--radius-md`    | `12px` | Medium surfaces (shadcn Button, AaSlider buttons, icon-button tiles) |
| `rounded-lg`    | `--radius-lg`    | `16px` | Larger pills (TopNav nav-link, password input)       |
| `rounded-full`  | `--radius-pill`  | `99px` | Pills (approval chips, dialog actions, AccountMenu trigger) |

The Dashboard uses Tailwind's default `rounded-2xl` (1rem) for Hero,
packed widget articles and `WidgetFrame`. Shared surfaces with the same
radius include `ServiceTile`, dropdown panels, LockOverlay form and
WidgetEditDialog body. This is a project convention rather than a named token.

Other radii used inline:
- `rounded-md` for record-widget links; `rounded-lg` for people-widget links
- `rounded-[30px]` for the ThemeToggle track (hard-coded inside the component)
- `rounded` (4px) for the active-nav underline pseudo-element

---

### 1.5 Motion tokens

Shared entrance motion is tokenized in `index.css`:
`--motion-entrance: 220ms` and
`--ease-out-expo: cubic-bezier(0.16, 1, 0.3, 1)`.
Other durations remain local to their components.

| Duration  | Used by                                                      |
| --------- | ------------------------------------------------------------ |
| `120ms`   | Smart-link chip background fade                              |
| `150ms`   | AaSlider thumb scale hover                                   |
| `200ms`   | ServiceTile hover lift, NavLink hover, brand-link hover scale |
| `300ms`   | ServiceTile emoji bob, ThemeToggle slider background swap    |
| `400ms`   | ThemeToggle thumb translate (`transition: transform 0.4s`)   |
| `220ms`   | Shared entrance fade-up (`gssg-fade-up`)                      |
| `5s`      | ThemeToggle moon tilt                                        |
| `15s`     | ThemeToggle sun rotation                                     |

| Easing                                  | Used by                                                       |
| --------------------------------------- | ------------------------------------------------------------- |
| `cubic-bezier(0.16, 1, 0.3, 1)` (out-expo) | `gssg-fade-up` entrance animation                          |
| `linear`                                | ThemeToggle sun rotate, ThemeToggle moon tilt               |
| `transition-colors` default (Tailwind, 150ms ease) | Most hover-tone changes                            |
| `transition-all duration-200`           | Card hover lift + shadow                                      |

**Reduced-motion handling:**

The shared entrance animation has a `prefers-reduced-motion: reduce`
guard in `index.css`:

```css
.anim-fade-up {
  animation: gssg-fade-up var(--motion-entrance) var(--ease-out-expo) both;
}
```

The shared reduced-motion block includes `.anim-fade-up` and sets
`animation: none`.

`ServiceTile` suppresses its card lift and artwork/emoji translation with
`motion-reduce:!translate-none motion-reduce:transition-none`.
WidgetFrame has no hover lift.

**Entrance timing:** Hero uses `anim-fade-up` with
`style={{ background: 'var(--hero-grad)', animationDelay: '0ms' }}`.
The packed widget articles have no entrance class or stagger delay.

---

### 1.6 Focus & a11y

**Global focus ring** (set in `index.css`):

```css
:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
```

This applies to **everything** unless a component overrides it. The
override pattern uses Tailwind:

```
focus-visible:outline-none
focus-visible:ring-2
focus-visible:ring-ring          /* ring-ring → --primary */
focus-visible:ring-offset-2      /* offset bg = bg-background by default */
focus-visible:ring-offset-background
```

Variants per surface:

| Surface                          | Offset                                          |
| -------------------------------- | ----------------------------------------------- |
| Shared ServiceTile               | `ring-offset-2`                               |
| Widget list links                | `ring-inset` (inside clipped WidgetFrame content) |
| AaSlider buttons (inside tinted pill)   | `ring-offset-1 ring-offset-surface-tinted` |
| TopNav nav-links                 | `ring-offset-2` (offset = `bg-surface` chrome)  |

**ARIA patterns:**

- All decorative icons get `aria-hidden` (e.g. the WidgetFrame chevron).
- All icon-only buttons get `aria-label` (TopNav LanguageToggle, ThemeToggle,
  AaSlider buttons, NavBell, Edit pencils on Dashboard, attachment-paperclip)
- Status pills (delta tags) are plain text — no role, no aria
- `role="dialog"` + `aria-modal` on dropdown panels (AccountMenu, NavBellPopover)
  and the LockOverlay form
- `role="switch"` + `aria-checked` on the WidgetEditDialog visibility switches
- `aria-pressed` on the ledger Star button (not on the Dashboard — used on
  the Ledger row, mentioned for context)

**Keyboard:**

- All interactive surfaces are real `<button>` or `<a>`/`<NavLink>` elements —
  no `<div onClick>`. Tab order is DOM order.
- Dropdowns close on `Escape` and outside click (AccountMenu, NavBellPopover —
  both hand-roll this with `window.addEventListener('keydown'/'mousedown')`).
- WidgetEditDialog uses Radix `<Dialog>` which provides focus trapping,
  Escape-to-close, and overlay click-to-close by default.

---

### 1.7 RTL conventions

**Trigger:** `<LanguageToggle>` calls `i18n.changeLanguage('ar' | 'en')`;
the `applyDir()` listener in `lib/i18n.ts` writes `<html lang="ar" dir="rtl">`
or `<html lang="en" dir="ltr">`. From that point Tailwind's logical-property
utilities and the `rtl:` variant do the work.

**Logical-property utilities (always preferred over directional ones):**

| LTR-only utility | Logical replacement | Notes                                          |
| ---------------- | ------------------- | ---------------------------------------------- |
| `ml-*`           | `ms-*`              | margin-inline-start                            |
| `mr-*`           | `me-*`              | margin-inline-end                              |
| `pl-*`           | `ps-*`              | padding-inline-start                           |
| `pr-*`           | `pe-*`              | padding-inline-end                             |
| `left-*`         | `start-*`           | offset-inline-start                            |
| `right-*`        | `end-*`             | offset-inline-end                              |
| `text-left`      | `text-start`        | text-align: start                              |
| `text-right`     | `text-end`          | text-align: end                                |

**Leave submission metadata:** In the phone detail sheet
(`pages/leaves/TabRecords.tsx`) and desktop register expansion
(`pages/leaves/report/RecordExpansion.tsx`), the filed date and optional
submitter attribution stack with `flex-col items-start gap-2`. Both share the
label's locale-start edge (right in Arabic, left in English); the attribution
keeps its `inline-flex gap-1` label/G-number grouping and `<bdi dir="ltr">`
identifier isolation. An unknown submitter renders no attribution row.

**`rtl:` variant** is used **only** when a *physical* transform needs to
mirror — the cases on the Dashboard are:

| Element                                         | LTR                              | RTL override                          |
| ----------------------------------------------- | -------------------------------- | ------------------------------------- |
| WidgetEditDialog visibility-switch thumb        | `translate-x-4` when checked     | `rtl:-translate-x-4`                  |
| WidgetFrame View all chevron                     | `<ChevronRight>` glyph           | `rtl:rotate-180`                      |
| NavBellPopover footer "View all" arrow          | `<ArrowRight>` glyph             | `rtl:rotate-180`                      |

**No mirror needed:**

- The GSSG wordmark keeps its artwork orientation in RTL (§1.8).
- Card hover lift (`-translate-y-1`) — vertical, direction-agnostic.
- Widget list links do not use a card-corner chevron or action-arrow nudge.

**Arabic numerals:** All numbers (G-IDs, leave-day counts, dates, big
numbers, badge counts) render as Western Arabic numerals (0-9) regardless
of `lang="ar"`. This is enforced by `font-variant-numeric: tabular-nums`
and the lack of any `lang="ar-u-nu-arab"` override.

**Date formatting:** DashboardHero uses `date-fns` with
`format(new Date(), 'EEE, dd MMM', { locale: isAr ? arLocale : undefined })`
for its Gregorian label.

---

### 1.8 GSSG wordmark

The GSSG wordmark (red swoosh over grey GSSG letters) is the brand mark.
Size it by width; the files are `1440 × 229` (~6.3:1) and height follows
the aspect ratio. Never mirror it in RTL, set it in a circle, rotate
or animate the artwork, or crop or ellipsise it.

**Source:** `frontend/src/components/shell/BrandWordmark.tsx`.

| Prop | Contract |
| ---- | -------- |
| `tone="surface"` (default) | Both images are in the DOM. `.brand-wordmark` rules in `index.css` show `/brand/gssg-wordmark.png` by default and `/brand/gssg-wordmark-on-dark.png` under `[data-theme="dark"]`. Tailwind `dark:` is not wired to the app theme. |
| `tone="on-dark"` | Always `/brand/gssg-wordmark-on-dark.png` for a surface that stays dark in both themes. |
| `alt` | Defaults to `GSSG`; use `alt=""` when the company name is already written beside the mark. The `surface` wrapper carries the accessible name, not the two images. |

**On screen:**

- **TopNav:** `surface`, `126px` wide (~20px high). Tagline beside the
  mark in the widest tier; see §3.1.
- **Phone bar (`MobileTopBar`):** `on-dark`, `138px` wide (~22px high).
  Scales down whole and hides below a `72px` brand container. The bar is
  navy `#0d2845` in both themes (`bg-primary`, pinned under
  `[data-theme="dark"] [data-mobile-topbar]` in `index.css`) with white
  controls, so the red swoosh never sits on the dark theme's mid-blue.
- **Nav drawer (`NavDrawer`):** `surface`, `138px` wide. Header `ps-6`
  aligns the mark with the nav icon column. At narrow widths the header
  uses `@max-[200px]:px-2` and the mark can shrink whole.
- **Login:** desktop top chrome uses `surface`, `138px` wide, `alt=""`
  next to the tagline (`11.5px`; Arabic `12.5px`, no letter-spacing).
  The eyebrow follows with `16px` of space on either side of its
  divider. On mobile, `.hero-band::before` shows the on-dark file at
  `138px`, on the same centre line as the language pill.
- **Dashboard Hero:** no brand mark; the top bar carries it directly
  above.
- **Employee badge (`EmployeeBadgeCard`):** the `88px` reel is plain
  hardware with a centre hub, not a logo plate. The navy band prints
  the `on-dark` wordmark `150px` wide. In Arabic the company name is
  printed underneath and the image has `alt=""`.

**Paper and Word:** print letterheads and paper previews use
`/brand/gssg-wordmark.png` regardless of the app theme.

| Surface | Image size |
| ------- | ---------- |
| `AttendancePrintSheet`, `ReportPaper`, `PermitsPage`, `RegisterDocument` | `9mm` high, width auto |
| Vehicle `PaperSheet` | `57mm` wide, height auto (~9.1mm) |
| `StatementLetterhead` | `60mm` wide, height auto (~9.5mm) |

In `backend/templates/*.docx`, the wordmark is the only brand mark; the
UAE nation-brand logo is not used. The Material Request Form and
Violation Form centre a `4.4cm` wordmark vertically in the page-1 logo
block. The Security Permit and Warning Form continuation headers place
the wordmark and company name (`14/10pt`) in one vertically centred row,
with the name column taking the rest of the width. The continuation
footers of those two forms, Report and Inmate Conduct Violations use a
`4.4cm` wordmark without changing the footer row height.

**App icons:** favicon, Apple touch and PWA icons use the wordmark's
red swoosh over a light `G` on a navy tile. `frontend/public/icons/`
contains the PWA icons (including inset maskable variants) and the
monochrome push badge (`badge-96.png`).
