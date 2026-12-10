/**
 * Vehicle Movements register — `/vehicles/movements`.
 *
 * Operational check-out and return register following the «Counter and paper»
 * layout (`ServicePage` + `QuickHandoverCounter` + `RegisterBar` + `RegisterSheet`).
 *
 * - `vehicles.view` sees the register, current availability stats, history
 *   search (plate/vehicle/employee/G-number), and full read-only movement
 *   records (including departure & return fuel and persisted inspection marks).
 * - `vehicles.edit` additionally gets the plate-first quick handover counter
 *   for checking out available vehicles or recording returns for checked-out
 *   vehicles, with rapid repeat-handover focus restoration.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertCircle, ArrowLeftRight, Camera, CheckCircle2, Eye, FileCheck2, RotateCcw, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { RefreshButton } from '@/components/refresh/RefreshButton'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { SkeletonRow } from '@/components/ui/skeleton'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { api } from '@/lib/api'
import type { VehicleListItem, VehicleMovementRead, VehicleSiteRead } from '@/lib/api'
import { localized } from '@/lib/language'
import { useCapabilities } from '@/lib/useCapabilities'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { useIsMobile } from '@/lib/useIsMobile'
import { useSearchParam } from '@/lib/urlState'

import { AccidentDialog } from './components/AccidentDialog'
import { CheckOutDialog } from './components/CheckOutDialog'
import { MovementDetailDialog } from './components/MovementDetailDialog'
import { PlateChip } from './components/PlateChip'
import { QuickHandoverCounter } from './components/QuickHandoverCounter'
import { ReturnVehicleDialog } from './components/ReturnVehicleDialog'
import {
  RegisterBar,
  RegisterSheet,
  RegisterStats,
  RegisterTabs,
  ServicePage,
} from './components/ServiceLayout'
import { VehicleStatusBadge } from './components/VehicleStatusBadge'
import {
  EMPTY_VALUE,
  VEHICLE_QUERY_KEYS,
  cleanlinessTone,
  conditionTone,
  employeeLabel,
  formatCount,
  formatMovementDateTime,
} from './vehicleUtils'

const STATUS_TABS = ['all', 'out', 'returned'] as const
type StatusTab = (typeof STATUS_TABS)[number]

const NO_MOVEMENTS: readonly VehicleMovementRead[] = []
const NO_VEHICLES: readonly VehicleListItem[] = []
const NO_SITES: readonly VehicleSiteRead[] = []

interface ReturnTarget {
  movementId: number
  vehicle?: VehicleListItem | null
  movement?: VehicleMovementRead | null
}

export function VehicleMovementsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const { has, isLoading: capabilityLoading } = useCapabilities()
  const canEdit = has('vehicles.edit')
  const isMobile = useIsMobile()

  const searchId = useId()
  const plateInputRef = useRef<HTMLInputElement | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()

  const [rawStatus, setRawStatus] = useSearchParam('status', { fallback: 'all' })
  const statusFilter: StatusTab = STATUS_TABS.includes(rawStatus as StatusTab)
    ? (rawStatus as StatusTab)
    : 'all'
  const [rawVehicleId, setRawVehicleId] = useSearchParam('vehicle')
  const vehicleIdFilter =
    rawVehicleId && /^\d+$/.test(rawVehicleId) ? Number(rawVehicleId) : null
  const [query, setQuery] = useSearchParam('q')
  const debouncedQuery = useDebouncedValue(query.trim(), 250)

  const [quickPlateQuery, setQuickPlateQuery] = useState('')
  const [checkoutTarget, setCheckoutTarget] = useState<VehicleListItem | null>(null)
  const [returnTarget, setReturnTarget] = useState<ReturnTarget | null>(null)
  const [detailTarget, setDetailTarget] = useState<VehicleMovementRead | null>(null)
  const [accidentDraftMovement, setAccidentDraftMovement] =
    useState<VehicleMovementRead | null>(null)

  const fleetQuery = useQuery({
    queryKey: [...VEHICLE_QUERY_KEYS.list, { state: 'active' }],
    queryFn: () => api.listVehicles({ state: 'active' }),
    staleTime: 30_000,
  })

  const sitesQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.sites,
    queryFn: () => api.listVehicleSites(),
    staleTime: 60_000,
  })

  const movementParams = useMemo(
    () => ({
      ...(vehicleIdFilter != null ? { vehicle_id: vehicleIdFilter } : {}),
      ...(debouncedQuery ? { q: debouncedQuery } : {}),
    }),
    [vehicleIdFilter, debouncedQuery],
  )

  const movementsQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.movements(movementParams),
    queryFn: () => api.listVehicleMovements(movementParams),
  })

  const vehicles = fleetQuery.data ?? NO_VEHICLES
  const sites = sitesQuery.data ?? NO_SITES

  const sitesById = useMemo(() => {
    const map = new Map<number, VehicleSiteRead>()
    for (const site of sites) map.set(site.id, site)
    return map
  }, [sites])

  const focusQuickInput = (): void => {
    queueMicrotask(() => {
      if (plateInputRef.current?.isConnected) {
        plateInputRef.current.focus()
      }
    })
  }

  // Handle entry from the Hub quick handover door (`?focus=plate`) or legacy `?action=checkout`.
  const focusParam = searchParams.get('focus')
  const actionParam = searchParams.get('action')
  useEffect(() => {
    if (capabilityLoading) return
    if (focusParam !== 'plate' && !actionParam) return

    if (canEdit && (focusParam === 'plate' || actionParam === 'checkout')) {
      focusQuickInput()
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.delete('focus')
        next.delete('action')
        return next
      },
      { replace: true },
    )
  }, [actionParam, canEdit, capabilityLoading, focusParam, setSearchParams])

  const availableVehicles = useMemo(
    () =>
      vehicles.filter(
        (vehicle) => (vehicle.availability_status ?? 'available') === 'available',
      ),
    [vehicles],
  )
  const outVehiclesCount = vehicles.length - availableVehicles.length

  const allMovements = movementsQuery.data ?? NO_MOVEMENTS
  const outMovementsCount = useMemo(
    () => allMovements.filter((row) => row.status === 'out').length,
    [allMovements],
  )
  const returnedMovementsCount = allMovements.length - outMovementsCount

  const visibleMovements = useMemo(() => {
    if (statusFilter === 'all') return allMovements
    return allMovements.filter((row) => row.status === statusFilter)
  }, [allMovements, statusFilter])

  const filteredVehicle = useMemo(
    () =>
      vehicleIdFilter != null
        ? vehicles.find((candidate) => candidate.id === vehicleIdFilter) ?? null
        : null,
    [vehicleIdFilter, vehicles],
  )

  const liveCheckoutVehicle = useMemo(
    () =>
      checkoutTarget
        ? vehicles.find((candidate) => candidate.id === checkoutTarget.id) ?? null
        : null,
    [checkoutTarget, vehicles],
  )

  const checkoutSiteLabel = useMemo(() => {
    if (!checkoutTarget) return null
    const site = sitesById.get(checkoutTarget.site_id)
    return site ? localized(site.name_ar, site.name_en, lang) : null
  }, [checkoutTarget, lang, sitesById])

  const handleStartQuickCheckout = (vehicle: VehicleListItem): void => {
    setReturnTarget(null)
    setCheckoutTarget(vehicle)
  }

  const handleStartQuickReturn = (vehicle: VehicleListItem): void => {
    if (vehicle.active_movement_id == null) {
      toast.error(t('vehicles.movements.errors.conflict'))
      void fleetQuery.refetch()
      void movementsQuery.refetch()
      return
    }
    setCheckoutTarget(null)
    setReturnTarget({
      movementId: vehicle.active_movement_id,
      vehicle,
      movement: null,
    })
  }

  const handleRowReturn = (movement: VehicleMovementRead): void => {
    setCheckoutTarget(null)
    setReturnTarget({
      movementId: movement.id,
      vehicle: vehicles.find((candidate) => candidate.id === movement.vehicle_id) ?? null,
      movement,
    })
  }

  const handleHandoverSaved = (): void => {
    setQuickPlateQuery('')
    focusQuickInput()
  }

  const handleStartAccidentReport = (movement: VehicleMovementRead): void => {
    setQuickPlateQuery('')
    setReturnTarget(null)
    setDetailTarget(null)
    setAccidentDraftMovement(movement)
  }

  return (
    <ServicePage
      band={{
        back: { to: '/vehicles', label: t('vehicles.backHub') },
        title: t('vehicles.movements.title'),
        description: t('vehicles.movements.desc'),
      }}
      counter={
        canEdit ? (
          <QuickHandoverCounter
            vehicles={fleetQuery.isSuccess ? vehicles : undefined}
            sitesById={sitesById}
            query={quickPlateQuery}
            onQueryChange={setQuickPlateQuery}
            inputRef={plateInputRef}
            isLoading={fleetQuery.isLoading}
            isError={fleetQuery.isError}
            onRetry={() => void fleetQuery.refetch()}
            onStartCheckout={handleStartQuickCheckout}
            onStartReturn={handleStartQuickReturn}
          />
        ) : null
      }
    >
      <RegisterBar>
        <RegisterTabs<StatusTab>
          label={t('vehicles.movements.title')}
          value={statusFilter}
          onChange={setRawStatus}
          items={[
            {
              key: 'all',
              label: t('vehicles.movements.tabs.all'),
              count: movementsQuery.isSuccess ? formatCount(allMovements.length) : undefined,
            },
            {
              key: 'out',
              label: t('vehicles.movements.tabs.out'),
              count: movementsQuery.isSuccess ? formatCount(outMovementsCount) : undefined,
            },
            {
              key: 'returned',
              label: t('vehicles.movements.tabs.returned'),
              count: movementsQuery.isSuccess ? formatCount(returnedMovementsCount) : undefined,
            },
          ]}
        />
        <RegisterStats
          items={[
            {
              label: t('vehicles.movements.stats.out'),
              value: (
                <bdi dir="ltr" className="font-mono tabular-nums">
                  {fleetQuery.isSuccess ? formatCount(outVehiclesCount) : EMPTY_VALUE}
                </bdi>
              ),
            },
            {
              label: t('vehicles.movements.stats.available'),
              value: (
                <bdi dir="ltr" className="font-mono tabular-nums">
                  {fleetQuery.isSuccess ? formatCount(availableVehicles.length) : EMPTY_VALUE}
                </bdi>
              ),
            },
          ]}
        />
      </RegisterBar>

      <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface p-2.5">
        <div className="relative min-w-0 flex-1 basis-full sm:min-w-[14rem] sm:basis-auto">
          <Search
            className="pointer-events-none absolute inset-y-0 start-2.5 my-auto h-3.5 w-3.5 text-muted-foreground"
            aria-hidden
          />
          <label className="sr-only" htmlFor={searchId}>
            {t('vehicles.movements.search')}
          </label>
          <Input
            id={searchId}
            type="search"
            dir="auto"
            className="ps-8"
            placeholder={t('vehicles.movements.search')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        {vehicleIdFilter != null && (
          <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-primary-soft px-2.5 py-1 text-xs font-medium text-primary-text">
            <span>
              {t('vehicles.movements.filteredByVehicle')}{' '}
              <bdi dir="ltr" className="font-mono font-semibold">
                {filteredVehicle
                  ? filteredVehicle.plate_label || filteredVehicle.plate_number
                  : `#${vehicleIdFilter}`}
              </bdi>
            </span>
            <button
              type="button"
              onClick={() => setRawVehicleId(null)}
              aria-label={t('vehicles.movements.clearVehicleFilter')}
              className="rounded p-0.5 text-primary-text hover:bg-surface/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        )}

        <RefreshButton />
      </div>

      <RegisterSheet>
        {movementsQuery.isError ? (
          <div className="py-6">
            <EmptyState
              icon={ArrowLeftRight}
              message={t('common.loadError')}
              actionLabel={t('common.retry')}
              onAction={() => void movementsQuery.refetch()}
            />
          </div>
        ) : movementsQuery.isLoading ? (
          <div role="status">
            <span className="sr-only">{t('common.loading')}</span>
            {Array.from({ length: 5 }).map((_, index) => (
              <SkeletonRow key={index} cols={6} />
            ))}
          </div>
        ) : visibleMovements.length === 0 ? (
          <EmptyState
            icon={ArrowLeftRight}
            message={t('vehicles.movements.empty')}
            description={
              statusFilter === 'out'
                ? t('vehicles.movements.emptyOutDesc')
                : t('vehicles.movements.emptyDesc')
            }
          />
        ) : isMobile ? (
          <div className="flex flex-col gap-2.5 p-2.5">
            {visibleMovements.map((movement) => (
              <MovementCard
                key={movement.id}
                movement={movement}
                canEdit={canEdit}
                onReturn={() => handleRowReturn(movement)}
                onInspect={() => setDetailTarget(movement)}
              />
            ))}
          </div>
        ) : (
          <div className="w-full overflow-x-auto">
            <table className="w-full min-w-[920px] text-sm">
              <caption className="sr-only">{t('vehicles.movements.title')}</caption>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('vehicles.movements.columns.status')}</TableHead>
                  <TableHead>{t('vehicles.plate')}</TableHead>
                  <TableHead>{t('vehicles.movements.columns.employee')}</TableHead>
                  <TableHead>{t('vehicles.movements.columns.checkout')}</TableHead>
                  <TableHead>{t('vehicles.movements.columns.returnAssessment')}</TableHead>
                  <TableHead className="text-end">{t('vehicles.action')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleMovements.map((movement) => (
                  <MovementRow
                    key={movement.id}
                    movement={movement}
                    canEdit={canEdit}
                    onReturn={() => handleRowReturn(movement)}
                    onInspect={() => setDetailTarget(movement)}
                  />
                ))}
              </TableBody>
            </table>
          </div>
        )}
      </RegisterSheet>

      {canEdit && checkoutTarget && (
        <CheckOutDialog
          open
          key={`checkout-${checkoutTarget.id}`}
          vehicle={checkoutTarget}
          siteLabel={checkoutSiteLabel}
          liveAvailabilityStatus={liveCheckoutVehicle?.availability_status ?? null}
          liveMissing={fleetQuery.isSuccess && !liveCheckoutVehicle}
          returnFocusRef={plateInputRef}
          onCheckedOut={handleHandoverSaved}
          onOpenChange={(open) => {
            if (!open) setCheckoutTarget(null)
          }}
        />
      )}

      {canEdit && returnTarget && (
        <ReturnVehicleDialog
          open
          key={`return-${returnTarget.movementId}`}
          movementId={returnTarget.movementId}
          movement={returnTarget.movement ?? null}
          vehicle={returnTarget.vehicle ?? null}
          returnFocusRef={plateInputRef}
          onReturned={handleHandoverSaved}
          onStartAccidentReport={handleStartAccidentReport}
          onOpenChange={(open) => {
            if (!open) setReturnTarget(null)
          }}
        />
      )}

      {detailTarget && (
        <MovementDetailDialog
          open
          key={`detail-${detailTarget.id}`}
          movement={detailTarget}
          canEdit={canEdit}
          onStartReturn={(target) => handleRowReturn(target)}
          onStartAccidentReport={canEdit ? handleStartAccidentReport : undefined}
          onOpenChange={(open) => {
            if (!open) setDetailTarget(null)
          }}
        />
      )}

      {canEdit && accidentDraftMovement && (
        <AccidentDialog
          open
          key={`accident-from-movement-${accidentDraftMovement.id}`}
          sourceMovement={accidentDraftMovement}
          onOpenChange={(open) => {
            if (!open) setAccidentDraftMovement(null)
          }}
        />
      )}
    </ServicePage>
  )
}

function CheckoutFuelLine({ movement }: { movement: VehicleMovementRead }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span className="mt-0.5 text-[0.68rem] text-muted-foreground">
      {t('vehicles.movements.fuelOutShort')}:{' '}
      {movement.checkout_fuel_level ? (
        <span className="font-medium text-foreground">
          {t(`vehicles.movements.fuel.${movement.checkout_fuel_level}`)}
        </span>
      ) : (
        <span>{t('vehicles.movements.notRecorded')}</span>
      )}
    </span>
  )
}

function AssessmentPills({ movement }: { movement: VehicleMovementRead }): React.JSX.Element {
  const { t } = useTranslation()
  const zonesCount = movement.damage_zones?.length ?? 0
  const photosCount = movement.damage_photos?.length ?? 0
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1">
      <Badge tone="neutral" className="text-[0.66rem]">
        {t('vehicles.movements.fuelReturnShort')}:{' '}
        {movement.fuel_level
          ? t(`vehicles.movements.fuel.${movement.fuel_level}`)
          : t('vehicles.movements.notRecorded')}
      </Badge>
      {movement.cleanliness && (
        <Badge tone={cleanlinessTone(movement.cleanliness)} className="text-[0.66rem]">
          {t(`vehicles.movements.cleanliness.${movement.cleanliness}`)}
        </Badge>
      )}
      {movement.condition_status && (
        <Badge tone={conditionTone(movement.condition_status)} className="gap-1 text-[0.66rem]">
          {movement.condition_status === 'damaged' ? (
            <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
          ) : (
            <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden />
          )}
          {movement.condition_status === 'damaged'
            ? t('vehicles.movements.damagedZonesCount', { count: zonesCount })
            : t('vehicles.movements.condition.no_damage')}
        </Badge>
      )}
      {photosCount > 0 && (
        <Badge tone="neutral" className="gap-1 text-[0.66rem]">
          <Camera className="h-3 w-3 shrink-0" aria-hidden />
          {t('vehicles.movements.photos.countBadge', {
            count: photosCount,
            formattedCount: formatCount(photosCount),
          })}
        </Badge>
      )}
      {movement.accident_id != null && (
        <Badge tone="info" className="gap-1 text-[0.66rem]">
          <FileCheck2 className="h-3 w-3 shrink-0" aria-hidden />
          {t('vehicles.movements.linkedAccidentShort', {
            id: formatCount(movement.accident_id),
          })}
        </Badge>
      )}
    </div>
  )
}

function MovementRow({
  movement,
  canEdit,
  onReturn,
  onInspect,
}: {
  movement: VehicleMovementRead
  canEdit: boolean
  onReturn: () => void
  onInspect: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const driver = employeeLabel(movement, lang, movement.employee_id)
  const canReturnNow = canEdit && movement.status === 'out' && !movement.vehicle_archived

  return (
    <TableRow>
      <TableCell>
        <VehicleStatusBadge family="movement" status={movement.status} />
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-start gap-1">
          <Link
            to={`/vehicles/${movement.vehicle_id}?tab=movements`}
            className="inline-flex items-center gap-2 rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlateChip plate={movement.vehicle_plate_label} size="sm" />
          </Link>
          <span className="text-xs text-muted-foreground" dir="auto">
            {localized(movement.vehicle_type_ar, movement.vehicle_type_en, lang)}
          </span>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-col">
          <strong className="text-xs font-semibold text-foreground" dir="auto">
            {driver}
          </strong>
          <small className="font-mono text-[0.68rem] text-muted-foreground">
            <bdi dir="ltr">{movement.employee_id}</bdi>
          </small>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex flex-col text-xs">
          <span className="font-mono font-medium tabular-nums text-foreground">
            <bdi dir="ltr">{formatMovementDateTime(movement.checked_out_at, lang)}</bdi>
          </span>
          <span className="font-mono text-[0.7rem] tabular-nums text-muted-foreground">
            <bdi dir="ltr">{formatCount(movement.checkout_odometer_km)}</bdi> {t('vehicles.km')}
          </span>
          <CheckoutFuelLine movement={movement} />
        </div>
      </TableCell>
      <TableCell>
        {movement.status === 'returned' ? (
          <div className="flex flex-col text-xs">
            <span className="font-mono font-medium tabular-nums text-foreground">
              <bdi dir="ltr">{formatMovementDateTime(movement.returned_at, lang)}</bdi>
            </span>
            <span className="font-mono text-[0.7rem] tabular-nums text-muted-foreground">
              <bdi dir="ltr">
                {movement.return_odometer_km != null
                  ? formatCount(movement.return_odometer_km)
                  : EMPTY_VALUE}
              </bdi>{' '}
              {t('vehicles.km')}
              {movement.distance_km != null && (
                <>
                  {' · +'}
                  <bdi dir="ltr" className="font-semibold text-primary-text">
                    {formatCount(movement.distance_km)}
                  </bdi>{' '}
                  {t('vehicles.km')}
                </>
              )}
            </span>
            <AssessmentPills movement={movement} />
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">{EMPTY_VALUE}</span>
        )}
      </TableCell>
      <TableCell className="text-end">
        {canReturnNow ? (
          <Button
            type="button"
            size="sm"
            onClick={onReturn}
            aria-label={`${t('vehicles.movements.recordReturn')} · ${movement.vehicle_plate_label}`}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            {t('vehicles.movements.recordReturn')}
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onInspect}
            aria-label={`${t('vehicles.movements.viewRecord')} · ${movement.vehicle_plate_label}`}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden />
            {t('vehicles.movements.viewRecord')}
          </Button>
        )}
      </TableCell>
    </TableRow>
  )
}

function MovementCard({
  movement,
  canEdit,
  onReturn,
  onInspect,
}: {
  movement: VehicleMovementRead
  canEdit: boolean
  onReturn: () => void
  onInspect: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const driver = employeeLabel(movement, lang, movement.employee_id)
  const canReturnNow = canEdit && movement.status === 'out' && !movement.vehicle_archived

  return (
    <article className="rounded-xl border border-border bg-surface-raised p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <Link
            to={`/vehicles/${movement.vehicle_id}?tab=movements`}
            className="inline-flex items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PlateChip plate={movement.vehicle_plate_label} size="sm" />
          </Link>
          <p className="mt-1 text-xs font-semibold text-foreground" dir="auto">
            {localized(movement.vehicle_type_ar, movement.vehicle_type_en, lang)}
          </p>
          <p className="text-xs text-muted-foreground">
            <span dir="auto">{driver}</span>{' '}
            <bdi dir="ltr" className="font-mono">
              ({movement.employee_id})
            </bdi>
          </p>
        </div>
        <VehicleStatusBadge family="movement" status={movement.status} />
      </div>

      <dl className="my-2.5 grid grid-cols-2 gap-2 border-y border-hairline py-2 text-xs">
        <div>
          <dt className="text-[0.65rem] text-muted-foreground">
            {t('vehicles.movements.checkedOutAt')}
          </dt>
          <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
            <bdi dir="ltr">{formatMovementDateTime(movement.checked_out_at, lang)}</bdi>
          </dd>
          <dd className="font-mono text-[0.68rem] tabular-nums text-muted-foreground">
            <bdi dir="ltr">{formatCount(movement.checkout_odometer_km)}</bdi> {t('vehicles.km')}
          </dd>
          <dd>
            <CheckoutFuelLine movement={movement} />
          </dd>
        </div>
        <div>
          <dt className="text-[0.65rem] text-muted-foreground">
            {t('vehicles.movements.returnedAt')}
          </dt>
          {movement.status === 'returned' ? (
            <>
              <dd className="mt-0.5 font-mono font-medium tabular-nums text-foreground">
                <bdi dir="ltr">{formatMovementDateTime(movement.returned_at, lang)}</bdi>
              </dd>
              <dd className="font-mono text-[0.68rem] tabular-nums text-muted-foreground">
                <bdi dir="ltr">
                  {movement.return_odometer_km != null
                    ? formatCount(movement.return_odometer_km)
                    : EMPTY_VALUE}
                </bdi>{' '}
                {t('vehicles.km')}
                {movement.distance_km != null && (
                  <>
                    {' · +'}
                    <bdi dir="ltr" className="font-semibold text-primary-text">
                      {formatCount(movement.distance_km)}
                    </bdi>{' '}
                    {t('vehicles.km')}
                  </>
                )}
              </dd>
            </>
          ) : (
            <dd className="mt-0.5 text-muted-foreground">{EMPTY_VALUE}</dd>
          )}
        </div>
      </dl>

      {movement.status === 'returned' && (
        <div className="mb-2.5">
          <AssessmentPills movement={movement} />
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        {canReturnNow ? (
          <Button
            type="button"
            size="sm"
            className="pointer-coarse:min-h-[44px]"
            onClick={onReturn}
            aria-label={`${t('vehicles.movements.recordReturn')} · ${movement.vehicle_plate_label}`}
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden />
            {t('vehicles.movements.recordReturn')}
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="pointer-coarse:min-h-[44px]"
            onClick={onInspect}
            aria-label={`${t('vehicles.movements.viewRecord')} · ${movement.vehicle_plate_label}`}
          >
            <Eye className="h-3.5 w-3.5" aria-hidden />
            {t('vehicles.movements.viewRecord')}
          </Button>
        )}
      </div>
    </article>
  )
}
