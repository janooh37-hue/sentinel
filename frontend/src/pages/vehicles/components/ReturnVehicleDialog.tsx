/**
 * Vehicle Return dialog: displays the active check-out evidence and records the
 * return timestamp, closing odometer (with live distance driven), required fuel
 * level, required cleanliness, required exterior condition (`no_damage` or
 * marked zones on the top-view sedan inspection diagram), and optional comment.
 */

import { useId, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, CheckCircle2, Fuel, Loader2, Sparkles } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import {
  DialogBody,
  DialogFooter,
  DialogShell,
  Field,
  FieldGrid,
  FormAlert,
} from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { api } from '@/lib/api'
import type {
  VehicleCleanliness,
  VehicleConditionStatus,
  VehicleDamageZone,
  VehicleFuelLevel,
  VehicleMovementRead,
} from '@/lib/api'
import { localized } from '@/lib/language'
import { parseUtcMs } from '@/lib/time'
import { cn } from '@/lib/utils'

import {
  CLEANLINESS_LEVELS,
  DAMAGE_ZONES,
  FUEL_LEVELS,
  employeeLabel,
  formatCount,
  formatMovementDateTime,
  invalidateVehicleQueries,
  localDateTimeInputToIso,
  parseOdometerKm,
  toLocalDateTimeInput,
  vehicleErrorMessage,
} from '../vehicleUtils'
import { PlateChip } from './PlateChip'
import { VehicleInspectionDiagram } from './VehicleInspectionDiagram'

const FUEL_BAR_FRACTION: Record<VehicleFuelLevel, number> = {
  empty: 0,
  quarter: 1,
  half: 2,
  three_quarters: 3,
  full: 4,
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  movement: VehicleMovementRead
  onReturned?: (updated: VehicleMovementRead) => void
}

