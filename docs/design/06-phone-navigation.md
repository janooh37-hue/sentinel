## 6. Phone navigation

[Design guide](../../DESIGN.md) · [Shell](../../frontend/src/App.tsx) · [Viewport query](../../frontend/src/lib/useIsMobile.ts)

At widths up to 767 CSS px the shell uses [MobileTopBar](../../frontend/src/components/shell/MobileTopBar.tsx), the [navigation drawer](../../frontend/src/components/shell/NavDrawer.tsx) and the bottom tab bar. A landscape phone wide enough for TopNav still needs touch targets. Do not infer the input method from width.

- Keep the header above the page scroller. The shell uses the dynamic viewport height and reserves bottom-dock clearance. Respect the physical safe-area insets in either reading direction; do not disable pinch zoom.
- Keep menu, bell and avatar targets at least 44 CSS px on touch. Scale the wordmark as one image; sacrifice its width before shrinking the controls.
- The header anchors its own popovers. Cap their height to the available viewport and let their contents scroll. At large text sizes, stack controls and wrap labels instead of clipping the focused item or widening the page.
- The drawer opens at inline start and returns focus to the menu button by reference. Preserve equivalent permitted destinations and account actions on desktop and phone.

[Mobile header browser tests](../../frontend/e2e/mobile-header.spec.ts) cover reflow and simulated insets. They do not establish how Safari's real toolbars, keyboard or notch behave.
