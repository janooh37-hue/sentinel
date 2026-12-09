## 1. Foundations

[Design guide](../../DESIGN.md) · [Token definitions and theme mappings](../../frontend/src/index.css)

### 1.1 Color tokens

Use `background` for the page, `surface` for work areas and `surface-tinted` for a quiet hover or inset. `border` separates regions; `hairline` separates content within them. Use `primary-foreground` on primary fills and `primary-text` for text on light or soft surfaces. The dark theme changes the values, not the meaning.

Use the [badge tones](../../frontend/src/components/ui/badge-variants.ts) for status. A destructive button uses `destructive` with `destructive-foreground`; an inline error on a tint uses `destructive-text`. Neither is a generic brand accent.

### 1.2 Typography

The UI bundles Inter Variable, Lenos, Noto Sans Arabic and IBM Plex Mono. The Arabic UI stack starts with Lenos. The mono stack puts Noto Sans Arabic immediately after Plex so Arabic beside a figure does not fall through to a system monospace font. Mail bodies preserve the sender's typography; masked password fields use a system face.

Use tabular numbers for comparable counts, dates and references, not for ordinary prose. The [font scale](../../frontend/src/lib/theme.ts) offers 16, 19, 22 and 24 px stops. Allow labels, actions and names to wrap at the largest stop; fixed paper measurements are not UI text settings.

### 1.3 Spacing and layout

Use logical padding and alignment. Keep controls outside clipped or scrollable previews. A dashboard widget's final footprint determines how much content fits; a narrow card is not a desktop card with its actions cut off (see [§4](04-dashboard.md)).

### 1.4 Radius

The theme defines small, medium and large radii at 8, 12 and 16 px. Use pills for compact marks and switches, not as a replacement for every action or field.

### 1.5 Motion

Use shared motion tokens for feedback. Preserve the final state without movement when reduced motion is requested ([§5](05-animation.md)).

### 1.6 Focus and accessibility

The global `:focus-visible` outline is 2 px of `--primary`, offset by 2 px. In a composite field, draw one visible ring around the whole field, not a competing ring around its input. The global rule is unlayered: a Tailwind outline utility alone does not override it. Keep the keyboard target and its label intact.

### 1.7 RTL conventions

Use inline start/end for placement; mirror directional navigation glyphs, not the brand or document artwork. Isolate employee numbers, book references, dates and clock ranges with `bdi` or an explicit LTR span. Keep Western digits in both locales; a range must not swap its start and end in Arabic. Test with an Arabic name beside the range, not just two isolated numbers.

### 1.8 GSSG wordmark

Use [BrandWordmark](../../frontend/src/components/shell/BrandWordmark.tsx). Its default `surface` tone follows the theme; `on-dark` is for a band that stays dark. Set width and preserve aspect ratio. Never mirror, crop or stretch the artwork. Give it one accessible name, or an empty alternative beside the same written name. Use the light-surface asset on white paper regardless of the operator's theme.
