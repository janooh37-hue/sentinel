## 5. Animation appendix

> Part of [DESIGN.md](../../DESIGN.md); its conventions apply here. Source paths are
> relative to `frontend/src/` unless noted.

Representative motion on the Dashboard and chrome; [index.css](../../frontend/src/index.css) defines shared timings and reduced-motion rules.

| Keyframe                  | Where (selector)                                                  | Property animated            | Duration | Easing                   | Iterations | Reduced-motion handling                                          |
| ------------------------- | ----------------------------------------------------------------- | ---------------------------- | -------- | ------------------------ | ---------- | ---------------------------------------------------------------- |
| `gssg-fade-up`           | `.anim-fade-up` (app main and Dashboard Hero)                     | opacity 0→1 + translateY 8px→0 | `220ms` | `cubic-bezier(0.16, 1, 0.3, 1)` | once (`both`) | `animation: none` under `prefers-reduced-motion` |
| `theme-switch-sun-rotate` | `.theme-switch-sun svg`                                           | rotate 0→360deg              | `15s`    | `linear`                 | infinite   | `animation: none !important` under reduced-motion                |
| `theme-switch-moon-tilt`  | `.theme-switch-moon svg`                                          | rotate 0→-10°→+10°→0          | `5s`    | `linear`                 | infinite   | as above                                                         |
| (thumb slide)             | `.theme-switch .theme-switch-slider::before`                      | transform translateX 0↔26px  | `0.4s`   | default (ease)           | once per toggle | `transition: none !important` under reduced-motion              |
| (sun↔moon track bg)       | `.theme-switch .theme-switch-slider`                              | background-color             | `0.3s`   | default                  | once per toggle | not overridden (color change is harmless under reduced-motion)  |
| (slider thumb hover)      | `.aa-slider::-webkit-slider-thumb`                                | transform scale 1→1.2        | `0.15s`  | default                  | once per hover  | not overridden                                                  |
| Card hover lift | Services gallery button | translate and shadow | `200ms` | out-expo | hover or focus | No translation or transition |
| Artwork lift | Services gallery artwork wrapper | translate up 0.375rem | `300ms` | out-expo | hover or focus | No translation or transition |
| TopNav link micro-lift    | `.hover:-translate-y-0.5` on inactive NavLinks                    | translateY 0→-2px             | `200ms`  | default                  | once per hover  | `motion-reduce:!transform-none` applied                          |
| Brand-link hover scale    | `.hover:scale-[1.02]` on the TopNav brand link                    | scale 1→1.02                  | `200ms`  | default                  | once per hover  | not overridden                                                   |
| Loading skeleton | `.skeleton-shimmer` | background shimmer | see stylesheet | CSS | while loading | Shimmer disabled; the Skeleton supplies a tinted reduced-motion treatment |
| Smart-link chip hover     | `[data-smart-link='*']:hover` background-color shift              | background-color              | `120ms`  | default                  | once per hover  | not overridden (subtle color shift)                              |

**Dashboard entrance timing:** Hero sets `animationDelay: '0ms'`.
The My Widgets heading, packed widget articles and quick-action links have
no per-element entrance delays. There is no dashboard card-stagger schedule.

a navigation drawer enters from inline start; a bottom sheet enters from below. A translated panel must still place keyboard focus inside and return it on dismissal.
