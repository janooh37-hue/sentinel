/**
 * Vehicle Return dialog: fetches the active movement by ID (independent of any
 * filtered history list), displays the check-out evidence (including departure
 * fuel or "Not recorded" on legacy trips, and check-out notes), and records the
 * return timestamp, closing odometer (with live distance driven), required
 * return fuel level, required cleanliness, required exterior condition
 * (`no_damage` or `damaged` with top-view inspection diagram & textual zone
 * list revealed on demand), and optional comment.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, CheckCircle2, FileWarning, Loader2, RefreshCw, Sparkles } from 'lucide-react'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { ApiError, api } from '@/lib/api'
import type {
  VehicleCleanliness,
  VehicleConditionStatus,
  VehicleDamageZone,
  VehicleFileRead,
  VehicleFuelLevel,
  VehicleListItem,
  VehicleMovementRead,
  VehicleMovementReturnCreate,
} from '@/lib/api'
import { localized } from '@/lib/language'
import { parseUtcMs } from '@/lib/time'
import { cn } from '@/lib/utils'

import {
  CLEANLINESS_LEVELS,
  DAMAGE_ZONES,
  VEHICLE_QUERY_KEYS,
  employeeLabel,
  formatCount,
  formatMovementDateTime,
  invalidateVehicleQueries,
  localDateTimeInputToIso,
  parseOdometerKm,
  plateLabel,
  toLocalDateTimeInput,
  createQueuedDamagePhoto,
  revokeQueuedPhotoUrl,
  vehicleErrorMessage,
  type QueuedDamagePhoto,
} from '../vehicleUtils'
import { DamagePhotoUploader } from './DamagePhotoUploader'
import { FuelLevelControl } from './FuelLevelControl'
import { PlateChip } from './PlateChip'
import { VehicleInspectionDiagram } from './VehicleInspectionDiagram'

function matchesDamagedReturn(saved: VehicleMovementRead, sent: VehicleMovementReturnCreate): boolean {
  const zones = saved.damage_zones ?? []
  return (
    saved.status === 'returned' && !saved.vehicle_archived &&
    saved.condition_status === 'damaged' && sent.condition_status === 'damaged' &&
    saved.returned_at != null && parseUtcMs(saved.returned_at) === parseUtcMs(sent.returned_at) &&
    saved.return_odometer_km === sent.return_odometer_km &&
    saved.fuel_level === sent.fuel_level &&
    saved.cleanliness === sent.cleanliness &&
    (saved.return_notes ?? null) === (sent.return_notes ?? null) &&
    zones.length === sent.damage_zones?.length && zones.every((zone) => sent.damage_zones?.includes(zone))
  )
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Movement ID to load directly via `GET /vehicles/movements/{id}`. */
  movementId?: number
  /** Optional already-loaded movement snapshot (verified against the server on open). */
  movement?: VehicleMovementRead | null
  /** Optional explicit vehicle context (keeps identity visible while loading and prevents mismatch). */
  vehicle?: VehicleListItem | null
  /** Focus target after the dialog closes. */
  returnFocusRef?: React.RefObject<HTMLElement | null>
  onReturned?: (updated: VehicleMovementRead) => void
  /** Opens the prefilled accident report dialog in one step after a damaged return. */
  onStartAccidentReport?: (movement: VehicleMovementRead) => void
}

