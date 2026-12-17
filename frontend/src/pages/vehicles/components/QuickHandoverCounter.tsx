/**
 * Plate-first quick handover counter for `/vehicles/movements`.
 *
 * Replaces the checkout-only dropdown counter with a fast lookup across the
 * entire active fleet (including vehicles with no prior movement history) and
 * surfaces one explicit state-directed action per matching vehicle:
 * - Available → Check out
 * - Checked out → Preview the movement or go directly to Record return
 *
 * Safety & accessibility invariants:
 * - Typing never mutates or opens a dialog automatically.
 * - Ambiguous matches (e.g. duplicate bare plate numbers across different plate
 *   codes) never preselect the first vehicle; every match lists full plate,
 *   vehicle type, operating site, status, and (when out) current custodian.
 * - Supports both keyboard (`ArrowDown`/`ArrowUp` + `Enter`, or `Tab` to action
 *   buttons) and touch (`pointer-coarse:min-h-[44px]`).
 */

import { useId, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import type { VehicleListItem, VehicleSiteRead } from '@/lib/api'
import { localized } from '@/lib/language'
import { cn } from '@/lib/utils'

import {
  employeeLabel,
  formatCount,
  matchFleetVehiclesByPlate,
  plateLabel,
  previewMovementRow,
} from '../vehicleUtils'
import { MovementActions, TimeOut } from './MovementActions'
import { PlateChip } from './PlateChip'
import { SERVICE_LIFT } from './serviceStyles'
import { VehicleStatusBadge } from './VehicleStatusBadge'

interface Props {
  vehicles: readonly VehicleListItem[] | undefined
  sitesById: ReadonlyMap<number, VehicleSiteRead>
  query: string
  onQueryChange: (value: string) => void
  inputRef: React.RefObject<HTMLInputElement | null>
  isLoading: boolean
  isError: boolean
  onRetry: () => void
  onStartCheckout: (vehicle: VehicleListItem) => void
  onStartReturn: (vehicle: VehicleListItem) => void
  onInspect: (movementId: number) => void
}

export function QuickHandoverCounter({
  vehicles,
  sitesById,
  query,
  onQueryChange,
  inputRef,
  isLoading,
  isError,
  onRetry,
  onStartCheckout,
  onStartReturn,
  onInspect,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const titleId = useId()
  const inputId = useId()
  const statusId = useId()

  const resultsRef = useRef<HTMLUListElement>(null)
  const [ambiguousEnterQuery, setAmbiguousEnterQuery] = useState<string | null>(null)

  const trimmedQuery = query.trim()
  const matches = useMemo(
    () => (vehicles ? matchFleetVehiclesByPlate(vehicles, trimmedQuery, sitesById) : []),
    [vehicles, trimmedQuery, sitesById],
  )

  const showAmbiguousPrompt = ambiguousEnterQuery === trimmedQuery && matches.length > 1

  const triggerVehicleAction = (vehicle: VehicleListItem): void => {
    const status = vehicle.availability_status ?? 'available'
    if (status === 'out') {
      onStartReturn(vehicle)
    } else {
      onStartCheckout(vehicle)
    }
  }

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') {
      if (query) {
        event.preventDefault()
        onQueryChange('')
        inputRef.current?.focus()
        setAmbiguousEnterQuery(null)
      }
      return
    }

    if (matches.length === 0) return

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      // Arrows move between vehicles; Tab reaches Details without changing the fast path.
      const buttons = Array.from(resultsRef.current?.querySelectorAll<HTMLButtonElement>('[data-handover]') ?? [])
      if (!buttons.length) return
      event.preventDefault()
      const row = (event.target as HTMLElement).closest('li')
      const index = row ? buttons.findIndex((button) => row.contains(button)) : -1
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next = index < 0 ? (step === 1 ? 0 : buttons.length - 1) : (index + step + buttons.length) % buttons.length
      buttons[next]?.focus()
      return
    }

    if (event.key === 'Enter' && event.target === inputRef.current) {
      event.preventDefault()
      if (matches.length === 1) {
        triggerVehicleAction(matches[0])
      } else {
        // Ambiguous match: never auto-pick the first vehicle.
        setAmbiguousEnterQuery(trimmedQuery)
      }
    }
  }

  return (
    <section
      aria-labelledby={titleId}
      className={cn(
        'flex flex-col gap-3 rounded-md border border-border bg-surface p-3 md:gap-4 md:p-5',
        SERVICE_LIFT,
      )}
    >
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between xl:gap-5">
        <div className="flex min-w-0 items-center gap-3 md:gap-4">
          <ServiceArtwork
            artwork="vehicle-register"
            className="h-9 w-9 shrink-0 md:h-11 md:w-11"
          />
          <div className="min-w-0">
            <h2
              id={titleId}
              className="text-[1rem] font-bold leading-tight tracking-tight text-primary-text md:text-[1.2rem] rtl:tracking-normal"
            >
              {t('vehicles.movements.quickCounterTitle')}
            </h2>
            <p className="mt-0.5 text-[0.78rem] text-muted-foreground">
              {t('vehicles.movements.quickCounterDesc')}
            </p>
          </div>
        </div>

        <div className="w-full xl:max-w-md xl:shrink-0">
          {isError && !vehicles ? (
            <div
              role="alert"
              className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2 text-xs text-muted-foreground"
            >
              <span>{t('common.loadError')}</span>
              <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                {t('common.retry')}
              </Button>
            </div>
          ) : (
            <div className="relative">
              <Search
                className="pointer-events-none absolute inset-y-0 start-3 my-auto h-4 w-4 text-muted-foreground"
                aria-hidden
              />
              <label htmlFor={inputId} className="sr-only">
                {t('vehicles.movements.quickPlateLabel')}
              </label>
              <Input
                ref={inputRef}
                id={inputId}
                type="search"
                dir="auto"
                autoComplete="off"
                aria-describedby={trimmedQuery ? statusId : undefined}
                className="h-11 ps-9 pe-9 text-sm"
                placeholder={t('vehicles.movements.quickPlatePlaceholder')}
                value={query}
                onChange={(event) => {
                  onQueryChange(event.target.value)
                  setAmbiguousEnterQuery(null)
                }}
                onKeyDown={handleSearchKeyDown}
              />
              {query && (
                <button
                  type="button"
                  aria-label={t('vehicles.movements.clearPlateSearch')}
                  onClick={() => {
                    onQueryChange('')
                    setAmbiguousEnterQuery(null)
                    inputRef.current?.focus()
                  }}
                  className="absolute inset-y-0 end-1.5 my-auto inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {trimmedQuery !== '' && !isError && (
        <div className="border-t border-hairline pt-2.5">
          {isLoading && !vehicles ? (
            <p id={statusId} role="status" className="text-xs text-muted-foreground">
              {t('common.loading')}
            </p>
          ) : matches.length === 0 ? (
            <p
              id={statusId}
              role="status"
              aria-live="polite"
              className="text-xs text-muted-foreground"
            >
              {t('vehicles.movements.noPlateMatch', { query: trimmedQuery })}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span
                  id={statusId}
                  role="status"
                  aria-live="polite"
                  className={cn(
                    'font-medium',
                    showAmbiguousPrompt ? 'text-primary-text' : 'text-muted-foreground',
                  )}
                >
                  {matches.length > 1
                    ? t('vehicles.movements.multipleMatchesHint', {
                        count: matches.length,
                        formattedCount: formatCount(matches.length),
                      })
                    : t('vehicles.movements.singleMatchHint')}
                </span>
              </div>

              <ul
                ref={resultsRef}
                onKeyDown={handleSearchKeyDown}
                aria-label={t('vehicles.movements.matchingVehicles')}
                className="flex max-h-72 flex-col gap-1.5 overflow-y-auto"
              >
                {matches.map((vehicle) => {
                  const isOut = (vehicle.availability_status ?? 'available') === 'out'
                  const fullPlate = vehicle.plate_label || plateLabel(vehicle)
                  const site = sitesById.get(vehicle.site_id)
                  const siteName = site ? localized(site.name_ar, site.name_en, lang) : null
                  const vehicleType = localized(vehicle.type_ar, vehicle.type_en, lang)
                  const driver =
                    isOut && vehicle.active_movement_employee_id
                      ? employeeLabel(
                          {
                            employee_id: vehicle.active_movement_employee_id,
                            employee_name_ar: vehicle.active_movement_employee_name_ar,
                            employee_name_en: vehicle.active_movement_employee_name_en,
                          },
                          lang,
                          vehicle.active_movement_employee_id,
                        )
                      : null
                  const movementId = isOut ? vehicle.active_movement_id : null
                  const actionLabel = t(isOut ? 'vehicles.movements.recordReturn' : 'vehicles.movements.checkOut')

                  return (
                    <li
                      key={vehicle.id}
                      onClick={movementId != null ? previewMovementRow : undefined}
                      className={cn(
                        'flex flex-col gap-2 rounded-lg border border-border bg-surface-raised px-3 py-2.5 transition-colors focus-within:border-primary focus-within:bg-primary-soft/60 md:flex-row md:items-center md:justify-between motion-reduce:transition-none',
                        movementId != null && 'cursor-pointer hover:border-border-strong hover:bg-surface-tinted',
                      )}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                        <PlateChip plate={fullPlate} size="sm" />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="text-sm font-semibold text-foreground" dir="auto">
                              {vehicleType}
                            </span>
                            {siteName && (
                              <span className="text-xs text-muted-foreground" dir="auto">
                                · {siteName}
                              </span>
                            )}
                          </div>
                          {driver && vehicle.active_movement_employee_id && (
                            <p className="text-xs text-muted-foreground">
                              <span dir="auto">{driver}</span>{' '}
                              <bdi dir="ltr" className="font-mono">
                                ({vehicle.active_movement_employee_id})
                              </bdi>
                            </p>
                          )}
                          {isOut && vehicle.active_movement_checked_out_at && (
                            <TimeOut since={vehicle.active_movement_checked_out_at} />
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-end">
                        <VehicleStatusBadge
                          family="availability"
                          status={isOut ? 'out' : 'available'}
                        />
                        {movementId != null ? (
                          <MovementActions
                            plate={fullPlate}
                            onInspect={() => onInspect(movementId)}
                            onReturn={() => onStartReturn(vehicle)}
                          />
                        ) : (
                          <Button
                            type="button"
                            data-handover
                            size="sm"
                            className="min-w-[8.5rem] pointer-coarse:min-h-11"
                            aria-label={`${actionLabel} · ${fullPlate}`}
                            onClick={() => triggerVehicleAction(vehicle)}
                          >
                            {!isOut && <ArrowUpRight className="h-3.5 w-3.5 shrink-0 rtl:-scale-x-100" aria-hidden />}
                            {actionLabel}
                          </Button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
