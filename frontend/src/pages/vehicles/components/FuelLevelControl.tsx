/**
 * Shared accessible 5-level fuel tank control used on both vehicle check-out
 * (departure fuel) and vehicle return (return fuel) forms.
 *
 * Uses native radio inputs inside a labelled `fieldset`/`radiogroup` so
 * keyboard arrow navigation, screen-reader announcement, and coarse-pointer
 * touch targets all work identically across desktop, mobile, EN, and AR.
 */

import { useId } from 'react'
import { Fuel } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { VehicleFuelLevel } from '@/lib/api'
import { cn } from '@/lib/utils'

import { FUEL_LEVELS } from '../vehicleUtils'

const FUEL_BAR_FRACTION: Record<VehicleFuelLevel, number> = {
  empty: 0,
  quarter: 1,
  half: 2,
  three_quarters: 3,
  full: 4,
}

export interface FuelLevelControlProps {
  value: VehicleFuelLevel | null
  onChange: (level: VehicleFuelLevel) => void
  label: string
  required?: boolean
  disabled?: boolean
  describedBy?: string
}

export function FuelLevelControl({
  value,
  onChange,
  label,
  required = true,
  disabled = false,
  describedBy,
}: FuelLevelControlProps): React.JSX.Element {
  const { t } = useTranslation()
  const legendId = useId()
  const groupName = useId()

  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <legend
        id={legendId}
        className="flex items-center gap-1.5 text-sm font-medium text-foreground"
      >
        <Fuel className="h-4 w-4 shrink-0 text-primary" aria-hidden />
        <span>{label}</span>
        {required && (
          <span aria-hidden className="text-accent">
            *
          </span>
        )}
      </legend>
      <div
        role="radiogroup"
        aria-labelledby={legendId}
        aria-describedby={describedBy}
        aria-required={required || undefined}
        className="grid grid-cols-2 gap-2 sm:grid-cols-5"
      >
        {FUEL_LEVELS.map((level) => {
          const active = value === level
          const filledSegments = FUEL_BAR_FRACTION[level]
          return (
            <label
              key={level}
              className={cn(
                'flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-center text-xs font-medium transition-colors pointer-coarse:min-h-[48px]',
                'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                disabled && 'cursor-not-allowed opacity-60',
                active
                  ? 'border-primary bg-primary-soft text-primary-text'
                  : 'border-border bg-surface text-foreground hover:bg-surface-tinted',
              )}
            >
              <input
                type="radio"
                className="sr-only"
                name={groupName}
                value={level}
                checked={active}
                disabled={disabled}
                onChange={() => onChange(level)}
              />
              <span
                aria-hidden
                dir="ltr"
                className="grid w-full max-w-[4.25rem] grid-cols-4 gap-0.5"
              >
                {[1, 2, 3, 4].map((segment) => (
                  <span
                    key={segment}
                    className={cn(
                      'h-1.5 rounded-full',
                      segment <= filledSegments
                        ? active
                          ? 'bg-primary'
                          : 'bg-foreground/70'
                        : 'bg-border',
                    )}
                  />
                ))}
              </span>
              <span>{t(`vehicles.movements.fuel.${level}`)}</span>
            </label>
          )
        })}
      </div>
    </fieldset>
  )
}