export function ReturnVehicleDialog({
  open,
  onOpenChange,
  movementId,
  movement: initialMovement = null,
  vehicle = null,
  returnFocusRef,
  onReturned,
  onStartAccidentReport,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const queryClient = useQueryClient()

  const fuelInputRef = useRef<HTMLInputElement>(null)
  const alertId = useId()
  const returnedAtId = useId()
  const returnKmId = useId()
  const notesId = useId()
  const cleanlinessLegendId = useId()
  const conditionLegendId = useId()

  const targetMovementId = movementId ?? initialMovement?.id ?? null

  const movementQuery = useQuery({
    queryKey:
      targetMovementId != null
        ? VEHICLE_QUERY_KEYS.movement(targetMovementId)
        : ['vehicle-movement', 'none'],
    queryFn: () => api.getVehicleMovement(targetMovementId!),
    enabled: open && targetMovementId != null,
    initialData: initialMovement ?? undefined,
    initialDataUpdatedAt: 0,
    staleTime: 0,
    retry: false,
  })

  // Guard against mismatched identity across overlapping requests or stale props.
  const activeMovement: VehicleMovementRead | null = useMemo(() => {
    const data = movementQuery.data
    if (!data) return null
    if (targetMovementId != null && data.id !== targetMovementId) return null
    if (vehicle != null && data.vehicle_id !== vehicle.id) return null
    return data
  }, [movementQuery.data, targetMovementId, vehicle])

  const identityMismatch = Boolean(
    movementQuery.data &&
      ((targetMovementId != null && movementQuery.data.id !== targetMovementId) ||
        (vehicle != null && movementQuery.data.vehicle_id !== vehicle.id)),
  )
  const [savedMovement, setSavedMovement] = useState<VehicleMovementRead | null>(null)
  const [queuedPhotos, setQueuedPhotos] = useState<QueuedDamagePhoto[]>([])
  const [uploadingPhotos, setUploadingPhotos] = useState(false)
  const queuedPhotosRef = useRef<QueuedDamagePhoto[]>([])
  const notifiedReturnRef = useRef(false)
  useEffect(() => {
    queuedPhotosRef.current = queuedPhotos
  }, [queuedPhotos])
  useEffect(() => {
    return () => {
      for (const item of queuedPhotosRef.current) {
        revokeQueuedPhotoUrl(item)
      }
    }
  }, [])

  const alreadyReturned = Boolean(!savedMovement && activeMovement && activeMovement.status !== 'out')
  const loadErrorMessage = movementQuery.isError ? vehicleErrorMessage(movementQuery.error) : null

  // Refresh fleet & register status once if loading discovers a concurrent return or 404/409.
  const refreshedConflictRef = useRef<number | null>(null)
  useEffect(() => {
    if (!open || targetMovementId == null || savedMovement != null) return
    const isServerConflict =
      alreadyReturned ||
      identityMismatch ||
      (movementQuery.isError &&
        movementQuery.error instanceof ApiError &&
        (movementQuery.error.status === 404 || movementQuery.error.status === 409))
    if (!isServerConflict) return
    if (refreshedConflictRef.current === targetMovementId) return
    refreshedConflictRef.current = targetMovementId
    invalidateVehicleQueries(queryClient, {
      vehicleId: activeMovement?.vehicle_id ?? vehicle?.id,
      registers: ['movements'],
    })
  }, [
    activeMovement?.vehicle_id,
    alreadyReturned,
    identityMismatch,
    movementQuery.error,
    movementQuery.isError,
    open,
    queryClient,
    savedMovement,
    targetMovementId,
    vehicle?.id,
  ])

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
    if (parsedReturnKm === null || !activeMovement) return null
    return parsedReturnKm - activeMovement.checkout_odometer_km
  }, [parsedReturnKm, activeMovement])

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

  const clearQueuedPhotos = (): void => {
    setQueuedPhotos((current) => {
      for (const item of current) revokeQueuedPhotoUrl(item)
      return []
    })
  }

  const handleConditionChoice = (next: VehicleConditionStatus): void => {
    setError(null)
    setConditionStatus(next)
    if (next === 'no_damage') {
      setDamageZones([])
      clearQueuedPhotos()
    }
  }

  const appendSavedPhoto = (movementIdForPhoto: number, vehicleId: number, uploaded: VehicleFileRead): void => {
    setSavedMovement((current) => {
      if (!current || current.id !== movementIdForPhoto) return current
      const existing = current.damage_photos ?? []
      if (existing.some((item) => item.id === uploaded.id)) return current
      const updatedMovement: VehicleMovementRead = {
        ...current,
        damage_photos: [...existing, uploaded],
      }
      queryClient.setQueryData(VEHICLE_QUERY_KEYS.movement(movementIdForPhoto), updatedMovement)
      return updatedMovement
    })
    invalidateVehicleQueries(queryClient, {
      vehicleId,
      registers: ['movements'],
    })
  }

  const uploadQueuedBatch = async (
    movement: VehicleMovementRead,
    items: readonly QueuedDamagePhoto[],
  ): Promise<void> => {
    if (items.length === 0) return
    const targetIds = new Set(items.map((item) => item.localId))
    setUploadingPhotos(true)
    setQueuedPhotos((current) =>
      current.map((item) =>
        targetIds.has(item.localId) ? { ...item, status: 'uploading', error: null } : item,
      ),
    )

    try {
      await Promise.allSettled(
        items.map(async (item) => {
          try {
            const uploaded = await api.uploadVehicleMovementPhoto(movement.id, item.file)
            revokeQueuedPhotoUrl(item)
            setQueuedPhotos((current) =>
              current.filter((candidate) => candidate.localId !== item.localId),
            )
            appendSavedPhoto(movement.id, movement.vehicle_id, uploaded)
          } catch (err) {
            const message = vehicleErrorMessage(err)
            setQueuedPhotos((current) =>
              current.map((candidate) =>
                candidate.localId === item.localId
                  ? { ...candidate, status: 'failed', error: message }
                  : candidate,
              ),
            )
          }
        }),
      )
    } finally {
      setUploadingPhotos(false)
    }
  }

  const handleAddFiles = (files: File[]): void => {
    const created = files.map((file) => createQueuedDamagePhoto(file))
    setQueuedPhotos((current) => [...current, ...created])
    if (savedMovement != null) {
      void uploadQueuedBatch(savedMovement, created)
    }
  }

  const handleRemoveQueued = (localId: string): void => {
    setQueuedPhotos((current) => {
      const target = current.find((item) => item.localId === localId)
      if (target) revokeQueuedPhotoUrl(target)
      return current.filter((item) => item.localId !== localId)
    })
  }

  const handleRetryFailed = (): void => {
    if (!savedMovement || uploadingPhotos) return
    const failed = queuedPhotos.filter((item) => item.status === 'failed')
    if (failed.length > 0) {
      void uploadQueuedBatch(savedMovement, failed)
    }
  }

  const notifyReturnOnce = (movement: VehicleMovementRead): void => {
    if (notifiedReturnRef.current) return
    notifiedReturnRef.current = true
    onReturned?.(movement)
  }

  const handleCloseDialog = (nextOpen: boolean): void => {
    if (!nextOpen && (mutation.isPending || uploadingPhotos)) return
    if (!nextOpen && savedMovement != null) {
      notifyReturnOnce(savedMovement)
    }
    onOpenChange(nextOpen)
  }

  const mutation = useMutation({
    mutationFn: (payload: VehicleMovementReturnCreate) =>
      api.returnVehicleMovement(targetMovementId!, payload),
    onSuccess: (updated) => {
      queryClient.setQueryData(VEHICLE_QUERY_KEYS.movement(updated.id), updated)
      invalidateVehicleQueries(queryClient, {
        vehicleId: updated.vehicle_id,
        registers: ['movements'],
      })
      toast.success(t('vehicles.movements.returnedToast'))
      if (updated.condition_status !== 'damaged') return
      setSavedMovement(updated)
      const pending = queuedPhotosRef.current
      if (pending.length > 0) {
        void uploadQueuedBatch(updated, pending)
      }
    },
    onError: (err) => {
      setError(vehicleErrorMessage(err))
      invalidateVehicleQueries(queryClient, {
        vehicleId: activeMovement?.vehicle_id ?? vehicle?.id,
        registers: ['movements'],
      })
    },
  })

  // The server may have committed before the connection failed. Never infer
  // ownership from status alone or upload anything without confirmation.
  const recoverable = mutation.isError && !savedMovement && queuedPhotos.length > 0 &&
    activeMovement && matchesDamagedReturn(activeMovement, mutation.variables)
    ? activeMovement
    : null
  const checkingReturn = mutation.isError && movementQuery.isFetching
  const conflictMessage = alreadyReturned
    ? t('vehicles.movements.errors.alreadyReturned')
    : identityMismatch
      ? t('vehicles.movements.errors.conflict')
      : !activeMovement && loadErrorMessage
        ? loadErrorMessage
        : null
  const alertMessage = recoverable ? null : conflictMessage ?? error
  const formDisabled = !activeMovement || alreadyReturned || identityMismatch || mutation.isPending || checkingReturn

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (savedMovement != null || checkingReturn) return
    setError(null)

    if (!activeMovement || targetMovementId == null) {
      setError(t('vehicles.movements.errors.notFound'))
      return
    }
    if (activeMovement.status !== 'out') {
      setError(t('vehicles.movements.errors.alreadyReturned'))
      invalidateVehicleQueries(queryClient, {
        vehicleId: activeMovement.vehicle_id,
        registers: ['movements'],
      })
      return
    }
    const iso = localDateTimeInputToIso(returnedAt)
    if (!iso) {
      setError(t('vehicles.movements.validation.timestampRequired'))
      return
    }
    const checkoutMs = parseUtcMs(activeMovement.checked_out_at)
    const returnMs = Date.parse(iso)
    if (Number.isFinite(checkoutMs) && Number.isFinite(returnMs) && returnMs < checkoutMs) {
      setError(t('vehicles.movements.errors.returnBeforeCheckout'))
      return
    }
    if (parsedReturnKm === null) {
      setError(t('vehicles.movements.validation.odometerRequired'))
      return
    }
    if (parsedReturnKm < activeMovement.checkout_odometer_km) {
      setError(
        t('vehicles.movements.validation.returnOdometerBelowStart', {
          min: formatCount(activeMovement.checkout_odometer_km),
        }),
      )
      return
    }
    if (!fuelLevel) {
      fuelInputRef.current?.focus()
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

    mutation.mutate(
      {
        returned_at: iso,
        return_odometer_km: parsedReturnKm,
        fuel_level: fuelLevel,
        cleanliness,
        condition_status: conditionStatus,
        damage_zones: conditionStatus === 'no_damage' ? [] : damageZones,
        return_notes: returnNotes.trim() || null,
      },
      {
        // Per-call callbacks are dropped on unmount. Browser Back may already
        // have dismissed this overlay while the return was in flight.
        onSuccess: (updated) => {
          if (updated.condition_status === 'damaged') return
          notifyReturnOnce(updated)
          onOpenChange(false)
        },
      },
    )
  }

  const driverName = activeMovement
    ? employeeLabel(activeMovement, lang, activeMovement.employee_id)
    : vehicle?.active_movement_employee_id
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

  const headerPlate =
    activeMovement?.vehicle_plate_label ||
    (vehicle ? vehicle.plate_label || plateLabel(vehicle) : '')
  const headerType = activeMovement
    ? localized(activeMovement.vehicle_type_ar, activeMovement.vehicle_type_en, lang)
    : vehicle
      ? localized(vehicle.type_ar, vehicle.type_en, lang)
      : ''

  const failedPhotoCount = queuedPhotos.filter((item) => item.status === 'failed').length
  const persistedPhotos = savedMovement?.damage_photos ?? []
  const vehicleIdForPhotos = savedMovement?.vehicle_id ?? activeMovement?.vehicle_id ?? vehicle?.id ?? 0

  if (savedMovement != null) {
    return (
      <DialogShell
        open={open}
        onOpenChange={handleCloseDialog}
        title={t('vehicles.movements.returnSavedTitle')}
        description={t('vehicles.movements.returnSavedDesc')}
        size="lg"
        busy={uploadingPhotos}
        returnFocusRef={returnFocusRef}
      >
        <DialogBody>
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-xl border border-success/40 bg-success-soft p-3 text-sm text-foreground"
          >
            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{t('vehicles.movements.returnedToast')}</p>
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <PlateChip plate={savedMovement.vehicle_plate_label || headerPlate} size="sm" />
                {savedMovement.return_odometer_km != null && (
                  <span className="font-mono tabular-nums text-foreground">
                    <bdi dir="ltr">{formatCount(savedMovement.return_odometer_km)}</bdi>{' '}
                    {t('vehicles.km')}
                    {savedMovement.distance_km != null && (
                      <>
                        {' · '}
                        <bdi dir="ltr">+{formatCount(savedMovement.distance_km)}</bdi>{' '}
                        {t('vehicles.km')}
                      </>
                    )}
                  </span>
                )}
                <Badge tone="danger" className="text-[0.68rem]">
                  {t('vehicles.movements.damagedZonesCount', {
                    count: savedMovement.damage_zones?.length ?? 0,
                  })}
                </Badge>
              </div>
            </div>
          </div>

          {failedPhotoCount > 0 && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl border border-destructive/40 bg-accent-soft p-3 text-xs text-destructive-text"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{t('vehicles.movements.photos.partialFailureTitle')}</p>
                <p className="mt-0.5">{t('vehicles.movements.photos.partialFailureDesc')}</p>
              </div>
            </div>
          )}

          <section
            aria-label={t('vehicles.movements.photos.sectionTitle')}
            className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground rtl:tracking-normal">
                {t('vehicles.movements.photos.sectionTitle')}
              </h3>
              <Badge tone="neutral" className="font-mono text-[0.68rem] tabular-nums">
                {formatCount(persistedPhotos.length)}
              </Badge>
            </div>
            <DamagePhotoUploader
              vehicleId={vehicleIdForPhotos}
              persistedPhotos={persistedPhotos}
              queuedPhotos={queuedPhotos}
              onAddFiles={handleAddFiles}
              onRemoveQueued={handleRemoveQueued}
              onRetryFailed={handleRetryFailed}
              uploading={uploadingPhotos}
              showControls={!savedMovement.vehicle_archived}
              hint={t('vehicles.movements.photos.hint')}
              emptyPersistedText={
                queuedPhotos.length === 0 ? t('vehicles.movements.photos.noneYet') : undefined
              }
            />
          </section>

          {!savedMovement.vehicle_archived &&
            savedMovement.accident_id == null &&
            onStartAccidentReport && (
              <section
                aria-label={t('vehicles.movements.accidentSuggestionTitle')}
                className="flex flex-col gap-2.5 rounded-xl border border-primary/30 bg-primary-soft/60 p-3.5"
              >
                <div className="flex items-start gap-2.5">
                  <FileWarning className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('vehicles.movements.accidentSuggestionTitle')}
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {t('vehicles.movements.accidentSuggestionDesc')}
                    </p>
                    {failedPhotoCount > 0 && (
                      <p className="mt-1 text-xs text-destructive-text">
                        {t('vehicles.movements.photos.onlySavedAttachedHint')}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    disabled={uploadingPhotos}
                    onClick={() => {
                      notifyReturnOnce(savedMovement)
                      onOpenChange(false)
                      onStartAccidentReport(savedMovement)
                    }}
                  >
                    {t('vehicles.movements.startAccidentReport')}
                  </Button>
                </div>
              </section>
            )}
        </DialogBody>

        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={uploadingPhotos}
            onClick={() => handleCloseDialog(false)}
          >
            {t('common.done')}
          </Button>
        </DialogFooter>
      </DialogShell>
    )
  }

  return (
    <DialogShell
      open={open}
      onOpenChange={handleCloseDialog}
      title={recoverable ? t('vehicles.movements.returnSavedTitle') : t('vehicles.movements.returnTitle')}
      description={recoverable ? t('vehicles.movements.photos.confirmAttachment') : t('vehicles.movements.returnDesc')}
      size="xl"
      busy={mutation.isPending}
      returnFocusRef={returnFocusRef}
    >
      <form onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
        <DialogBody>
          <FormAlert id={alertId} message={alertMessage} />

          {/* Active check-out evidence banner */}
          <section
            aria-label={t('vehicles.movements.checkoutSummary')}
            className="rounded-xl border border-border bg-surface-raised p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline pb-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {headerPlate && <PlateChip plate={headerPlate} size="sm" />}
                {headerType && (
                  <strong className="text-sm font-semibold text-foreground" dir="auto">
                    {headerType}
                  </strong>
                )}
              </div>
              {driverName && (
                <span className="text-xs text-muted-foreground">
                  <span dir="auto" className="font-medium text-foreground">
                    {driverName}
                  </span>{' '}
                  <bdi dir="ltr" className="font-mono">
                    ({activeMovement?.employee_id ?? vehicle?.active_movement_employee_id})
                  </bdi>
                </span>
              )}
            </div>

            {!activeMovement ? (
              movementQuery.isError ? (
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{loadErrorMessage ?? t('common.loadError')}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => void movementQuery.refetch()}
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                    {t('common.retry')}
                  </Button>
                </div>
              ) : (
                <div role="status" className="mt-2.5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <span className="sr-only">{t('common.loading')}</span>
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                  <Skeleton className="h-9 w-full" />
                </div>
              )
            ) : (
              <>
                <dl className="mt-2.5 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                  <div>
                    <dt className="text-[0.68rem] text-muted-foreground">
                      {t('vehicles.movements.checkedOutAt')}
                    </dt>
                    <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                      <bdi>{formatMovementDateTime(activeMovement.checked_out_at, lang)}</bdi>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[0.68rem] text-muted-foreground">
                      {t('vehicles.movements.startingOdometer')}
                    </dt>
                    <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                      <bdi dir="ltr">{formatCount(activeMovement.checkout_odometer_km)}</bdi>{' '}
                      {t('vehicles.km')}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[0.68rem] text-muted-foreground">
                      {t('vehicles.movements.checkoutFuelLevel')}
                    </dt>
                    <dd className="mt-0.5">
                      {activeMovement.checkout_fuel_level ? (
                        <Badge tone="neutral" className="text-[0.68rem]">
                          {t(`vehicles.movements.fuel.${activeMovement.checkout_fuel_level}`)}
                        </Badge>
                      ) : (
                        <span className="text-muted-foreground">
                          {t('vehicles.movements.notRecorded')}
                        </span>
                      )}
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

                {activeMovement.checkout_notes && (
                  <div className="mt-2.5 rounded-lg border border-hairline bg-surface px-2.5 py-2 text-xs">
                    <span className="block text-[0.68rem] font-medium text-muted-foreground">
                      {t('vehicles.movements.checkoutNoteLabel')}
                    </span>
                    <p className="mt-0.5 whitespace-pre-wrap text-foreground" dir="auto">
                      {activeMovement.checkout_notes}
                    </p>
                  </div>
                )}
              </>
            )}
          </section>

          {activeMovement && (
            <>
              {/* Return timestamp + closing odometer */}
              <FieldGrid>
                <Field id={returnedAtId} label={t('vehicles.movements.returnedAt')} required>
                  <Input
                    id={returnedAtId}
                    type="datetime-local"
                    dir="ltr"
                    className="font-mono tabular-nums"
                    aria-describedby={alertMessage ? alertId : undefined}
                    disabled={formDisabled}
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
                    min: formatCount(activeMovement.checkout_odometer_km),
                  })}
                >
                  <Input
                    id={returnKmId}
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    className="font-mono tabular-nums"
                    aria-describedby={alertMessage ? alertId : undefined}
                    disabled={formDisabled}
                    value={returnOdometerText}
                    onChange={(event) => {
                      setReturnOdometerText(event.target.value)
                      setError(null)
                    }}
                    required
                  />
                </Field>
              </FieldGrid>

              {/* Required return tank level */}
              <FuelLevelControl
                inputRef={fuelInputRef}
                error={error === t('vehicles.movements.validation.fuelRequired') ? error : undefined}
                value={fuelLevel}
                onChange={(level) => {
                  setFuelLevel(level)
                  setError(null)
                }}
                label={t('vehicles.movements.returnFuelLevel')}
                describedBy={alertMessage ? alertId : undefined}
                disabled={formDisabled}
              />

              {/* Required cleanliness */}
              <fieldset className="flex flex-col gap-2" disabled={formDisabled}>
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
                          'flex cursor-pointer items-center justify-center rounded-lg border px-3 py-2 text-center text-xs font-medium transition-colors pointer-coarse:min-h-[44px]',
                          'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                          formDisabled && 'cursor-not-allowed opacity-60',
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
                          disabled={formDisabled}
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

              {/* Required condition — diagram & zone list revealed only when damage is reported */}
              <fieldset
                className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3"
                disabled={formDisabled}
              >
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
                      'inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors pointer-coarse:min-h-[44px]',
                      'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                      formDisabled && 'cursor-not-allowed opacity-60',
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
                      disabled={formDisabled}
                      onChange={() => handleConditionChoice('no_damage')}
                    />
                    <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
                    {t('vehicles.movements.condition.no_damage')}
                  </label>
                  <label
                    className={cn(
                      'inline-flex cursor-pointer items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition-colors pointer-coarse:min-h-[44px]',
                      'has-[:focus-visible]:outline-none has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:focus-visible]:ring-offset-1 has-[:focus-visible]:ring-offset-background motion-reduce:transition-none',
                      formDisabled && 'cursor-not-allowed opacity-60',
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
                      disabled={formDisabled}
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

                {conditionStatus === 'damaged' && (
                  <>
                    <VehicleInspectionDiagram
                      selectedZones={damageZones}
                      onToggleZone={handleToggleZone}
                      interactive={!formDisabled}
                      showTextualSelector
                    />
                    <div className="mt-2 flex flex-col gap-2 rounded-xl border border-border bg-surface-raised p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {t('vehicles.movements.photos.optionalTitle')}
                        </span>
                        {queuedPhotos.length > 0 && (
                          <Badge tone="neutral" className="font-mono text-[0.68rem] tabular-nums">
                            {formatCount(queuedPhotos.length)}
                          </Badge>
                        )}
                      </div>
                      <DamagePhotoUploader
                        vehicleId={vehicleIdForPhotos}
                        queuedPhotos={queuedPhotos}
                        onAddFiles={handleAddFiles}
                        onRemoveQueued={handleRemoveQueued}
                        disabled={formDisabled}
                        hint={t('vehicles.movements.photos.hint')}
                      />
                    </div>
                  </>
                )}
              </fieldset>

              {/* Optional condition comment / return notes */}
              <Field id={notesId} label={t('vehicles.movements.returnNotes')}>
                <textarea
                  id={notesId}
                  rows={2}
                  dir="auto"
                  maxLength={2048}
                  disabled={formDisabled}
                  placeholder={t('vehicles.movements.returnNotesPlaceholder')}
                  value={returnNotes}
                  onChange={(event) => setReturnNotes(event.target.value)}
                  className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:opacity-60"
                />
              </Field>
            </>
          )}
        </DialogBody>

        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            disabled={mutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            {alreadyReturned || identityMismatch ? t('common.close') : t('common.cancel')}
          </Button>
          {recoverable ? (
            <Button
              type="button"
              aria-description={t('vehicles.movements.photos.confirmAttachment')}
              onClick={() => {
                setSavedMovement(recoverable)
                void uploadQueuedBatch(recoverable, queuedPhotos)
              }}
            >
              {t('vehicles.movements.photos.attachToReturn')}
            </Button>
          ) : (
            <Button type="submit" disabled={formDisabled}>
              {mutation.isPending && <Loader2 className="h-4 w-4 animate-spin" aria-hidden />}
              {t('vehicles.movements.confirmReturn')}
            </Button>
          )}
        </DialogFooter>
      </form>
    </DialogShell>
  )
}