export function ReturnVehicleDialog({
  open,
  onOpenChange,
  movement,
  onReturned,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const queryClient = useQueryClient()

  const alertId = useId()
  const returnedAtId = useId()
  const returnKmId = useId()
  const notesId = useId()
  const fuelLegendId = useId()
  const cleanlinessLegendId = useId()
  const conditionLegendId = useId()

  const [returnedAt, setReturnedAt] = useState<string>(() => toLocalDateTimeInput())
  const [returnOdometerText, setReturnOdometerText] = useState('')
  const [fuelLevel, setFuelLevel] = useState<VehicleFuelLevel | null>(null)
  const [cleanliness, setCleanliness] = useState<VehicleCleanliness | null>(null)
  const [conditionStatus, setConditionStatus] = useState<VehicleConditionStatus | null>(null)
  const [damageZones, setDamageZones] = useState<VehicleDamageZone[]>([])
  const [returnNotes, setReturnNotes] = useState('')
  const [error, setError] = useState<string | null>(null)

  const parsedReturnKm = parseOdometerKm(returnOdometerText)
  const liveDistanceKm = useMemo(() => {
    if (parsedReturnKm === null) return null
    return parsedReturnKm - movement.checkout_odometer_km
  }, [parsedReturnKm, movement.checkout_odometer_km])

  const handleToggleZone = (zone: VehicleDamageZone): void => {
    setError(null)
    setConditionStatus('damaged')
    setDamageZones((current) => {
      const next = new Set(current)
      if (next.has(zone)) next.delete(zone)
      else next.add(zone)
      return DAMAGE_ZONES.filter((candidate) => next.has(candidate))
    })
  }

  const handleConditionChoice = (next: VehicleConditionStatus): void => {
    setError(null)
    setConditionStatus(next)
    if (next === 'no_damage') {
      setDamageZones([])
    }
  }

  const mutation = useMutation({
    mutationFn: (payload: Parameters<typeof api.returnVehicleMovement>[1]) =>
      api.returnVehicleMovement(movement.id, payload),
    onSuccess: (updated) => {
      invalidateVehicleQueries(queryClient, {
        vehicleId: updated.vehicle_id,
        registers: ['movements'],
      })
      toast.success(t('vehicles.movements.returnedToast'))
      onReturned?.(updated)
      onOpenChange(false)
    },
    onError: (err) => {
      setError(vehicleErrorMessage(err))
    },
  })

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setError(null)

    const iso = localDateTimeInputToIso(returnedAt)
    if (!iso) {
      setError(t('vehicles.movements.validation.timestampRequired'))
      return
    }
    const checkoutMs = parseUtcMs(movement.checked_out_at)
    const returnMs = Date.parse(iso)
    if (Number.isFinite(checkoutMs) && Number.isFinite(returnMs) && returnMs < checkoutMs) {
      setError(t('vehicles.movements.errors.returnBeforeCheckout'))
      return
    }
    if (parsedReturnKm === null) {
      setError(t('vehicles.movements.validation.odometerRequired'))
      return
    }
    if (parsedReturnKm < movement.checkout_odometer_km) {
      setError(
        t('vehicles.movements.validation.returnOdometerBelowStart', {
          min: formatCount(movement.checkout_odometer_km),
        }),
      )
      return
    }
    if (!fuelLevel) {
      setError(t('vehicles.movements.validation.fuelRequired'))
      return
    }
    if (!cleanliness) {
      setError(t('vehicles.movements.validation.cleanlinessRequired'))
      return
    }
    if (!conditionStatus) {
      setError(t('vehicles.movements.validation.conditionRequired'))
      return
    }
    if (conditionStatus === 'damaged' && damageZones.length === 0) {
      setError(t('vehicles.movements.validation.damageZoneRequired'))
      return
    }

    mutation.mutate({
      returned_at: iso,
      return_odometer_km: parsedReturnKm,
      fuel_level: fuelLevel,
      cleanliness,
      condition_status: conditionStatus,
      damage_zones: conditionStatus === 'no_damage' ? [] : damageZones,
      return_notes: returnNotes.trim() || null,
    })
  }

  const driverName = employeeLabel(movement, lang, movement.employee_id)

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={t('vehicles.movements.returnTitle')}
      description={t('vehicles.movements.returnDesc')}
      size="xl"
      busy={mutation.isPending}
    >
      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <DialogBody>
          <FormAlert id={alertId} message={error} />

          {/* Active check-out evidence banner */}
          <section
            aria-label={t('vehicles.movements.checkoutSummary')}
            className="rounded-xl border border-border bg-surface-raised p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <PlateChip plate={movement.vehicle_plate_label} size="sm" />
                <strong className="text-sm font-semibold text-foreground" dir="auto">
                  {localized(movement.vehicle_type_ar, movement.vehicle_type_en, lang)}
                </strong>
              </div>
              <span className="text-xs text-muted-foreground">
                <span dir="auto" className="font-medium text-foreground">
                  {driverName}
                </span>{' '}
                <bdi dir="ltr" className="font-mono">
                  ({movement.employee_id})
                </bdi>
              </span>
            </div>
            <dl className="mt-2.5 grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.checkedOutAt')}
                </dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi dir="ltr">{formatMovementDateTime(movement.checked_out_at, lang)}</bdi>
                </dd>
              </div>
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.startingOdometer')}
                </dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi dir="ltr">{formatCount(movement.checkout_odometer_km)}</bdi>{' '}
                  {t('vehicles.km')}
                </dd>
              </div>
              <div>
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.distanceDriven')}
                </dt>
                <dd
                  className={cn(
                    'mt-0.5 font-mono font-semibold tabular-nums',
                    liveDistanceKm !== null && liveDistanceKm < 0
                      ? 'text-destructive-text'
                      : 'text-primary-text',
                  )}
                >
                  {liveDistanceKm !== null && liveDistanceKm >= 0 ? (
                    <>
                      <bdi dir="ltr">{formatCount(liveDistanceKm)}</bdi> {t('vehicles.km')}
                    </>
                  ) : (
                    '—'
                  )}
                </dd>
              </div>
            </dl>
          </section>

          {/* Return timestamp + closing odometer */}
          <FieldGrid>
            <Field id={returnedAtId} label={t('vehicles.movements.returnedAt')} required>
              <Input
                id={returnedAtId}
                type="datetime-local"
                dir="ltr"
                className="font-mono tabular-nums"
                aria-describedby={error ? alertId : undefined}
                value={returnedAt}
                onChange={(event) => {
                  setReturnedAt(event.target.value)
                  setError(null)
                }}
                required
              />
            </Field>

            <Field
              id={returnKmId}
              label={t('vehicles.movements.returnOdometer')}
              required
              hint={t('vehicles.movements.minOdometerHint', {
                min: formatCount(movement.checkout_odometer_km),
              })}
            >
              <Input
                id={returnKmId}
                type="text"
                inputMode="numeric"
                dir="ltr"
                className="font-mono tabular-nums"
                aria-describedby={error ? alertId : undefined}
                value={returnOdometerText}
                onChange={(event) => {
                  setReturnOdometerText(event.target.value)
                  setError(null)
                }}
                required
              />
            </Field>
          </FieldGrid>

          {/* Required tank level */}
          <fieldset className="flex flex-col gap-2">
            <legend
              id={fuelLegendId}
              className="flex items-center gap-1.5 text-sm font-medium text-foreground"
            >
              <Fuel className="h-4 w-4 text-primary" aria-hidden />
              <span>{t('vehicles.movements.fuelLevel')}</span>
              <span aria-hidden className="text-accent">
                *
              </span>
            </legend>
            <div
              role="radiogroup"
              aria-labelledby={fuelLegendId}
              className="grid grid-cols-2 gap-2 sm:grid-cols-5"
            >
              {FUEL_LEVELS.map((level) => {
                const active = fuelLevel === level
                const filledSegments = FUEL_BAR_FRACTION[level]
                return (
                  <label
                    key={level}
                    className={cn(
                      'flex flex-col items-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors pointer-coarse:min-h-[48px]',
                      'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                      active
                        ? 'border-primary bg-primary-soft text-primary-text'
                        : 'border-border bg-surface text-foreground hover:bg-surface-tinted',
                    )}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name={fuelLegendId}
                      checked={active}
                      onChange={() => {
                        setFuelLevel(level)
                        setError(null)
                      }}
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

          {/* Required cleanliness */}
          <fieldset className="flex flex-col gap-2">
            <legend
              id={cleanlinessLegendId}
              className="flex items-center gap-1.5 text-sm font-medium text-foreground"
            >
              <Sparkles className="h-4 w-4 text-primary" aria-hidden />
              <span>{t('vehicles.movements.cleanlinessLabel')}</span>
              <span aria-hidden className="text-accent">
                *
              </span>
            </legend>
            <div
              role="radiogroup"
              aria-labelledby={cleanlinessLegendId}
              className="grid grid-cols-3 gap-2"
            >
              {CLEANLINESS_LEVELS.map((level) => {
                const active = cleanliness === level
                return (
                  <label
                    key={level}
                    className={cn(
                      'rounded-lg border px-3 py-2 text-xs font-medium transition-colors pointer-coarse:min-h-[44px]',
                      'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                      active
                        ? 'border-primary bg-primary-soft text-primary-text'
                        : 'border-border bg-surface text-foreground hover:bg-surface-tinted',
                    )}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name={cleanlinessLegendId}
                      checked={active}
                      onChange={() => {
                        setCleanliness(level)
                        setError(null)
                      }}
                    />
                    {t(`vehicles.movements.cleanliness.${level}`)}
                  </label>
                )
              })}
            </div>
          </fieldset>

          {/* Required condition + Top-view sedan inspection diagram */}
          <fieldset className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3">
            <legend
              id={conditionLegendId}
              className="px-1 text-sm font-semibold text-foreground"
            >
              {t('vehicles.movements.conditionLabel')}
              <span aria-hidden className="ms-0.5 text-accent">
                *
              </span>
            </legend>

            <div
              role="radiogroup"
              aria-labelledby={conditionLegendId}
              className="grid grid-cols-1 gap-2 sm:grid-cols-2"
            >
              <label
                className={cn(
                  'inline-flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors pointer-coarse:min-h-[44px]',
                  'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                  conditionStatus === 'no_damage'
                    ? 'border-success bg-success-soft text-foreground'
                    : 'border-border bg-surface-raised text-foreground hover:bg-surface-tinted',
                )}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={conditionLegendId}
                  checked={conditionStatus === 'no_damage'}
                  onChange={() => handleConditionChoice('no_damage')}
                />
                <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
                {t('vehicles.movements.condition.no_damage')}
              </label>
              <label
                className={cn(
                  'inline-flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors pointer-coarse:min-h-[44px]',
                  'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                  conditionStatus === 'damaged'
                    ? 'border-destructive bg-accent-soft text-destructive-text'
                    : 'border-border bg-surface-raised text-foreground hover:bg-surface-tinted',
                )}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={conditionLegendId}
                  checked={conditionStatus === 'damaged'}
                  onChange={() => handleConditionChoice('damaged')}
                />
                <AlertCircle className="h-4 w-4 text-destructive" aria-hidden />
                {t('vehicles.movements.condition.damaged')}
                {damageZones.length > 0 && (
                  <bdi className="rounded-full bg-surface px-1.5 py-0.5 font-mono text-xs tabular-nums text-destructive-text">
                    {formatCount(damageZones.length)}
                  </bdi>
                )}
              </label>
            </div>

            <VehicleInspectionDiagram
              selectedZones={damageZones}
              onToggleZone={handleToggleZone}
              interactive
              showTextualSelector
            />
          </fieldset>

          {/* Optional condition comment / return notes */}
          <Field id={notesId} label={t('vehicles.movements.returnNotes')}>
            <textarea
              id={notesId}
              rows={2}
              dir="auto"
              maxLength={2048}
              placeholder={t('vehicles.movements.returnNotesPlaceholder')}
              value={returnNotes}
              onChange={(event) => setReturnNotes(event.target.value)}
              className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
            />
          </Field>
        </DialogBody>

        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={mutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={mutation.isPending}>
            {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {t('vehicles.movements.confirmReturn')}
          </Button>
        </DialogFooter>
      </form>
    </DialogShell>
  )
}
