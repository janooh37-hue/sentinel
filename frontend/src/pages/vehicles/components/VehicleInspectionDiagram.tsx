/**
 * Top-view unfolded sedan inspection diagram + accessible textual zone picker.
 *
 * Anatomy matches the standard fleet inspection sheet:
 * - Top: front bumper with front tire caps
 * - Centre (top to bottom): hood, windshield, roof, rear window, trunk
 * - Bottom: rear bumper with rear tire caps
 * - Left & right: unfolded side profiles with wheels facing outward
 *
 * Physical orientation invariant: the diagram container pins `dir="ltr"` so
 * the vehicle's physical left side always stays on the left and physical right
 * stays on the right, even when the surrounding workspace is RTL Arabic.
 *
 * Uses theme tokens only (`--surface`, `--surface-raised`, `--foreground`,
 * `--primary`, `--primary-soft`, `--accent-soft`, `--destructive`) and pairs
 * highlight fills with an explicit damage marker glyph so condition never
 * relies on colour alone.
 */

import { useState } from 'react'
import { AlertCircle, CheckCircle2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import type { VehicleDamageZone } from '@/lib/api'
import { cn } from '@/lib/utils'

interface ZoneGroup {
  readonly id: 'center' | 'left' | 'right'
  readonly labelKey: string
  readonly zones: readonly VehicleDamageZone[]
}

const INSPECTION_ZONE_GROUPS: readonly ZoneGroup[] = [
  {
    id: 'center',
    labelKey: 'vehicles.movements.diagram.groups.center',
    zones: [
      'front_bumper',
      'hood',
      'windshield',
      'roof',
      'rear_window',
      'trunk',
      'rear_bumper',
    ],
  },
  {
    id: 'left',
    labelKey: 'vehicles.movements.diagram.groups.left',
    zones: [
      'left_front_fender',
      'left_front_door',
      'left_rear_door',
      'left_rear_quarter',
    ],
  },
  {
    id: 'right',
    labelKey: 'vehicles.movements.diagram.groups.right',
    zones: [
      'right_front_fender',
      'right_front_door',
      'right_rear_door',
      'right_rear_quarter',
    ],
  },
] as const

interface ZoneGeometry {
  readonly zone: VehicleDamageZone
  readonly isGlass?: boolean
  /** Primary hit/fill path(s). */
  readonly primaryPath: string
  /** Optional secondary accent linework rendered non-interactively over the fill. */
  readonly detailPaths?: readonly string[]
  /** Optional wheel circle rendered inside fender/quarter zones. */
  readonly wheel?: { cx: number; cy: number }
  /** Coordinates for the non-colour damage marker badge. */
  readonly marker: { x: number; y: number }
}

const ZONE_GEOMETRIES: readonly ZoneGeometry[] = [
  // ── Front Bumper (top) ────────────────────────────────────────────────────
  {
    zone: 'front_bumper',
    primaryPath:
      'M 134 50 L 286 50 L 292 78 L 280 86 L 140 86 L 128 78 Z',
    detailPaths: [
      // Left & right front tire caps peeking out above the front bumper
      'M 136 50 L 136 30 Q 136 22 146 22 Q 156 22 156 30 L 156 50',
      'M 264 50 L 264 30 Q 264 22 274 22 Q 284 22 284 30 L 284 50',
      // Grille / bumper recess & valance contour
      'M 152 60 L 268 60 L 266 71 L 154 71 Z',
      'M 164 86 L 174 75 L 246 75 L 256 86',
    ],
    marker: { x: 210, y: 66 },
  },
  // ── Hood (center front) ───────────────────────────────────────────────────
  {
    zone: 'hood',
    primaryPath:
      'M 148 98 Q 210 90 272 98 C 280 102 283 116 283 142 L 281 186 Q 210 173 139 186 L 137 142 C 137 116 140 102 148 98 Z',
    detailPaths: [
      'M 166 102 L 160 178',
      'M 254 102 L 260 178',
    ],
    marker: { x: 210, y: 138 },
  },
  // ── Windshield ────────────────────────────────────────────────────────────
  {
    zone: 'windshield',
    isGlass: true,
    primaryPath:
      'M 139 186 Q 210 173 281 186 L 268 242 Q 210 235 152 242 Z',
    detailPaths: [
      'M 157 194 L 166 232',
      'M 263 194 L 254 232',
    ],
    marker: { x: 210, y: 211 },
  },
  // ── Roof (center cabin) ───────────────────────────────────────────────────
  {
    zone: 'roof',
    primaryPath:
      'M 152 242 Q 210 235 268 242 C 272 282 271 322 266 360 Q 210 365 154 360 C 149 322 148 282 152 242 Z',
    detailPaths: [
      'M 162 248 C 159 284 159 320 163 354',
      'M 258 248 C 261 284 261 320 257 354',
    ],
    marker: { x: 210, y: 301 },
  },
  // ── Rear Window ───────────────────────────────────────────────────────────
  {
    zone: 'rear_window',
    isGlass: true,
    primaryPath:
      'M 154 360 Q 210 365 266 360 L 274 408 Q 210 416 146 408 Z',
    detailPaths: [
      'M 164 368 L 158 400',
      'M 256 368 L 262 400',
    ],
    marker: { x: 210, y: 386 },
  },
  // ── Trunk (center rear) ───────────────────────────────────────────────────
  {
    zone: 'trunk',
    primaryPath:
      'M 146 408 Q 210 416 274 408 L 273 454 C 273 460 268 464 260 465 Q 210 471 160 465 C 152 464 147 460 147 454 Z',
    detailPaths: [
      'M 155 456 Q 210 462 265 456',
    ],
    marker: { x: 210, y: 438 },
  },
  // ── Rear Bumper (bottom) ──────────────────────────────────────────────────
  {
    zone: 'rear_bumper',
    primaryPath:
      'M 136 476 L 284 476 L 288 504 L 280 514 L 140 514 L 132 504 Z',
    detailPaths: [
      // Left & right rear tire caps peeking below rear bumper
      'M 138 514 L 138 530 Q 138 538 148 538 Q 158 538 158 530 L 158 514',
      'M 262 514 L 262 530 Q 262 538 272 538 Q 282 538 282 530 L 282 514',
      // License plate recess & taillight notches
      'M 186 485 L 234 485 L 234 497 L 186 497 Z',
      'M 136 482 L 156 482 L 152 496 L 134 496',
      'M 284 482 L 264 482 L 268 496 L 286 496',
    ],
    marker: { x: 210, y: 495 },
  },
  // ── Left Unfolded Profile (physical LEFT, wheels outward left) ────────────
  {
    zone: 'left_front_fender',
    primaryPath:
      'M 46 106 Q 48 96 64 96 L 78 96 C 92 98 101 112 106 144 L 116 202 L 106 218 L 46 218 L 46 196 A 32 32 0 0 0 46 124 Z',
    detailPaths: [
      'M 52 104 L 66 104 L 66 112 L 52 112 Z',
      'M 88 112 L 104 206',
    ],
    wheel: { cx: 52, cy: 160 },
    marker: { x: 84, y: 158 },
  },
  {
    zone: 'left_front_door',
    primaryPath:
      'M 46 218 L 106 218 L 116 202 C 127 224 134 252 135 304 L 46 304 Z',
    detailPaths: [
      // Front side window + mirror triangle
      'M 107 224 C 120 242 126 268 127 298 L 106 298 L 106 224 Z',
      'M 106 218 L 122 224 L 116 238 L 106 238',
      // Door crease & handle
      'M 54 294 L 102 294',
      'M 94 274 L 94 288',
    ],
    marker: { x: 76, y: 262 },
  },
  {
    zone: 'left_rear_door',
    primaryPath:
      'M 46 304 L 135 304 C 134 344 128 368 116 386 L 46 386 Z',
    detailPaths: [
      // Rear side window
      'M 106 310 L 127 310 C 126 340 120 362 106 378 Z',
      // Door crease & handle
      'M 94 354 L 94 368',
    ],
    marker: { x: 76, y: 346 },
  },
  {
    zone: 'left_rear_quarter',
    primaryPath:
      'M 46 386 L 116 386 L 102 436 C 95 456 84 466 64 466 L 52 466 Q 46 464 46 454 L 46 444 A 32 32 0 0 0 46 386 Z',
    detailPaths: [
      'M 106 392 L 116 392 L 106 420 Z',
      'M 54 452 L 70 452 L 70 461 L 54 461 Z',
    ],
    wheel: { cx: 52, cy: 408 },
    marker: { x: 84, y: 422 },
  },
  // ── Right Unfolded Profile (physical RIGHT, wheels outward right) ─────────
  {
    zone: 'right_front_fender',
    primaryPath:
      'M 374 106 Q 372 96 356 96 L 342 96 C 328 98 319 112 314 144 L 304 202 L 314 218 L 374 218 L 374 196 A 32 32 0 0 1 374 124 Z',
    detailPaths: [
      'M 368 104 L 354 104 L 354 112 L 368 112 Z',
      'M 332 112 L 316 206',
    ],
    wheel: { cx: 368, cy: 160 },
    marker: { x: 336, y: 158 },
  },
  {
    zone: 'right_front_door',
    primaryPath:
      'M 374 218 L 314 218 L 304 202 C 293 224 286 252 285 304 L 374 304 Z',
    detailPaths: [
      'M 313 224 C 300 242 294 268 293 298 L 314 298 L 314 224 Z',
      'M 314 218 L 298 224 L 304 238 L 314 238',
      'M 366 294 L 318 294',
      'M 326 274 L 326 288',
    ],
    marker: { x: 344, y: 262 },
  },
  {
    zone: 'right_rear_door',
    primaryPath:
      'M 374 304 L 285 304 C 286 344 292 368 304 386 L 374 386 Z',
    detailPaths: [
      'M 314 310 L 293 310 C 294 340 300 362 314 378 Z',
      'M 326 354 L 326 368',
    ],
    marker: { x: 344, y: 346 },
  },
  {
    zone: 'right_rear_quarter',
    primaryPath:
      'M 374 386 L 304 386 L 318 436 C 325 456 336 466 356 466 L 368 466 Q 374 464 374 454 L 374 444 A 32 32 0 0 1 374 386 Z',
    detailPaths: [
      'M 314 392 L 304 392 L 314 420 Z',
      'M 366 452 L 350 452 L 350 461 L 366 461 Z',
    ],
    wheel: { cx: 368, cy: 408 },
    marker: { x: 336, y: 422 },
  },
] as const

export interface VehicleInspectionDiagramProps {
  selectedZones: readonly VehicleDamageZone[]
  onToggleZone?: (zone: VehicleDamageZone) => void
  interactive?: boolean
  showTextualSelector?: boolean
  compact?: boolean
  className?: string
}

export function VehicleInspectionDiagram({
  selectedZones,
  onToggleZone,
  interactive = false,
  showTextualSelector = interactive,
  compact = false,
  className,
}: VehicleInspectionDiagramProps): React.JSX.Element {
  const { t } = useTranslation()
  const [hoveredZone, setHoveredZone] = useState<VehicleDamageZone | null>(null)
  const selectedSet = new Set(selectedZones)

  const handleZoneKeyDown = (
    event: React.KeyboardEvent<SVGGElement>,
    zone: VehicleDamageZone,
  ): void => {
    if (!interactive || !onToggleZone) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onToggleZone(zone)
    }
  }

  return (
    <div
      className={cn(
        'grid gap-4',
        showTextualSelector ? 'md:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] md:items-start' : 'grid-cols-1',
        className,
      )}
    >
      {/* Physical-orientation diagram frame: explicitly pinned LTR so left/right
          body panels never mirror in RTL Arabic layouts. */}
      <div
        dir="ltr"
        data-diagram-orientation="physical"
        className={cn(
          'flex flex-col items-center rounded-xl border border-border bg-surface-raised p-3',
          compact && 'p-2.5',
        )}
      >
        <span className="mb-1 text-[0.68rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          {t('vehicles.movements.diagram.front')}
        </span>

        <div className="relative flex w-full items-center justify-center gap-1">
          <span
            aria-hidden
            className="select-none text-[0.66rem] font-semibold text-muted-foreground [writing-mode:vertical-rl] rotate-180"
          >
            {t('vehicles.movements.diagram.leftSide')}
          </span>

          <svg
            viewBox="0 0 420 560"
            role="img"
            aria-label={t('vehicles.movements.diagram.ariaLabel')}
            className={cn(
              'h-auto w-full select-none',
              compact ? 'max-w-[200px]' : 'max-w-[248px]',
            )}
          >
            {/* Outer reference ground lines matching the reference sheet */}
            <line
              x1="18"
              y1="96"
              x2="18"
              y2="466"
              stroke="var(--border-strong)"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            <line
              x1="402"
              y1="96"
              x2="402"
              y2="466"
              stroke="var(--border-strong)"
              strokeWidth="1.25"
              strokeLinecap="round"
            />

            {ZONE_GEOMETRIES.map((item) => {
              const selected = selectedSet.has(item.zone)
              const hovered = hoveredZone === item.zone
              const label = t(`vehicles.movements.zones.${item.zone}`)
              const fillColor = selected
                ? 'var(--accent-soft)'
                : hovered && interactive
                  ? 'var(--primary-soft)'
                  : item.isGlass
                    ? 'var(--surface-tinted)'
                    : 'var(--surface)'
              const strokeColor = selected
                ? 'var(--destructive)'
                : hovered && interactive
                  ? 'var(--primary)'
                  : 'var(--foreground)'
              const strokeOpacity = selected || (hovered && interactive) ? 1 : 0.72

              return (
                <g
                  key={item.zone}
                  data-zone={item.zone}
                  data-selected={selected ? 'true' : 'false'}
                  role={interactive ? 'button' : undefined}
                  tabIndex={interactive ? 0 : undefined}
                  aria-pressed={interactive ? selected : undefined}
                  aria-label={interactive ? label : undefined}
                  onClick={interactive && onToggleZone ? () => onToggleZone(item.zone) : undefined}
                  onKeyDown={(event) => handleZoneKeyDown(event, item.zone)}
                  onMouseEnter={interactive ? () => setHoveredZone(item.zone) : undefined}
                  onMouseLeave={interactive ? () => setHoveredZone(null) : undefined}
                  className={cn(
                    interactive && 'cursor-pointer',
                  )}
                >
                  <title>{label}</title>
                  <path
                    d={item.primaryPath}
                    fill={fillColor}
                    stroke={strokeColor}
                    strokeOpacity={strokeOpacity}
                    strokeWidth={selected ? 2.4 : hovered && interactive ? 2 : 1.5}
                    strokeLinejoin="round"
                    className="transition-[fill,stroke] duration-150 motion-reduce:transition-none"
                  />
                  {item.detailPaths?.map((d, index) => (
                    <path
                      key={index}
                      d={d}
                      fill="none"
                      stroke={strokeColor}
                      strokeOpacity={selected ? 0.85 : 0.45}
                      strokeWidth="1.15"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      pointerEvents="none"
                    />
                  ))}
                  {item.wheel && (
                    <g pointerEvents="none">
                      <circle
                        cx={item.wheel.cx}
                        cy={item.wheel.cy}
                        r="26"
                        fill={selected ? 'var(--accent-soft)' : 'var(--surface)'}
                        stroke={strokeColor}
                        strokeOpacity={selected ? 1 : 0.85}
                        strokeWidth={selected ? 2.2 : 1.8}
                      />
                      <circle
                        cx={item.wheel.cx}
                        cy={item.wheel.cy}
                        r="15"
                        fill="none"
                        stroke={strokeColor}
                        strokeOpacity={selected ? 0.85 : 0.45}
                        strokeWidth="1.25"
                      />
                      <circle
                        cx={item.wheel.cx}
                        cy={item.wheel.cy}
                        r="4.5"
                        fill="none"
                        stroke={strokeColor}
                        strokeOpacity={selected ? 0.85 : 0.45}
                        strokeWidth="1.15"
                      />
                    </g>
                  )}
                  {selected && (
                    <g pointerEvents="none" aria-hidden="true">
                      <circle
                        cx={item.marker.x}
                        cy={item.marker.y}
                        r="9.5"
                        fill="var(--destructive)"
                        stroke="var(--surface)"
                        strokeWidth="1.8"
                      />
                      <path
                        d={`M ${item.marker.x - 3.5} ${item.marker.y - 3.5} L ${item.marker.x + 3.5} ${item.marker.y + 3.5} M ${item.marker.x + 3.5} ${item.marker.y - 3.5} L ${item.marker.x - 3.5} ${item.marker.y + 3.5}`}
                        stroke="var(--destructive-foreground)"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />
                    </g>
                  )}
                </g>
              )
            })}
          </svg>

          <span
            aria-hidden
            className="select-none text-[0.66rem] font-semibold text-muted-foreground [writing-mode:vertical-rl]"
          >
            {t('vehicles.movements.diagram.rightSide')}
          </span>
        </div>

        <span className="mt-1 text-[0.68rem] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
          {t('vehicles.movements.diagram.rear')}
        </span>

        {interactive && (
          <p dir="auto" className="mt-2 text-center text-[0.7rem] text-muted-foreground">
            {t('vehicles.movements.diagram.hint')}
          </p>
        )}
      </div>

      {/* Keyboard / screen-reader accessible textual zone selector */}
      {showTextualSelector ? (
        <div className="flex min-w-0 flex-col gap-3">
          {INSPECTION_ZONE_GROUPS.map((group) => (
            <fieldset key={group.id} className="min-w-0">
              <legend className="mb-1.5 text-[0.72rem] font-semibold text-muted-foreground">
                {t(group.labelKey)}
              </legend>
              <div className="flex flex-wrap gap-1.5">
                {group.zones.map((zone) => {
                  const selected = selectedSet.has(zone)
                  const label = t(`vehicles.movements.zones.${zone}`)
                  return (
                    <button
                      key={zone}
                      type="button"
                      disabled={!interactive}
                      aria-pressed={selected}
                      onClick={() => onToggleZone?.(zone)}
                      onMouseEnter={() => setHoveredZone(zone)}
                      onMouseLeave={() => setHoveredZone(null)}
                      onFocus={() => setHoveredZone(zone)}
                      onBlur={() => setHoveredZone(null)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-start text-xs font-medium transition-colors pointer-coarse:min-h-[40px]',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background motion-reduce:transition-none',
                        selected
                          ? 'border-destructive bg-accent-soft text-destructive-text'
                          : 'border-border bg-surface text-foreground hover:border-primary hover:bg-surface-tinted',
                      )}
                    >
                      {selected ? (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden />
                      ) : (
                        <span
                          aria-hidden
                          className="h-2 w-2 shrink-0 rounded-full border border-border-strong"
                        />
                      )}
                      <span>{label}</span>
                    </button>
                  )
                })}
              </div>
            </fieldset>
          ))}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          {selectedZones.length === 0 ? (
            <Badge tone="active" className="gap-1">
              <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden />
              {t('vehicles.movements.condition.no_damage')}
            </Badge>
          ) : (
            selectedZones.map((zone) => (
              <Badge key={zone} tone="danger" className="gap-1">
                <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
                {t(`vehicles.movements.zones.${zone}`)}
              </Badge>
            ))
          )}
        </div>
      )}
    </div>
  )
}
