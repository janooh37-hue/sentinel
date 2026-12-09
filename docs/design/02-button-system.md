## 2. Button system

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

Use the shared [Button](../../frontend/src/components/ui/button.tsx) for actions and a link for navigation.

### 2.1 Shared button matrix

The [variant definitions](../../frontend/src/components/ui/button-variants.ts) own the following styles.

**Base classes (every variant gets these):**

```
inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md
text-sm font-medium leading-none transition-[color,background-color,border-color,transform]
active:scale-[0.98] motion-reduce:transition-none motion-reduce:active:scale-100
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
| `commit` | Primary fill, 13px radius, inset highlight | 1px lift, primary halo | inset press | same |

Pair `variant="commit"` and `size="commit"` for a final action that issues a reference. Neutral variants hover to `bg-surface-tinted`.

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
| `commit` | `h-[42px]` | `px-[18px]` | inherited | Final issue or generate action |

Default, small and standard icon sizes enforce 44px minimum height on coarse pointers; the standard icon also enforces that width.

#### Focus state (all variants)

`ring-2` × `ring-ring` (`--primary`) × `ring-offset-1` on the background surface. Light:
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

The Services gallery uses a button for selecting a form: artwork or fallback glyph, then a visible title. The dashboard uses links for quick actions that navigate to a service. See [§4.6](04-dashboard.md#46-service-gallery-and-dashboard-quick-actions). Do not nest another interactive target inside either.

Gallery cards use `min-h-[120px] rounded-2xl border-t-4 border-primary bg-surface p-4`. Hover and keyboard focus lift the card and apply `shadow-md`; reduced motion disables translation.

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
- NavBellPopover “View all in inbox” link.
- “Reset to defaults” inside WidgetEditDialog.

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

WidgetEditDialog uses functional pills for Save and Cancel. The privacy lock instead has a circular submit control.

#### Functional pill

These are real `<button type="submit">` or `type="button"` elements.

**Primary pill (Save):**

```
inline-flex items-center justify-center gap-2 rounded-full
bg-primary px-5 py-2 text-[0.85em] font-semibold text-primary-foreground
transition-colors
hover:bg-primary-hover
focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
focus-visible:ring-offset-2
disabled:cursor-not-allowed disabled:opacity-50
```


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

The permitted destinations use React Router `NavLink` controls.

**Look (inactive):**

```
relative rounded-lg px-3.5 py-2 font-medium text-foreground
transition-all duration-200
```

**Hover (inactive):**

```
hover:-translate-y-0.5
hover:bg-surface-tinted
hover:text-primary-text
motion-reduce:!transform-none
```

- 2px upward micro-lift (`-translate-y-0.5` = `-0.125rem`).
- Background tints.
- Text recolors to primary.

**Active:**

```
font-semibold text-primary-text
after:absolute after:-bottom-[14px] after:left-0 after:right-0
after:h-[3px] after:rounded after:bg-primary
```

- Bold weight + primary color.
- 3px underline pseudo-bar **14px below** the link's baseline (sits inside
  the TopNav border-bottom gap, aligning with the chrome's bottom edge).
- No lift, no background tint — active is its own visual story.

**Focus:** Destination links keep the global `:focus-visible` outline.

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

Small controls with one glyph and an accessible name.

#### 2.7a NavBell glyph-button

```
relative rounded-lg p-2
transition-colors
hover:bg-surface-tinted
```

- A 20px Lucide `Bell` is decorative; the translated button label announces the unread count.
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

Lack of permission hides an action. A permitted action blocked by record state stays visible with a reason. Use the same rule in desktop and phone [record menus](07-ledger-books.md). Pending submissions must not allow a second submit.

Examples:

| Idiom                                              | Where                                    |
| -------------------------------------------------- | ---------------------------------------- |
| `disabled:pointer-events-none disabled:opacity-50` | Shared Button |
| `disabled:cursor-not-allowed disabled:opacity-40`  | AaSlider A buttons (at limit), WidgetEditDialog reorder arrows |
| `disabled:opacity-60`                              | NavBellPopover "Mark all read" mid-mutation |

**Pattern guidance:**

- Use `opacity-50` for definitively-not-usable.
- Use `opacity-40` for "soft" disabled where the button is technically
  clickable in some configurations.
- Use `opacity-60` for "loading — be back in a sec".
- Always pair with `cursor-not-allowed` (or `pointer-events-none` when no
  cursor change is needed).
