/**
 * Check-out dialog: records a vehicle leaving custody with its responsible
 * employee, check-out timestamp, starting odometer reading, explicit departure
 * fuel level, and optional handover note.
 *
 * Identity invariant: when opened for a specific vehicle (`vehicle` prop), that
 * vehicle identity is locked and never falls back to another vehicle on refetch
 * or concurrent handover. When opened without a fixed vehicle, no arbitrary
 * first vehicle is auto-selected and losing availability on refetch surfaces a
 * conflict instead of swapping to another vehicle.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, RefreshCw } from 'lucide-react'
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { api } from '@/lib/api'
import type {
  VehicleAvailabilityStatus,
  VehicleFuelLevel,
  VehicleListItem,
  VehicleMovementRead,
} from '@/lib/api'
import { localized } from '@/lib/language'

import {
  VEHICLE_QUERY_KEYS,
  formatCount,
  invalidateVehicleQueries,
  localDateTimeInputToIso,
  parseOdometerKm,
  plateLabel,
  toLocalDateTimeInput,
  vehicleErrorMessage,
} from '../vehicleUtils'
import { FuelLevelControl } from './FuelLevelControl'
import { PlateChip } from './PlateChip'
import { VehicleEmployeeField } from './VehicleEmployeeField'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Pre-locked vehicle (from the quick handover counter or vehicle detail page). */
  vehicle?: VehicleListItem | null
  /** Optional operating site label displayed alongside a locked vehicle. */
  siteLabel?: string | null
  /** Live availability status of the locked vehicle from the parent's latest query. */
  liveAvailabilityStatus?: VehicleAvailabilityStatus | null
  /** True when the locked vehicle disappeared from the active fleet on refetch (e.g. archived). */
  liveMissing?: boolean
  /** Optional pre-selected vehicle ID when opened without a fixed vehicle object. */
  initialVehicleId?: number | null
  /** Focus target after the dialog closes. */
  returnFocusRef?: React.RefObject<HTMLElement | null>
  onCheckedOut?: (movement: VehicleMovementRead) => void
}

