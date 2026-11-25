## 2. Button system

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

This is the section to read when you need to know what a button looks like,
what it does on hover, what it does on focus, and how it differs in dark
mode. Every clickable surface on the Dashboard falls into one of the
eight patterns below.

### 2.1 Shadcn `<Button>` matrix

The base `<Button>` component lives at `components/ui/button.tsx`; variants
in `components/ui/button-variants.ts`. **On the Dashboard, only `EmptyState`
uses the shadcn `<Button>` directly** (as `variant="secondary" size="sm"`
for its action). Every other button-shaped thing on the Dashboard is a raw
`<button>` styled inline. The matrix is documented anyway because the rest
of the site uses it heavily.

**Base classes (every variant gets these):**

```
inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md
text-sm font-medium leading-none transition-colors
disabled:pointer-events-none disabled:opacity-50
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
focus-visible:ring-offset-1 focus-visible:ring-offset-background
```

#### Variants

| Variant       | Default                                                      | Hover                          | Active                          | Disabled              |
| ------------- | ------------------------------------------------------------ | ------------------------------ | ------------------------------- | --------------------- |
| `default`     | `bg-primary text-primary-foreground`                         | `bg-primary-hover`             | `bg-primary-hover`              | `pointer-events-none opacity-50` |
| `secondary`   | `border border-border bg-surface text-foreground`            | `bg-surface-tinted`            | (no specific active)            | same                  |
| `outline`     | `border border-border bg-transparent text-foreground`        | `bg-surface-tinted`            | (no specific active)            | same                  |
| `ghost`       | `text-muted-foreground`                                      | `bg-surface-tinted hover:text-foreground` | (no specific active) | same                  |
| `destructive` | `bg-destructive text-destructive-foreground`                 | solid `bg-destructive`, underline | (no specific active)         | same                  |
| `link`        | `text-primary underline-offset-4`                            | `underline`                    | (no underline change)           | same                  |

> Neutral variants (`secondary`, `outline`, `ghost`) hover to
> `bg-surface-tinted`. They hovered to GSSG red (`bg-accent`) until the Books
> workspace pass fixed it.
>
> **`destructive` variant** uses the theme-aware `--destructive` /
> `--destructive-foreground` pair: light `#dc2626` / `#ffffff`, dark
> `#f87171` / `#1c1f24`. Both tokens are defined in `@theme inline`.
> Hover keeps the solid fill and underlines the label; opacity hovers are not
> used for primary or destructive buttons because they can reduce contrast.

#### Sizes

| Size      | Height | Padding         | Text size  | Use                              |
| --------- | ------ | --------------- | ---------- | -------------------------------- |
| `default` | `h-9`  | `px-3.5`        | `text-sm`  | Standard buttons                 |
| `sm`      | `h-8`  | `px-3`          | `text-xs`  | EmptyState action, secondary CTAs |
| `xs`      | `h-7`  | `px-2.5`        | `text-xs`  | Toolbar buttons                  |
| `lg`      | `h-10` | `px-5`          | `text-sm`  | Hero CTAs                        |
| `icon`    | `h-9 w-9` | `p-0`        | inherited  | Single-icon buttons              |
| `icon-sm` | `h-8 w-8` | `p-0`        | inherited  | Smaller single-icon buttons      |

#### Focus state (all variants)

`ring-2` × `ring-primary` × `ring-offset-1` × offset bg = `--bg`. Light:
crisp navy ring on cream; Dark: light-blue ring on near-black.

#### ConfirmDialog and dialog dismissal

`components/ui/confirm-dialog.tsx` uses the same solid destructive background /
foreground pair, never literal white. Destructive confirmations initially focus
Cancel; ordinary confirmations retain first-action autofocus. Confirm and Cancel
have `pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]`.

The built-in `DialogContent` Close button (`data-dialog-close`) is centered in a
minimum 44 × 44 CSS px target on coarse pointers. Fine pointers keep the compact
padding. Close, Escape and controlled dismissal share focus-return behavior.

`DialogContent` and `SheetContent` capture the active element before open
autofocus. On close they restore a connected `returnFocusRef.current`, or the
captured opener when no explicit target is supplied. They honor a consumer's
`onCloseAutoFocus` handler if it prevents default. This fixes trigger-less
controlled dialogs: Radix's default modal close handler prevents browser focus
restoration and only focuses its registered `Dialog.Trigger`.

`DialogShell` forwards `returnFocusRef` and `onOpenAutoFocus`. Ordinary
keyboard-opened dialogs need no consumer change. Tap-opened dialogs (where the
browser may not focus the opener), menu-launched dialogs, and dialogs whose opener
is removed/replaced must pass a stable, connected return target. Missing or
disconnected targets are not focused; Radix retains its normal trigger fallback.

