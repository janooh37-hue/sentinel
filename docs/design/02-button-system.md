## 2. Buttons and actions

[Design guide](../../DESIGN.md) · [Button](../../frontend/src/components/ui/button.tsx) · [Variants and sizes](../../frontend/src/components/ui/button-variants.ts)

### 2.1 Shared button

Use `default` for a primary action; `secondary`, `outline` or `ghost` for alternatives. Neutral controls hover to a tinted surface, not brand red. `destructive` keeps a solid fill and underlines on hover. `commit` with `size="commit"` gives final actions such as generating a numbered document more weight; do not use it for navigation.

The shared base supplies press feedback, a focus ring and disabled styling. Default, small and standard icon sizes enlarge their targets on coarse pointers; do not assume every compact size does. [ConfirmDialog](../../frontend/src/components/ui/confirm-dialog.tsx) initially focuses Cancel for destructive operations. When a dialog's opener will disappear, provide a surviving return-focus target.

### 2.2 Card as button

The Services gallery uses a button for selecting a form: artwork or fallback glyph, then a visible title. The dashboard uses links for quick actions that navigate to a service. See [§4.6](04-dashboard.md#46-service-gallery-and-dashboard-quick-actions). Do not nest another interactive target inside either.

### 2.3 Row as button

A row that opens a record needs a keyboard target and visible focus as well as a hover treatment. Preserve a way back to the selected row; if it has left the queue, return focus to the scope selector.

### 2.4 Inline links

Use a link for a destination, a button for a mutation or dialog. Give repeated “View all” links an accessible name that identifies their widget.

### 2.5 Pills

Shape does not imply interactivity. A static count or duty badge is not a button. A pill that changes a setting must expose its name, focus and selected state.

### 2.6 Navigation links

Keep the accessible destination name when the desktop bar hides its text. Indicate the active destination independently of hover.

### 2.7 Icon buttons

Use a localized accessible name; hide the decorative SVG from assistive technology. Leave room for the touch target independently of glyph size (the notification bell is 20 px in a minimum 44 px coarse-pointer target).

### 2.8 Disabled actions

Lack of permission hides an action. A permitted action blocked by record state stays visible with a reason. Use the same rule in desktop and phone [record menus](07-ledger-books.md). Pending submissions must not allow a second submit.
