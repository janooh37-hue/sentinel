## 5. Motion

[Design guide](../../DESIGN.md) · [Motion tokens and reduced-motion rules](../../frontend/src/index.css)

Use movement to show what opened, moved or was pressed. Do not make staff wait for a sequence before acting.

- **Page entrance:** the shared fade-up uses `--motion-entrance` (220 ms) and `--ease-out-expo`. [The shell](../../frontend/src/App.tsx) keys it by pathname but keeps the Services catalog mounted while moving between its forms. Do not stagger the dashboard's widgets.
- **Drawers and sheets:** a navigation drawer enters from inline start; a bottom sheet enters from below. A translated panel must still place keyboard focus inside and return it on dismissal.
- **Buttons and gallery tiles:** press and hover feedback do not replace a visible focus state. Artwork may move on hover or keyboard focus. The label identifies the service without motion.
- **Reduced motion:** suppress entrances, panel travel and decorative transforms. Loading, selection and completion still need readable states; a spinning icon alone is not a status message.
