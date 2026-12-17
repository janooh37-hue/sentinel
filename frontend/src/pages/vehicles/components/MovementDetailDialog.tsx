/**
 * Movement record inspector: displays check-out details (including departure
 * fuel or "Not recorded" on legacy trips), return readings, distance driven,
 * return fuel level, cleanliness, persisted inspection marks, damage photos
 * (with delayed phone-friendly photo upload for editors on active vehicles),
 * and one-step accident report handoff / linked report navigation.
 */

import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, ExternalLink, FileCheck2, FileWarning, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { DialogBody, DialogFooter } from '@/components/forms/DialogShell'
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { api } from '@/lib/api'
import type { VehicleFileRead, VehicleMovementRead } from '@/lib/api'
import { localized } from '@/lib/language'

import {
  EMPTY_VALUE,
  VEHICLE_QUERY_KEYS,
  cleanlinessTone,
  conditionTone,
  employeeLabel,
  formatCount,
  formatMovementDateTime,
  invalidateVehicleQueries,
  createQueuedDamagePhoto,
  revokeQueuedPhotoUrl,
  vehicleErrorMessage,
  type QueuedDamagePhoto,
} from '../vehicleUtils'
import { DamagePhotoUploader } from './DamagePhotoUploader'
import { TimeOut } from './MovementActions'
import { PlateChip } from './PlateChip'
import { VehicleInspectionDiagram } from './VehicleInspectionDiagram'
import { VehicleStatusBadge } from './VehicleStatusBadge'

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Plate lookup has only the active movement ID, independent of the filtered register. */
  movement: VehicleMovementRead | number
  canEdit?: boolean
  onStartReturn?: (movement: VehicleMovementRead) => void
  onStartAccidentReport?: (movement: VehicleMovementRead) => void
  onViewAccident?: (accidentId: number) => void
}