export function CheckOutDialog({
  open,
  onOpenChange,
  vehicle = null,
  siteLabel = null,
  liveAvailabilityStatus = null,
  liveMissing = false,
  initialVehicleId = null,
  returnFocusRef,
  onCheckedOut,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const queryClient = useQueryClient()

  const fuelInputRef = useRef<HTMLInputElement>(null)
  const alertId = useId()
  const vehicleFieldId = useId()
  const checkedOutAtId = useId()
  const odometerId = useId()
  const notesId = useId()

  const fleetQuery = useQuery({
    queryKey: [...VEHICLE_QUERY_KEYS.list, { state: 'active' }],
    queryFn: () => api.listVehicles({ state: 'active' }),
    enabled: open && vehicle == null,
    staleTime: 30_000,
  })

  const activeFleet = useMemo(() => fleetQuery.data ?? [], [fleetQuery.data])
  const availableVehicles = useMemo(
    () =>
      activeFleet.filter(
        (candidate) => (candidate.availability_status ?? 'available') === 'available',
      ),
    [activeFleet],
  )

  const [selectedVehicleId, setSelectedVehicleId] = useState<string>(() =>
    vehicle ? String(vehicle.id) : initialVehicleId != null ? String(initialVehicleId) : '',
  )
  const [employeeId, setEmployeeId] = useState<string | null>(null)
  const [checkedOutAt, setCheckedOutAt] = useState<string>(() => toLocalDateTimeInput())
  const [odometerText, setOdometerText] = useState<string>(() =>
    vehicle?.last_movement_odometer_km != null ? String(vehicle.last_movement_odometer_km) : '',
  )
  const [odometerTouched, setOdometerTouched] = useState(false)
  const [checkoutFuelLevel, setCheckoutFuelLevel] = useState<VehicleFuelLevel | null>(null)
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)

  // Never fall back to another vehicle if the chosen vehicle becomes unavailable on refetch.
  const selectedFleetVehicle: VehicleListItem | null = useMemo(() => {
    if (vehicle) return vehicle
    if (!selectedVehicleId) return null
    return activeFleet.find((candidate) => String(candidate.id) === selectedVehicleId) ?? null
  }, [activeFleet, selectedVehicleId, vehicle])

  const selectedVehicleUnavailable = useMemo(() => {
    if (vehicle) {
      return liveMissing || (liveAvailabilityStatus != null && liveAvailabilityStatus !== 'available')
    }
    if (!selectedVehicleId || !fleetQuery.isSuccess) return false
    if (!selectedFleetVehicle) return true
    return (selectedFleetVehicle.availability_status ?? 'available') !== 'available'
  }, [
    fleetQuery.isSuccess,
    liveAvailabilityStatus,
    liveMissing,
    selectedFleetVehicle,
    selectedVehicleId,
    vehicle,
  ])

  const activeVehicle: VehicleListItem | null = useMemo(() => {
    if (vehicle) return vehicle
    if (!selectedFleetVehicle || selectedVehicleUnavailable) return null
    return selectedFleetVehicle
  }, [selectedFleetVehicle, selectedVehicleUnavailable, vehicle])

  // Prefill starting odometer from the chosen vehicle's last recorded movement reading
  // until the operator explicitly types their own value.
  useEffect(() => {
    if (odometerTouched) return
    const suggested = activeVehicle?.last_movement_odometer_km
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setOdometerText(suggested != null ? String(suggested) : '')
  }, [activeVehicle?.id, activeVehicle?.last_movement_odometer_km, odometerTouched])

  const mutation = useMutation({
    mutationFn: (payload: Parameters<typeof api.checkoutVehicle>[0]) =>
      api.checkoutVehicle(payload),
    onSuccess: (created) => {
      invalidateVehicleQueries(queryClient, {
        vehicleId: created.vehicle_id,
        registers: ['movements'],
      })
      toast.success(t('vehicles.movements.checkedOutToast'))
      onCheckedOut?.(created)
      onOpenChange(false)
    },
    onError: (err) => {
      setError(vehicleErrorMessage(err))
      invalidateVehicleQueries(queryClient, {
        vehicleId: activeVehicle?.id ?? vehicle?.id,
        registers: ['movements'],
      })
    },
  })

  const concurrentConflictMessage = selectedVehicleUnavailable
    ? t('vehicles.movements.errors.concurrentUnavailable')
    : null
  const alertMessage = error ?? concurrentConflictMessage
  const submitBlocked = mutation.isPending || !activeVehicle || selectedVehicleUnavailable

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setError(null)

    if (selectedVehicleUnavailable) {
      setError(t('vehicles.movements.errors.concurrentUnavailable'))
      invalidateVehicleQueries(queryClient, {
        vehicleId: vehicle?.id ?? selectedFleetVehicle?.id,
        registers: ['movements'],
      })
      return
    }
    if (!activeVehicle) {
      setError(t('vehicles.movements.validation.vehicleRequired'))
      return
    }
    if (!employeeId) {
      setError(t('vehicles.movements.validation.employeeRequired'))
      return
    }
    const iso = localDateTimeInputToIso(checkedOutAt)
    if (!iso) {
      setError(t('vehicles.movements.validation.timestampRequired'))
      return
    }
    const km = parseOdometerKm(odometerText)
    if (km === null) {
      setError(t('vehicles.movements.validation.odometerRequired'))
      return
    }
    if (
      activeVehicle.last_movement_odometer_km != null &&
      km < activeVehicle.last_movement_odometer_km
    ) {
      setError(
        t('vehicles.movements.validation.odometerBelowLast', {
          min: formatCount(activeVehicle.last_movement_odometer_km),
        }),
      )
      return
    }
    if (!checkoutFuelLevel) {
      fuelInputRef.current?.focus()
      setError(t('vehicles.movements.validation.fuelRequired'))
      return
    }

    mutation.mutate({
      vehicle_id: activeVehicle.id,
      employee_id: employeeId,
      checked_out_at: iso,
      checkout_odometer_km: km,
      checkout_fuel_level: checkoutFuelLevel,
      checkout_notes: notes.trim() || null,
    })
  }

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={t('vehicles.movements.checkOutTitle')}
      description={t('vehicles.movements.checkOutDesc')}
      size="lg"
      busy={mutation.isPending}
      returnFocusRef={returnFocusRef}
    >
      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <DialogBody>
          <FormAlert id={alertId} message={alertMessage} />

          {vehicle ? (
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-border bg-surface-raised px-3 py-2.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <PlateChip plate={vehicle.plate_label || plateLabel(vehicle)} size="sm" />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-foreground" dir="auto">
                    {localized(vehicle.type_ar, vehicle.type_en, lang)}
                  </p>
                  {siteLabel && (
                    <p className="text-xs text-muted-foreground" dir="auto">
                      {siteLabel}
                    </p>
                  )}
                </div>
              </div>
              {selectedVehicleUnavailable && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    invalidateVehicleQueries(queryClient, {
                      vehicleId: vehicle.id,
                      registers: ['movements'],
                    })
                  }
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                  {t('vehicles.movements.refreshStatus')}
                </Button>
              )}
            </div>
          ) : (
            <Field
              id={vehicleFieldId}
              label={t('vehicles.vehicle')}
              required
              hint={
                fleetQuery.isSuccess && availableVehicles.length === 0
                  ? t('vehicles.movements.noAvailableVehicles')
                  : undefined
              }
            >
              <Select
                value={activeVehicle ? String(activeVehicle.id) : ''}
                onValueChange={(next) => {
                  setSelectedVehicleId(next)
                  setOdometerTouched(false)
                  setError(null)
                }}
                disabled={fleetQuery.isLoading || availableVehicles.length === 0}
              >
                <SelectTrigger id={vehicleFieldId}>
                  <SelectValue
                    placeholder={
                      fleetQuery.isLoading
                        ? t('common.loading')
                        : t('vehicles.movements.selectAvailableVehicle')
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {availableVehicles.map((item) => (
                    <SelectItem key={item.id} value={String(item.id)}>
                      <bdi dir="ltr" className="font-mono">
                        {item.plate_label || plateLabel(item)}
                      </bdi>
                      {' · '}
                      {localized(item.type_ar, item.type_en, lang)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          )}

          <FieldGrid>
            <VehicleEmployeeField
              employeeId={employeeId}
              onChange={(next) => {
                setEmployeeId(next)
                setError(null)
              }}
              required
              label={t('vehicles.movements.responsibleEmployee')}
              hint={t('vehicles.movements.responsibleEmployeeHint')}
            />

            <Field
              id={checkedOutAtId}
              label={t('vehicles.movements.checkedOutAt')}
              required
            >
              <Input
                id={checkedOutAtId}
                type="datetime-local"
                dir="ltr"
                className="font-mono tabular-nums"
                aria-describedby={alertMessage ? alertId : undefined}
                disabled={selectedVehicleUnavailable}
                value={checkedOutAt}
                onChange={(event) => {
                  setCheckedOutAt(event.target.value)
                  setError(null)
                }}
                required
              />
            </Field>

            <Field
              id={odometerId}
              label={t('vehicles.movements.startingOdometer')}
              required
              hint={
                activeVehicle?.last_movement_odometer_km != null
                  ? t('vehicles.movements.minOdometerHint', {
                      min: formatCount(activeVehicle.last_movement_odometer_km),
                    })
                  : t('vehicles.movements.startingOdometerHint')
              }
            >
              <Input
                id={odometerId}
                type="text"
                inputMode="numeric"
                dir="ltr"
                className="font-mono tabular-nums"
                placeholder="0"
                aria-describedby={alertMessage ? alertId : undefined}
                disabled={selectedVehicleUnavailable}
                value={odometerText}
                onChange={(event) => {
                  setOdometerTouched(true)
                  setOdometerText(event.target.value)
                  setError(null)
                }}
                required
              />
            </Field>
          </FieldGrid>

          <FuelLevelControl
            inputRef={fuelInputRef}
            error={error === t('vehicles.movements.validation.fuelRequired') ? error : undefined}
            value={checkoutFuelLevel}
            onChange={(level) => {
              setCheckoutFuelLevel(level)
              setError(null)
            }}
            label={t('vehicles.movements.checkoutFuelLevel')}
            describedBy={alertMessage ? alertId : undefined}
            disabled={selectedVehicleUnavailable}
          />

          <Field id={notesId} label={t('vehicles.movements.checkoutNotes')}>
            <textarea
              id={notesId}
              rows={2}
              dir="auto"
              maxLength={2048}
              disabled={selectedVehicleUnavailable}
              placeholder={t('vehicles.movements.checkoutNotesPlaceholder')}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:opacity-60"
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
          <Button type="submit" disabled={submitBlocked}>
            {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
            {t('vehicles.movements.confirmCheckOut')}
          </Button>
        </DialogFooter>
      </form>
    </DialogShell>
  )
}