`FormAlert` and Store query errors use `text-destructive-text` on tinted error
backgrounds. Store loading frames expose `role="status"` with localized sr-only
loading text instead of an inaccessible label on a generic container.

---

### 2.2 Card-as-button

The shared `ServiceTile` is a `<button type="button">` whose whole surface
is the click target. Dashboard widgets instead use structural `WidgetFrame`
sections containing explicit links and buttons (§4.5).

**Surfaces using this pattern:** `ServiceTile` (shared component; the packed
dashboard's `QuickActionsWidget` instead renders artwork-and-label link tiles
inside `WidgetFrame`, without the shared button's primary cap or hover lift).

**Look (baseline):**

```
service-tile cursor-pointer group relative flex h-full min-h-[190px] w-full flex-col overflow-hidden rounded-2xl bg-surface p-5 text-start
border-t-[4px] border-t-primary
```

- `group` enables artwork/emoji hover and focus translation.
- `text-start` aligns content to the reading-start edge in LTR and RTL.
- `bg-surface` plus a primary top border defines the shared tile surface.

**Hover (baseline):**

```
transition-all duration-200
hover:-translate-y-1
hover:shadow-lg
```

- Lifts 4px (`-translate-y-1` = `-0.25rem`).
- Adds Tailwind's `shadow-lg` shadow (a soft mid-strength box-shadow).
- Group-hover side effects defined per card — see §4 entries.

**Focus:**

```
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
focus-visible:ring-offset-2
```

Ring offset is 2px because the card sits on `bg-background` (cream / near-
black). Visible navy/light-blue ring with a clear gap from the card edge.

**Active:** no explicit treatment — the card sits at its hovered position
during the click. The whole interaction relies on the touch/click landing
on the visible target.

**Disabled:** ServiceTile has no disabled prop.

**Reduced motion:** `motion-reduce:!translate-none
motion-reduce:transition-none` suppresses the tile translation and transition.

---

### 2.3 Row-as-button

NavBellPopover entries use real buttons, while dashboard widget lists use
semantic links to their destinations (§4.8).

**NavBellPopover mail-entry look:**

```
flex w-full items-start gap-3 px-4 py-3 text-start
transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted
focus-visible:outline-none focus-visible:ring-2
focus-visible:ring-inset focus-visible:ring-ring
```

The inset focus ring stays inside the dropdown edge. Widget row links also
use inset rings so the clipped frame cannot hide their focus indication.
Record links use `rounded-md py-1` plus `WIDGET_SUPPORT`
(`text-[0.75em] leading-tight`); people links use `rounded-lg py-2 text-start`.
Both use `gap-2` and `hover:bg-surface-tinted`, without a hover lift or shadow.

---

### 2.4 Inline button-link

Small text-only buttons that look like a link (text + optional icon, no
background, primary color).

**Surfaces using this pattern:**

- “Customize” on the Dashboard (with `Pencil` icon).
- "Mark all read" inside NavBellPopover.
- "Reset to defaults" inside WidgetEditDialog.
- AccountMenu "View all in inbox" (with `ArrowRight`).
- LockOverlay nothing (uses the Unlock pill — see §2.5).

**Look:**

```
inline-flex items-center gap-1.5
text-[0.85em] font-medium text-primary
transition-colors
```

- Always primary-colored text (`text-primary`).
- Icon stroked 1.8 (consistent with other Lucide icons).
- Icon size `h-3.5 w-3.5` (matches the surrounding small text).

**Hover:**

```
hover:underline
```

- Underline appears. **No color change** — primary color is already
  conspicuous.

**Focus:**

```
focus-visible:outline-none
focus-visible:rounded-sm
focus-visible:ring-2 focus-visible:ring-ring
focus-visible:ring-offset-2
```

- Adds an 8px-radius focus ring around the text. Because the button has no
  background, the offset is 2px from the *text bounding box*, not from a
  card edge.

**Active / Disabled:** no special treatment; relies on Tailwind defaults.
`disabled:opacity-60` appears on the "Mark all read" mutation button to
indicate the network call is in flight.

---

### 2.5 Pill button

Functional pills are used by LockOverlay Unlock and WidgetEditDialog
Save/Cancel.

#### Functional pill (LockOverlay Unlock, WidgetEditDialog Save/Cancel)

These are real `<button type="submit">` or `type="button"` elements.

**Primary pill (Save / Unlock):**

```
inline-flex items-center justify-center gap-2 rounded-full
bg-primary px-5 py-2 text-[0.85em] font-semibold text-primary-foreground
transition-colors
hover:bg-primary-hover
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
focus-visible:ring-offset-2
disabled:cursor-not-allowed disabled:opacity-50
```

- LockOverlay uses `px-5 py-2.5 text-[0.92em] font-semibold` and a full-
  width pill (extra emphasis on the lock screen). Otherwise identical.

**Outline pill (Cancel):**

```
inline-flex items-center gap-1.5 rounded-full
border border-hairline bg-surface px-4 py-2
text-[0.82em] font-medium text-muted-foreground
transition-colors
hover:bg-surface-tinted hover:text-foreground
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
focus-visible:ring-offset-2
disabled:cursor-not-allowed disabled:opacity-50
```

- Hover *darkens* the text from muted to foreground, *and* tints the
  background. Both at once is intentional — Cancel needs to feel like it
  "wakes up" on hover so users can distinguish it from passive surface text.

---

### 2.6 Nav-link (TopNav)

The five primary nav items in the TopNav use `<NavLink>` from react-router.

**Look (inactive):**

```
relative rounded-lg px-3.5 py-2 font-medium text-foreground
transition-all duration-200
```

**Hover (inactive):**

```
hover:-translate-y-0.5
hover:bg-surface-tinted
hover:text-primary
motion-reduce:!transform-none
```

- 2px upward micro-lift (`-translate-y-0.5` = `-0.125rem`).
- Background tints.
- Text recolors to primary.

**Active:**

```
font-semibold text-primary
after:absolute after:-bottom-[14px] after:left-0 after:right-0
after:h-[3px] after:rounded after:bg-primary
```

- Bold weight + primary color.
- 3px underline pseudo-bar **14px below** the link's baseline (sits inside
  the TopNav border-bottom gap, aligning with the chrome's bottom edge).
- No lift, no background tint — active is its own visual story.

**Focus:**

```
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring
focus-visible:ring-offset-2
```

- Offset 2px against `bg-surface` (TopNav's own background).

**Brand link:**

```
flex shrink-0 items-center gap-4 rounded-md
transition-transform duration-200
hover:scale-[1.02]
focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2
```

- The link as a whole scales to 1.02× on hover; the wordmark has no
  animation of its own.

---

### 2.7 Icon-button

Small square buttons with one icon and no text. Three sub-patterns:

#### 2.7a NavBell glyph-button

```
relative rounded-lg p-2
transition-colors
hover:bg-surface-tinted
```

- 8px padding around the bell emoji (`text-[1.05em]` aria-hidden).
- Badge (accent pill) overlays at `-end-0.5 -top-0.5` when count > 0.
- See §3.5 for badge details.

#### 2.7b AaSlider A / a buttons

```
rounded-md px-1 py-0.5
text-[0.78em] font-semibold leading-none text-muted-foreground (small "A")
text-[1.15em] font-bold leading-none text-foreground (big "A")
transition-colors
hover:bg-surface hover:text-foreground (when not at limit)
focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1
focus-visible:ring-offset-surface-tinted
```

- The small "A" sits on `--surface-tinted` (the slider pill), and its hover
  brightens to `--surface`.
- The big "A" already uses `--foreground`, so hover only adds the surface
  tint behind it.
- At-limit state (atMin / atMax): `cursor-not-allowed opacity-40`.

#### 2.7c Edit-dialog reorder arrows

```
rounded-md p-1.5
text-muted-foreground transition-colors
hover:bg-surface-tinted hover:text-foreground
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
disabled:cursor-not-allowed disabled:opacity-40
```

- Lucide `ChevronUp` / `ChevronDown` at `h-4 w-4`, stroke 1.8.

#### 2.7d AccountMenu avatar-trigger

```
flex items-center gap-2 rounded-full p-0.5
transition-colors
hover:bg-surface-tinted
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
```

- The whole avatar is the trigger (no chevron). `aria-haspopup="dialog"`
  + `aria-expanded` toggles per state.

---

### 2.8 Disabled state convention

Three idioms in use:

| Idiom                                              | Where                                    |
| -------------------------------------------------- | ---------------------------------------- |
| `disabled:pointer-events-none disabled:opacity-50` | shadcn `<Button>` base, LockOverlay Unlock pill, WidgetEditDialog pills |
| `disabled:cursor-not-allowed disabled:opacity-40`  | AaSlider A buttons (at limit), WidgetEditDialog reorder arrows |
| `disabled:cursor-not-allowed disabled:opacity-50`  | LockOverlay password input + Unlock when no account configured |
| `disabled:opacity-60`                              | NavBellPopover "Mark all read" mid-mutation |

**Pattern guidance:**

- Use `opacity-50` for definitively-not-usable.
- Use `opacity-40` for "soft" disabled where the button is technically
  clickable in some configurations.
- Use `opacity-60` for "loading — be back in a sec".
- Always pair with `cursor-not-allowed` (or `pointer-events-none` when no
  cursor change is needed).