export function MovementDetailDialog({
  open,
  onOpenChange,
  movement,
  canEdit = false,
  onStartReturn,
  onStartAccidentReport,
  onViewAccident,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const queryClient = useQueryClient()

  const movementId = typeof movement === 'number' ? movement : movement.id
  const wasOut = typeof movement === 'number' || movement.status === 'out'
  const detailQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.movement(movementId),
    queryFn: () => api.getVehicleMovement(movementId),
    enabled: open,
    initialData: typeof movement === 'number' ? undefined : movement,
    initialDataUpdatedAt: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (query) => query.state.data?.status === 'out' && !query.state.error ? 15_000 : false,
  })
  const liveMovement = detailQuery.data?.id === movementId ? detailQuery.data : undefined
  const returnedVehicleId = wasOut && liveMovement?.status === 'returned' ? liveMovement.vehicle_id : null
  useEffect(() => {
    if (returnedVehicleId == null) return
    // Another operator completed the return. Refresh the lists without refetching this record again.
    for (const queryKey of [
      VEHICLE_QUERY_KEYS.list, VEHICLE_QUERY_KEYS.summary,
      VEHICLE_QUERY_KEYS.movements(), VEHICLE_QUERY_KEYS.detail(returnedVehicleId),
    ]) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }, [queryClient, returnedVehicleId])

  const [queuedPhotos, setQueuedPhotos] = useState<QueuedDamagePhoto[]>([])
  const [uploadingPhotos, setUploadingPhotos] = useState(false)
  const queuedPhotosRef = useRef<QueuedDamagePhoto[]>([])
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

  const renderSheet = (content: React.ReactNode) => (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && uploadingPhotos) return
        onOpenChange(nextOpen)
      }}
    >
      <SheetContent aria-describedby={undefined} className="w-full md:max-w-xl">
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 pb-2 pt-[calc(var(--safe-top)+0.5rem)]">
          <SheetTitle className="text-lg font-semibold text-primary-text">
            {t('vehicles.movements.detailTitle')}
          </SheetTitle>
          <SheetClose asChild>
            <Button type="button" variant="ghost" size="icon" className="size-11" disabled={uploadingPhotos} aria-label={t('common.close')}>
              <X className="size-5" aria-hidden />
            </Button>
          </SheetClose>
        </header>
        {content}
      </SheetContent>
    </Sheet>
  )
  const loadError = detailQuery.isError && (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm">
      {t('common.loadError')}
      <Button type="button" variant="secondary" size="sm" onClick={() => void detailQuery.refetch()}>
        {t('common.retry')}
      </Button>
    </div>
  )
  if (!liveMovement || (detailQuery.isError && liveMovement.status === 'out')) {
    return renderSheet(
      <DialogBody>{loadError || <p role="status">{t('common.loading')}</p>}</DialogBody>,
    )
  }

  const driverName = employeeLabel(liveMovement, lang, liveMovement.employee_id)
  const isReturned = liveMovement.status === 'returned'
  const isDamaged = liveMovement.condition_status === 'damaged'
  const showDamageDiagram = isDamaged || (liveMovement.damage_zones?.length ?? 0) > 0
  const damagePhotos = liveMovement.damage_photos ?? []
  const canMutateDamage = canEdit && isReturned && isDamaged && !liveMovement.vehicle_archived
  const failedCount = queuedPhotos.filter((item) => item.status === 'failed').length

  const appendSavedPhoto = (uploaded: VehicleFileRead): void => {
    queryClient.setQueryData<VehicleMovementRead>(
      VEHICLE_QUERY_KEYS.movement(liveMovement.id),
      (current) => {
        const base = current ?? liveMovement
        const existing = base.damage_photos ?? []
        if (existing.some((item) => item.id === uploaded.id)) return base
        return { ...base, damage_photos: [...existing, uploaded] }
      },
    )
    invalidateVehicleQueries(queryClient, {
      vehicleId: liveMovement.vehicle_id,
      registers: ['movements'],
    })
  }

  const uploadItems = async (items: readonly QueuedDamagePhoto[]): Promise<void> => {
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
            const uploaded = await api.uploadVehicleMovementPhoto(liveMovement.id, item.file)
            revokeQueuedPhotoUrl(item)
            setQueuedPhotos((current) =>
              current.filter((candidate) => candidate.localId !== item.localId),
            )
            appendSavedPhoto(uploaded)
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
    void uploadItems(created)
  }

  const handleRemoveQueued = (localId: string): void => {
    setQueuedPhotos((current) => {
      const target = current.find((item) => item.localId === localId)
      if (target) revokeQueuedPhotoUrl(target)
      return current.filter((item) => item.localId !== localId)
    })
  }

  const handleRetryFailed = (): void => {
    if (uploadingPhotos) return
    const failed = queuedPhotos.filter((item) => item.status === 'failed')
    if (failed.length > 0) {
      void uploadItems(failed)
    }
  }

  return renderSheet(
    <>
      <DialogBody className="[overflow-wrap:anywhere]">
        {loadError}
        {/* Header identity card */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised p-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <PlateChip plate={liveMovement.vehicle_plate_label} size="sm" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground" dir="auto">
                {localized(liveMovement.vehicle_type_ar, liveMovement.vehicle_type_en, lang)}
              </p>
              <p className="text-xs text-muted-foreground">
                <span dir="auto">{driverName}</span>{' '}
                <bdi dir="ltr" className="font-mono">
                  ({liveMovement.employee_id})
                </bdi>
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end sm:gap-1">
            <span role="status">
              <VehicleStatusBadge family="movement" status={liveMovement.status} />
            </span>
            {!isReturned && <TimeOut since={liveMovement.checked_out_at} />}
          </div>
        </div>

        {/* Check-out & Return telemetry */}
        <div className={isReturned ? 'grid gap-3 sm:grid-cols-2' : ''}>
          <section className={isReturned ? 'rounded-xl border border-border bg-surface p-3' : 'py-1'}>
            <h3 className="mb-3 text-sm font-semibold text-primary-text">
              {t('vehicles.movements.checkoutSection')}
            </h3>
            <dl className={isReturned ? 'flex flex-col gap-2 text-xs' : 'grid gap-4 text-sm sm:grid-cols-2'}>
              <div>
                <dt className="text-muted-foreground">{t('vehicles.movements.checkedOutAt')}</dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi>{formatMovementDateTime(liveMovement.checked_out_at, lang)}</bdi>
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t('vehicles.movements.startingOdometer')}
                </dt>
                <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                  <bdi dir="ltr">{formatCount(liveMovement.checkout_odometer_km)}</bdi>{' '}
                  {t('vehicles.km')}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  {t('vehicles.movements.checkoutFuelLevel')}
                </dt>
                <dd className="mt-0.5">
                  {liveMovement.checkout_fuel_level ? (
                    <Badge tone="neutral">
                      {t(`vehicles.movements.fuel.${liveMovement.checkout_fuel_level}`)}
                    </Badge>
                  ) : (
                    <span className="text-muted-foreground">
                      {t('vehicles.movements.notRecorded')}
                    </span>
                  )}
                </dd>
              </div>
              {liveMovement.checked_out_by_actor && (
                <div>
                  <dt className="text-muted-foreground">{t('vehicles.movements.recordedBy')}</dt>
                  <dd className="mt-0.5 font-mono text-foreground">
                    <bdi dir="ltr">{liveMovement.checked_out_by_actor}</bdi>
                  </dd>
                </div>
              )}
              {liveMovement.checkout_notes && (
                <div className="col-span-full border-t border-hairline pt-3">
                  <dt className="text-muted-foreground">{t('vehicles.movements.checkoutNoteLabel')}</dt>
                  <dd className="mt-0.5 whitespace-pre-wrap text-foreground" dir="auto">
                    {liveMovement.checkout_notes}
                  </dd>
                </div>
              )}
            </dl>
          </section>

          {isReturned && (
            <section className="rounded-xl border border-border bg-surface p-3">
              <h3 className="mb-3 text-sm font-semibold text-primary-text">
                {t('vehicles.movements.returnSection')}
              </h3>
              <dl className="flex flex-col gap-2 text-xs">
                <div>
                  <dt className="text-muted-foreground">{t('vehicles.movements.returnedAt')}</dt>
                  <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                    <bdi>{formatMovementDateTime(liveMovement.returned_at, lang)}</bdi>
                  </dd>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <dt className="text-muted-foreground">
                      {t('vehicles.movements.returnOdometer')}
                    </dt>
                    <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                      {liveMovement.return_odometer_km != null ? (
                        <>
                          <bdi dir="ltr">{formatCount(liveMovement.return_odometer_km)}</bdi>{' '}
                          {t('vehicles.km')}
                        </>
                      ) : (
                        EMPTY_VALUE
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">
                      {t('vehicles.movements.distanceDriven')}
                    </dt>
                    <dd className="mt-0.5 font-mono font-semibold tabular-nums text-primary-text">
                      {liveMovement.distance_km != null ? (
                        <>
                          <bdi dir="ltr">+{formatCount(liveMovement.distance_km)}</bdi>{' '}
                          {t('vehicles.km')}
                        </>
                      ) : (
                        EMPTY_VALUE
                      )}
                    </dd>
                  </div>
                </div>
                {liveMovement.returned_by_actor && (
                  <div>
                    <dt className="text-muted-foreground">{t('vehicles.movements.recordedBy')}</dt>
                    <dd className="mt-0.5 font-mono text-foreground">
                      <bdi dir="ltr">{liveMovement.returned_by_actor}</bdi>
                    </dd>
                  </div>
                )}
              </dl>
            </section>
          )}
        </div>

        {/* Return assessment & read-only inspection diagram */}
        {isReturned && (
          <section className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3">
            <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground rtl:tracking-normal">
              {t('vehicles.movements.assessmentSection')}
            </h3>

            <dl className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="rounded-lg border border-hairline bg-surface-raised px-2.5 py-2">
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.returnFuelLevel')}
                </dt>
                <dd className="mt-1">
                  {liveMovement.fuel_level ? (
                    <Badge tone="info">
                      {t(`vehicles.movements.fuel.${liveMovement.fuel_level}`)}
                    </Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {t('vehicles.movements.notRecorded')}
                    </span>
                  )}
                </dd>
              </div>
              <div className="rounded-lg border border-hairline bg-surface-raised px-2.5 py-2">
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.cleanlinessLabel')}
                </dt>
                <dd className="mt-1">
                  {liveMovement.cleanliness ? (
                    <Badge tone={cleanlinessTone(liveMovement.cleanliness)}>
                      {t(`vehicles.movements.cleanliness.${liveMovement.cleanliness}`)}
                    </Badge>
                  ) : (
                    EMPTY_VALUE
                  )}
                </dd>
              </div>
              <div className="rounded-lg border border-hairline bg-surface-raised px-2.5 py-2">
                <dt className="text-[0.68rem] text-muted-foreground">
                  {t('vehicles.movements.conditionLabel')}
                </dt>
                <dd className="mt-1">
                  {liveMovement.condition_status ? (
                    <Badge tone={conditionTone(liveMovement.condition_status)}>
                      {t(`vehicles.movements.condition.${liveMovement.condition_status}`)}
                    </Badge>
                  ) : (
                    EMPTY_VALUE
                  )}
                </dd>
              </div>
            </dl>

            {showDamageDiagram && (
              <VehicleInspectionDiagram
                selectedZones={liveMovement.damage_zones ?? []}
                interactive={false}
                showTextualSelector={false}
                compact
              />
            )}

            {liveMovement.return_notes && (
              <div className="rounded-lg border border-hairline bg-surface-raised px-3 py-2 text-xs">
                <span className="block text-[0.68rem] font-medium text-muted-foreground">
                  {t('vehicles.movements.returnNoteLabel')}
                </span>
                <p className="mt-1 whitespace-pre-wrap text-foreground" dir="auto">
                  {liveMovement.return_notes}
                </p>
              </div>
            )}
          </section>
        )}

        {/* Damage photographs (persisted gallery + delayed upload for editors) */}
        {isReturned && isDamaged && (
          <section
            aria-label={t('vehicles.movements.photos.sectionTitle')}
            className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-[0.06em] text-muted-foreground rtl:tracking-normal">
                {t('vehicles.movements.photos.sectionTitle')}
              </h3>
              <Badge tone="neutral" className="font-mono text-[0.68rem] tabular-nums">
                {formatCount(damagePhotos.length)}
              </Badge>
            </div>

            {failedCount > 0 && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-accent-soft px-3 py-2 text-xs text-destructive-text"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>{t('vehicles.movements.photos.appendFailureHint')}</span>
              </div>
            )}

            <DamagePhotoUploader
              vehicleId={liveMovement.vehicle_id}
              persistedPhotos={damagePhotos}
              queuedPhotos={queuedPhotos}
              onAddFiles={handleAddFiles}
              onRemoveQueued={handleRemoveQueued}
              onRetryFailed={handleRetryFailed}
              uploading={uploadingPhotos}
              showControls={canMutateDamage}
              hint={canMutateDamage ? t('vehicles.movements.photos.hint') : undefined}
              emptyPersistedText={
                queuedPhotos.length === 0 ? t('vehicles.movements.photos.noneYet') : undefined
              }
            />
          </section>
        )}

        {/* Linked accident report OR one-step suggestion to start one */}
        {isReturned && isDamaged && liveMovement.accident_id != null && (
          <section
            aria-label={t('vehicles.movements.linkedAccidentSection')}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-raised p-3"
          >
            <div className="flex items-start gap-2.5">
              <FileCheck2 className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
              <div>
                <p className="text-sm font-semibold text-foreground">
                  {t('vehicles.movements.linkedAccident', {
                    id: formatCount(liveMovement.accident_id),
                  })}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('vehicles.movements.linkedAccidentDesc')}
                </p>
              </div>
            </div>
            {onViewAccident ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={uploadingPhotos}
                onClick={() => {
                  onOpenChange(false)
                  onViewAccident(liveMovement.accident_id!)
                }}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                {t('vehicles.movements.viewAccidentReport')}
              </Button>
            ) : (
              <Link
                to={`/vehicles/${liveMovement.vehicle_id}?tab=accidents&accident=${liveMovement.accident_id}`}
                className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                aria-disabled={uploadingPhotos || undefined}
                onClick={(event) => {
                  if (uploadingPhotos) event.preventDefault()
                  else onOpenChange(false)
                }}
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                {t('vehicles.movements.viewAccidentReport')}
              </Link>
            )}
          </section>
        )}

        {canMutateDamage && liveMovement.accident_id == null && onStartAccidentReport && (
          <section
            aria-label={t('vehicles.movements.accidentSuggestionTitle')}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary-soft/60 p-3.5"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <FileWarning className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden />
              <div className="min-w-0">
                <h3 className="text-sm font-semibold text-foreground">
                  {t('vehicles.movements.accidentSuggestionTitle')}
                </h3>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('vehicles.movements.accidentSuggestionDesc')}
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={uploadingPhotos}
              onClick={() => {
                onOpenChange(false)
                onStartAccidentReport(liveMovement)
              }}
            >
              {t('vehicles.movements.startAccidentReport')}
            </Button>
          </section>
        )}
      </DialogBody>

      <DialogFooter>
        <Link
          to={`/vehicles/${liveMovement.vehicle_id}?tab=movements`}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
          aria-disabled={uploadingPhotos || undefined}
          onClick={(event) => {
            if (uploadingPhotos) event.preventDefault()
            else onOpenChange(false)
          }}
        >
          {t('vehicles.movements.openVehicleFile')}
        </Link>
        {!isReturned && canEdit && !liveMovement.vehicle_archived && onStartReturn && (
          <Button
            type="button"
            disabled={!detailQuery.isFetchedAfterMount || detailQuery.isFetching}
            onClick={() => {
              onOpenChange(false)
              onStartReturn(liveMovement)
            }}
          >
            {t('vehicles.movements.recordReturn')}
          </Button>
        )}
      </DialogFooter>
    </>,
  )
}
