/**
 * UnitRail — the left rail of unit buttons with headcounts.
 *
 * On wide screens it is a vertical list; on ≤720px the parent collapses it to a
 * horizontal scrolling chip-strip (see DutyLocationsPage responsive layout).
 * The Unassigned bucket renders after the units and is visually muted; the
 * departed groups (Ended service, Transferred) follow it, muted too and set
 * off by a rule on wide screens.
 */

import { Fragment, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import { UNASSIGNED, isDepartedKey } from '@/lib/dutyUnits'

export interface UnitRailItem {
  key: string
  /** Localized label (the unit's Arabic string, "Unassigned", or a departed group). */
  label: string
  count: number
}

export interface UnitRailProps {
  units: readonly UnitRailItem[]
  activeKey: string
  totalAssigned: number
  totalEmployees: number
  unassignedCount: number
  onSelect: (key: string) => void
}

export function UnitRail({
  units,
  activeKey,
  totalAssigned,
  totalEmployees,
  unassignedCount,
  onSelect,
}: UnitRailProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const activeChip = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    const chip = activeChip.current
    const rail = chip?.parentElement
    if (chip && rail && rail.scrollWidth > rail.clientWidth) {
      chip.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [activeKey, i18n.language])

  return (
    <nav aria-label={t('dutyLocations.rail.units')} className="min-w-0 border-b border-hairline bg-surface-raised p-2.5 md:border-b-0 md:border-e">
      <h2 className="mx-2 mb-2 mt-1 text-xs font-semibold text-muted-foreground">
        {t('dutyLocations.rail.units')}
      </h2>

      {/* Vertical list (wide) / horizontal chip-strip (≤720px via flex + scroll) */}
      <div className="flex max-w-full gap-2 overflow-x-auto pb-1 [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:flex-col md:gap-0.5 md:overflow-visible md:pb-0">
        {units.map((u, index) => {
          const active = u.key === activeKey
          const departed = isDepartedKey(u.key)
          const firstDeparted = departed && !isDepartedKey(units[index - 1]?.key)
          return (
            <Fragment key={u.key}>
              {firstDeparted && index > 0 && (
                <span
                  aria-hidden
                  className="mx-2 my-1.5 hidden border-t border-dashed border-border md:block"
                />
              )}
              <button
                type="button"
                ref={active ? activeChip : undefined}
                onClick={() => onSelect(u.key)}
                className={cn(
                  'flex min-h-11 max-w-full shrink-0 scroll-mx-1 items-center gap-2.5 whitespace-nowrap rounded-md px-3 py-2 text-start text-sm transition-colors md:min-h-0 md:w-full md:shrink',
                  active
                    ? 'bg-primary text-primary-foreground'
                    : 'text-foreground hover:bg-surface-tinted',
                  (u.key === UNASSIGNED || departed) && !active && 'text-muted-foreground',
                )}
                aria-pressed={active}
              >
                <span className="min-w-0 flex-auto truncate font-semibold" dir="auto">
                  {u.label}
                </span>
                <span
                  className={cn(
                    'min-w-[24px] rounded-full px-2 py-px text-center font-mono text-xs tabular-nums',
                    active
                      ? 'bg-white/20 text-primary-foreground'
                      : 'bg-surface-tinted text-muted-foreground',
                  )}
                >
                  {u.count}
                </span>
              </button>
            </Fragment>
          )
        })}
      </div>

      <div className="mx-2 mt-3 border-t border-dashed border-border pt-2.5 text-xs text-muted-foreground">
        {t('dutyLocations.rail.totalAssigned', {
          assigned: totalAssigned,
          total: totalEmployees,
        })}
      </div>
      <div className="mx-2 pt-0.5 text-xs text-faint">
        {t('dutyLocations.rail.unassignedCount', { count: unassignedCount })}
      </div>
    </nav>
  )
}
