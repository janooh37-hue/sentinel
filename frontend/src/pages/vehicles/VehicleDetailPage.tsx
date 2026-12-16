/**
 * Vehicle file — `/vehicles/:id`.
 *
 * The navy band identifies the vehicle, the request counter starts its work,
 * and the photo and facts precede six counted registers. The active register
 * lives in the URL (`?tab=accidents`), so links and reloads keep their place.
 *
 * The vehicle response holds the registers, while maintenance requests and the
 * contractor setting use their shared queries. The operating-site name comes
 * from the cached sites list.
 *
 * Ownership of writes: every dialog (Renew, Fine, Accident, Maintenance) and
 * the accident ledger own their own mutation, toast and invalidation — this
 * page only decides which request is open. Record, payment and file actions
 * invalidate the hub, fleet and affected registers with the vehicle file.
 *
 * Capability gating: `vehicles.view` is enforced by the route. Renew, Add fine,
 * Generate letter, New report, Add maintenance and the photo upload need
 * `vehicles.edit`; every delete needs `vehicles.delete` and a confirmation. A
 * viewer is never shown a control the API would refuse.
 */

import { startTransition, useCallback, useEffect, useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ArrowLeftRight,
  Camera,
  Car,
  CheckCircle2,
  Eye,
  FileCheck2,
  FileText,
  History,
  Image as ImageIcon,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Star,
  Trash2,
  Upload,
  Wrench,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { FileTypeIcon } from '@/components/ledger/FileTypeIcon'
import { RefreshButton } from '@/components/refresh/RefreshButton'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DocumentViewerDialog } from '@/components/ui/document-viewer-dialog'
import type { DocViewerItem } from '@/components/ui/document-viewer-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { FileUploadZone } from '@/components/ui/file-upload-zone'
import { Skeleton } from '@/components/ui/skeleton'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ApiError, api } from '@/lib/api'
import type {
  VehicleCertificateUpdate,
  VehicleFileRead,
  VehicleFineRead,
  VehicleMaintenanceRead,
  VehicleMaintenanceRequestRead,
  VehicleMovementRead,
  VehicleRead,
} from '@/lib/api'
import { toBase64Url } from '@/lib/pdf'
import { isolateBidi } from '@/lib/useCapabilityCatalog'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'
import { useUrlOverlay } from '@/lib/urlState'
import { localized } from '@/lib/language'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { VehicleRecordLink } from './components/VehicleRecordLink'

import {
  DOCUMENT_ACCEPT,
  EMPTY_VALUE,
  IMAGE_ACCEPT,
  VEHICLE_QUERY_KEYS,
  cleanlinessTone,
  conditionTone,
  employeeLabel,
  fileLabel,
  formatCount,
  formatDateTime,
  formatIsoDate,
  formatMovementDateTime,
  invalidateVehicleQueries,
  plateLabel,
  vehicleErrorMessage,
} from './vehicleUtils'
import type { Translate } from './vehicleUtils'
import { AccidentLedger } from './components/AccidentCard'
import { AccidentDialog } from './components/AccidentDialog'
import { CheckOutDialog } from './components/CheckOutDialog'
import { FineActions, type FineActionCallbacks } from './components/FineActions'
import { AedAmount, FineAmount } from './components/FineAmount'
import { FineDialog } from './components/FineDialog'
import { FinePaymentDialog, type FinePaymentMode } from './components/FinePaymentDialog'
import { MaintenanceDialog } from './components/MaintenanceDialog'
import { MaintenanceRequestDialog } from './components/MaintenanceRequestDialog'
import { MovementDetailDialog } from './components/MovementDetailDialog'
import { PlateChip } from './components/PlateChip'
import { ReturnVehicleDialog } from './components/ReturnVehicleDialog'
import { RegisterTabs, ServicePage } from './components/ServiceLayout'
import { BAND_BUTTON, SERVICE_LIFT } from './components/serviceStyles'
import { RenewLicenseDialog } from './components/RenewLicenseDialog'
import { VehicleFileThumb } from './components/VehicleFileViewer'
import { VehicleStatusBadge } from './components/VehicleStatusBadge'
import { VehiclePhotoPicker } from './components/VehiclePhotoPicker'

/** The registers, in the order they are worked. `fines` is the default and is
 *  therefore the one state the URL does not spell out. */
const TABS = ['fines', 'movements', 'renewals', 'accidents', 'maintenance', 'photos', 'certificates'] as const
type VehicleTab = (typeof TABS)[number]

const TAB_LABELS: Record<VehicleTab, string> = {
  fines: 'vehicles.tabFines',
  movements: 'vehicles.movements.tabMovements',
  renewals: 'vehicles.tabRenewals',
  accidents: 'vehicles.tabAccidents',
  maintenance: 'vehicles.tabMaintenance',
  photos: 'vehicles.tabPhotos',
  certificates: 'vehicles.tabCertificates',
}

/** One archived license period (`VehicleRead.renewals[]`). */
type Renewal = NonNullable<VehicleRead['renewals']>[number]

/** Which fine the dialog is about: a new one, or an existing row to edit. */
type FineTarget = { mode: 'add' } | { mode: 'edit'; fine: VehicleFineRead }

function tabFromSearch(params: URLSearchParams): VehicleTab {
  const value = params.get('tab') ?? ''
  return TABS.includes(value as VehicleTab) ? (value as VehicleTab) : 'fines'
}

export function VehicleDetailPage(): React.JSX.Element {
  const { id } = useParams<{ id: string }>()
  // A non-numeric path segment can never be a vehicle: no request is made and
  // the page answers "no matching vehicles" straight away.
  const vehicleId = id && /^\d+$/.test(id) ? Number(id) : null
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = tabFromSearch(searchParams)
  const navigate = useNavigate()

  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const queryClient = useQueryClient()
  const { has, isLoading: capabilityLoading } = useCapabilities()
  const canEdit = has('vehicles.edit')
  const canDelete = has('vehicles.delete')
  const isMobile = useIsMobile()
  const actionOverlay = useUrlOverlay('action', ['fine', 'mode', 'request'])
  const action = actionOverlay.value
  const linkedFineId = searchParams.get('fine')
  const linkedRequestId = searchParams.get('request')
  const paymentMode: FinePaymentMode = searchParams.get('mode') === 'receipt' ? 'receipt' : 'payment'

  const [fineToDelete, setFineToDelete] = useState<VehicleFineRead | null>(null)
  const [recordToDelete, setRecordToDelete] = useState<VehicleMaintenanceRead | null>(null)
  const [photoToDelete, setPhotoToDelete] = useState<VehicleFileRead | null>(null)
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false)
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false)
  const [fineArchiveTarget, setFineArchiveTarget] = useState<VehicleFineRead | null>(null)
  const [showArchivedFines, setShowArchivedFines] = useState(false)
  const [detailMovement, setDetailMovement] = useState<VehicleMovementRead | null>(null)
  const [accidentDraftMovement, setAccidentDraftMovement] =
    useState<VehicleMovementRead | null>(null)
  const [handover, setHandover] = useState<
    | { action: 'checkout'; vehicleId: number }
    | { action: 'return'; vehicleId: number; movementId: number }
    | null
  >(null)
  const rawAccidentParam = searchParams.get('accident')
  const highlightedAccidentId =
    rawAccidentParam && /^\d+$/.test(rawAccidentParam) ? Number(rawAccidentParam) : null

  const handleViewAccident = useCallback(
    (accidentId: number) => {
      setDetailMovement(null)
      setAccidentDraftMovement(null)
      setSearchParams(
        (previous) => {
          const next = new URLSearchParams(previous)
          next.set('tab', 'accidents')
          next.set('accident', String(accidentId))
          next.delete('action')
          return next
        },
        { replace: false },
      )
    },
    [setSearchParams],
  )

  const handleStartAccidentFromMovement = useCallback(
    (movement: VehicleMovementRead) => {
      setDetailMovement(null)
      actionOverlay.close()
      setAccidentDraftMovement(movement)
    },
    [actionOverlay],
  )

  const vehicleQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.detail(vehicleId ?? 0),
    queryFn: () => api.getVehicle(vehicleId as number),
    enabled: vehicleId != null,
  })
  // Only the site name is missing from the vehicle response; the list is small,
  // shared with the hub and the dialogs, and rarely changes.
  const sitesQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.sites,
    queryFn: () => api.listVehicleSites(),
    enabled: vehicleId != null,
    staleTime: 60_000,
  })
  const requestsQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.maintenanceRequests(vehicleId ?? 0),
    queryFn: () => api.listVehicleMaintenanceRequests(vehicleId as number),
    enabled: vehicleId != null && (tab === 'maintenance' || action === 'maintenance'),
  })
  const summaryQuery = useQuery({
    queryKey: VEHICLE_QUERY_KEYS.summary,
    queryFn: () => api.vehiclesSummary(),
    enabled: vehicleId != null && canEdit,
  })
  const maintenanceRequest = requestsQuery.data?.find(
    (request) => String(request.id) === linkedRequestId && request.status === 'open',
  ) ?? null

  const selectTab = useCallback(
    (next: VehicleTab) => {
      setSearchParams(
        (previous) => {
          const params = new URLSearchParams(previous)
          if (next === 'fines') params.delete('tab')
          else params.set('tab', next)
          return params
        },
        // Switching register is not a navigation step: Back returns to whatever
        // brought the operator here, not to the previous chip.
        { replace: true },
      )
    },
    [setSearchParams],
  )

  const deleteFine = useMutation({
    mutationFn: (target: { vehicleId: number; fineId: number; version: string }) =>
      api.deleteVehicleFine(target.vehicleId, target.fineId, target.version),
    onSuccess: (_updated, target) => {
      invalidateVehicleQueries(queryClient, {
        vehicleId: target.vehicleId,
        registers: ['fines'],
      })
      toast.success(t('vehicles.fineDeleted'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const markFineUnpaid = useMutation({
    mutationFn: (target: { vehicleId: number; fineId: number; version: string }) =>
      api.updateVehicleFine(target.vehicleId, target.fineId, { payment_status: 'unpaid' }, target.version),
    onSuccess: (_updated, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId, registers: ['fines'] })
      toast.success(t('vehicles.fines.classified'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const archiveFine = useMutation({
    mutationFn: (target: { vehicleId: number; id: number; version: string }) =>
      api.archiveVehicleFines([{ id: target.id, version: target.version }]),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId, registers: ['fines'] })
      toast.success(t('vehicles.fines.archived', { count: 1 }))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const restoreFine = useMutation({
    mutationFn: (target: { vehicleId: number; id: number; version: string }) =>
      api.restoreVehicleFines([{ id: target.id, version: target.version }]),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId, registers: ['fines'] })
      toast.success(t('vehicles.fines.restored', { count: 1 }))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const deleteMaintenance = useMutation({
    mutationFn: (target: { vehicleId: number; maintenanceId: number }) =>
      api.deleteVehicleMaintenance(target.vehicleId, target.maintenanceId),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, {
        vehicleId: target.vehicleId,
        registers: ['maintenance'],
      })
      toast.success(t('common.deletedToast'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const uploadPhoto = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading')),
    mutationFn: (target: { vehicleId: number; file: File }) =>
      // Both halves of the label are written now, so the tile reads correctly
      // in the other language too without a second request.
      api.uploadVehicleFile(target.vehicleId, 'gallery', target.file, {
        label_ar: t('vehicles.newPhoto', { lng: 'ar' }),
        label_en: t('vehicles.newPhoto', { lng: 'en' }),
      }),
    onSuccess: (_file, target, toastId) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
      toast.success(t('common.savedToast'), { id: toastId, description: target.file.name })
    },
    onError: (err, target, toastId) =>
      toast.error(t('common.toastState.error'), {
        id: toastId,
        description: `${target.file.name}: ${vehicleErrorMessage(err)}`,
      }),
  })

  const saveMainPhoto = useMutation({
    mutationFn: (target: { vehicleId: number; photoAssetId: number | null }) =>
      api.updateVehicle(target.vehicleId, { photo_asset_id: target.photoAssetId }),
    onSuccess: (_updated, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
      toast.success(t('common.updatedToast'))
    },
  })

  const promoteGalleryPhoto = useMutation({
    mutationFn: async (target: { vehicleId: number; fileId: number }) => {
      const asset = await api.promoteVehiclePhoto(target.vehicleId, target.fileId)
      return api.updateVehicle(target.vehicleId, { photo_asset_id: asset.id })
    },
    onSuccess: (_updated, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
      toast.success(t('common.updatedToast'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const replaceLicenseFile = useMutation({
    mutationFn: async (target: { vehicleId: number; file: File }) => {
      const uploaded = await api.uploadVehicleFile(target.vehicleId, 'license', target.file, {
        label_ar: t('vehicles.licenseScan', { lng: 'ar' }),
        label_en: t('vehicles.licenseScan', { lng: 'en' }),
      })
      return api.updateVehicle(target.vehicleId, { license_file_id: uploaded.id })
    },
    onSuccess: (_updated, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
      toast.success(t('common.updatedToast'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const deletePhoto = useMutation({
    mutationFn: (target: { vehicleId: number; fileId: number }) =>
      api.deleteVehicleFile(target.vehicleId, target.fileId),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
      toast.success(t('common.deletedToast'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const archiveVehicle = useMutation({
    mutationFn: (target: number) => api.archiveVehicle(target),
    onSuccess: () => {
      invalidateVehicleQueries(queryClient, { registers: ['sites'] })
      toast.success(t('vehicles.vehicleArchived'))
      navigate('/vehicles')
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const restoreVehicle = useMutation({
    mutationFn: (target: number) => api.restoreVehicle(target),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target, registers: ['sites'] })
      toast.success(t('vehicles.vehicleRestored'))
    },
    onError: (err) => toast.error(vehicleErrorMessage(err)),
  })

  const vehicle = vehicleQuery.data
  const notFound =
    vehicleId == null ||
    (vehicleQuery.error instanceof ApiError && vehicleQuery.error.status === 404)
  const plate = vehicle ? vehicle.plate_label || plateLabel(vehicle) : null
  const archived = Boolean(vehicle?.archived_at)
  // Editing/renewal/child-mutation/file-mutation controls all fold through
  // these two — a single choke point rather than re-checking `archived` at
  // every panel, matching the backend's active-vehicle write guard.
  const canMutate = canEdit && !archived
  const canDeleteMutate = canDelete && !archived
  const fines = vehicle?.fines ?? []
  const movements = vehicle?.movements ?? []
  const activeMovement = movements.find((item) => item.status === 'out') ?? null
  const activeMovementId = activeMovement?.id ?? vehicle?.active_movement_id ?? null
  // Resolve the handover once, whether opened by URL or by button. A fleet
  // refresh must not discard a checkout conflict or a return's photo retries.
  const session = handover?.action === action && handover.vehicleId === vehicleId ? handover : null
  if (!session) {
    if (canMutate && vehicle && action === 'checkout' && activeMovementId == null) {
      setHandover({ action, vehicleId: vehicle.id })
    } else if (canMutate && vehicle && action === 'return' && activeMovementId != null) {
      setHandover({ action, vehicleId: vehicle.id, movementId: activeMovementId })
    } else if (handover) {
      setHandover(null)
    }
  }
  const effectiveReturnId = session?.action === 'return' ? session.movementId : null
  // Back changes the history entry before React unmounts the old dialog.
  // A late save must not pop the new entry as well.
  const handoverEntry = useLocation().key
  function handleHandoverOpenChange(open: boolean) {
    if (!open && (window.history.state?.key ?? 'default') === handoverEntry) actionOverlay.close()
  }
  function openReturn(movementId: number) {
    if (!vehicle) return
    startTransition(() => {
      setHandover({ action: 'return', vehicleId: vehicle.id, movementId })
      actionOverlay.open('return')
    })
  }
  const renewals = vehicle?.renewals ?? []
  const actionFine = linkedFineId == null
    ? null
    : fines.find((fine) => String(fine.id) === linkedFineId) ?? null
  const fineTarget: FineTarget | null =
    action === 'fine'
      ? actionFine
        ? { mode: 'edit', fine: actionFine }
        : { mode: 'add' }
      : null
  const paymentTarget =
    action === 'payment' && actionFine ? { fine: actionFine, mode: paymentMode } : null

  useEffect(() => {
    if (capabilityLoading || vehicleQuery.isLoading || !action) return
    const validAction = ['checkout', 'return', 'renew', 'fine', 'accident', 'maintenance', 'maintenance-request', 'photos', 'payment'].includes(action)
    if (
      !validAction ||
      !canMutate ||
      ((action === 'checkout' || action === 'return') && !session) ||
      (action === 'payment' && !actionFine) ||
      (action === 'fine' && linkedFineId != null && !actionFine) ||
      (action === 'maintenance' && linkedRequestId != null && requestsQuery.isSuccess && !maintenanceRequest) ||
      (action === 'maintenance-request' && summaryQuery.isSuccess && !summaryQuery.data.maintenance_contractor_id)
    ) {
      actionOverlay.close()
    }
  }, [
    action,
    actionFine,
    actionOverlay.close,
    canMutate,
    capabilityLoading,
    linkedFineId,
    linkedRequestId,
    session,
    maintenanceRequest,
    requestsQuery.isSuccess,
    summaryQuery.isSuccess,
    summaryQuery.data?.maintenance_contractor_id,
    vehicleQuery.isLoading,
  ])
  const accidents = vehicle?.accidents ?? []
  const maintenance = vehicle?.maintenance ?? []
  const lastMaintenance = maintenance.reduce<VehicleMaintenanceRead | null>(
    (last, record) => !last || record.date > last.date || (record.date === last.date && record.id > last.id) ? record : last,
    null,
  )
  const photos = vehicle?.photos ?? []
  const certificates = vehicle?.certificates ?? []
  const galleryCount =
    photos.length + (vehicle?.photo_url ? 1 : 0) + (vehicle?.license_url ? 1 : 0)

  async function uploadGalleryPhotos(files: readonly File[]): Promise<void> {
    if (!vehicle) return
    for (const file of files) {
      try {
        await uploadPhoto.mutateAsync({ vehicleId: vehicle.id, file })
      } catch {
        // `uploadPhoto.onError` identifies the failed file; keep processing the
        // rest of the operator's selection rather than discarding it.
      }
    }
  }
  const counts: Record<VehicleTab, number> = {
    fines: fines.length,
    movements: movements.length,
    renewals: renewals.length,
    accidents: accidents.length,
    maintenance: maintenance.length,
    photos: galleryCount,
    certificates: certificates.length,
  }

  const site = sitesQuery.data?.find((candidate) => candidate.id === vehicle?.site_id)
  const siteLabel = site
    ? localized(site.name_ar, site.name_en, lang)
    : sitesQuery.data && vehicle
      ? `#${vehicle.site_id}`
      : EMPTY_VALUE

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <ServicePage
        band={{
          back: { to: '/vehicles', label: t('vehicles.backHub') },
          title: vehicle ? <><PlateChip plate={plate ?? ''} size="lg" /><span dir="auto">{localized(vehicle.type_ar, vehicle.type_en, lang)}</span>{archived && <span className="rounded-full border border-primary-foreground/40 px-2 py-1 text-xs">{t('vehicles.archivedStatus')}</span>}</> : t('vehicles.vehicleDetail'),
          description: archived ? t('vehicles.archivedNotice') : vehicle ? <span dir="auto">{localized(vehicle.class_ar, vehicle.class_en, lang)} · {siteLabel}</span> : t('vehicles.detailDesc'),
          actions: <>
            {vehicle && canMutate && <>
              <Link to={`/vehicles/edit/${vehicle.id}`} className={BAND_BUTTON}><Pencil className="h-3.5 w-3.5" aria-hidden />{t('vehicles.editVehicle')}</Link>
              {fines.length > 0 ? <Link to={`/vehicles/${vehicle.id}/fines-letter`} className={BAND_BUTTON}><FileText className="h-3.5 w-3.5" aria-hidden />{t('vehicles.generateDocument')}</Link> : <button type="button" disabled title={t('vehicles.noFines')} className={BAND_BUTTON}><FileText className="h-3.5 w-3.5" aria-hidden />{t('vehicles.generateDocument')}</button>}
            </>}
            {vehicle && canDelete && <button type="button" className={BAND_BUTTON} onClick={() => archived ? setRestoreConfirmOpen(true) : setArchiveConfirmOpen(true)}>{t(archived ? 'vehicles.restoreVehicle' : 'vehicles.archiveVehicle')}</button>}
            <RefreshButton />
          </>,
        }}
        counter={vehicle && canMutate ? (
          <section aria-labelledby="vehicle-requests-title" className={cn('rounded-md border border-border bg-surface p-3 md:p-6', SERVICE_LIFT)}>
            <h2 id="vehicle-requests-title" className="mb-2.5 text-[1rem] font-bold text-primary-text md:mb-4 md:text-[1.3rem]">{t('vehicles.newForVehicle')}</h2>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(11.5rem,1fr))] sm:gap-3">
              {([
                activeMovementId != null
                  ? { action: 'return', art: 'vehicle-register', label: 'vehicles.movements.recordReturn' } as const
                  : { action: 'checkout', art: 'vehicle-register', label: 'vehicles.movements.checkOut' } as const,
                { action: 'accident', art: 'vehicle-accident', label: 'vehicles.newReport' },
                { action: 'maintenance', art: 'vehicle-maintenance', label: 'vehicles.addMaintenance' },
                ...(summaryQuery.data?.maintenance_contractor_id ? [{ action: 'maintenance-request', art: 'vehicle-maintenance', label: 'vehicles.requestMaintenance' } as const] : []),
                { action: 'fine', art: 'vehicle-fines', label: 'vehicles.addFine' },
                { action: 'renew', art: 'vehicle-licence-renewal', label: 'vehicles.renew' },
              ] as const).map((request) => (
                <button
                  key={request.action}
                  type="button"
                  onClick={() => {
                    if (request.action === 'return' && activeMovementId != null) {
                      openReturn(activeMovementId)
                      return
                    }
                    actionOverlay.open(request.action)
                  }}
                  className={cn(
                  'grid min-h-11 grid-cols-[auto_minmax(0,1fr)] items-center gap-2 rounded-md border px-2.5 py-1.5 text-start text-[0.78rem] font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none sm:min-h-[3.25rem] sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:gap-3 sm:px-3 sm:py-2 sm:text-sm [&:last-child:nth-child(odd)]:col-span-full sm:[&:last-child:nth-child(odd)]:col-span-1',
                  request.action === 'renew' && vehicle.expiry_status !== 'valid' ? 'border-primary bg-primary text-primary-foreground hover:bg-primary-hover' : 'border-border-strong bg-surface text-primary-text hover:border-primary hover:bg-primary-soft',
                )}>
                  <ServiceArtwork artwork={request.art} className="h-8 w-8 rounded-md bg-surface p-0.5" /><span>{t(request.label)}</span><Plus className="hidden h-4 w-4 sm:block" aria-hidden />
                </button>
              ))}
            </div>
          </section>
        ) : null}
      >
        {notFound ? (
          <NotFoundPage />
        ) : vehicleQuery.isError ? (
          <div className="rounded-xl border border-border bg-surface">
            <EmptyState
              icon={Car}
              message={t('common.loadError')}
              actionLabel={t('common.retry')}
              onAction={() => void vehicleQuery.refetch()}
            />
          </div>
        ) : !vehicle ? (
          <div className="flex flex-col gap-3">
            <div className="grid gap-3 rounded-xl border border-border bg-surface p-3.5 md:grid-cols-[240px_1fr]">
              <Skeleton className="h-[180px] w-full" />
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {Array.from({ length: 6 }).map((_, index) => (
                  <Skeleton key={index} className="h-10 w-full" />
                ))}
              </div>
            </div>
            <Skeleton className="h-9 w-72" />
            <Skeleton className="h-56 w-full" />
          </div>
        ) : (
          <>
            <OverviewPanel
              vehicle={vehicle}
              siteLabel={siteLabel}
              canEdit={canMutate}
              onEditPhoto={() => actionOverlay.open('photos')}
            />

            <RegisterTabs<VehicleTab>
              className="mt-4 md:mt-6"
              label={t('vehicles.vehicleDetail')}
              value={tab}
              onChange={selectTab}
              items={TABS.map((key) => ({ key, label: t(TAB_LABELS[key]), count: formatCount(counts[key]) }))}
            />

            <div className="mt-3">
              {tab === 'fines' && (
                <FinesPanel
                  vehicle={vehicle}
                  fines={fines}
                  canEdit={canMutate}
                  canDelete={canDeleteMutate}
                  isMobile={isMobile}
                  busy={deleteFine.isPending || restoreFine.isPending}
                  showArchived={showArchivedFines}
                  onToggleShowArchived={() => setShowArchivedFines((value) => !value)}
                  onEdit={(fine) => actionOverlay.open('fine', { fine: String(fine.id) })}
                  onDelete={setFineToDelete}
                  onRecordPayment={(fine) =>
                    actionOverlay.open('payment', { fine: String(fine.id) })
                  }
                  onAttachReceipt={(fine) =>
                    actionOverlay.open('payment', { fine: String(fine.id), mode: 'receipt' })
                  }
                  onMarkUnpaid={(fine) =>
                    markFineUnpaid.mutate({ vehicleId: fine.vehicle_id, fineId: fine.id, version: fine.version })
                  }
                  onArchive={setFineArchiveTarget}
                  onRestore={(fine) =>
                    restoreFine.mutate({ vehicleId: fine.vehicle_id, id: fine.id, version: fine.version })
                  }
                />
              )}
              {tab === 'movements' && (
                <MovementsPanel
                  vehicleId={vehicle.id}
                  movements={movements}
                  canMutate={canMutate}
                  isMobile={isMobile}
                  onReturn={openReturn}
                  onInspect={setDetailMovement}
                />
              )}
              {tab === 'renewals' && (
                <RenewalsPanel
                  vehicle={vehicle}
                  renewals={renewals}
                  canEdit={canMutate}
                  replacingLicense={replaceLicenseFile.isPending}
                  onReplaceLicense={(file) =>
                    replaceLicenseFile.mutate({ vehicleId: vehicle.id, file })
                  }
                />
              )}
              {tab === 'accidents' && (
                <AccidentsPanel
                  accidents={accidents}
                  readOnly={archived}
                  highlightedAccidentId={highlightedAccidentId}
                />
              )}
              {tab === 'maintenance' && (
                <div className="flex flex-col gap-3">
                  <MaintenanceRequestsPanel
                    requests={requestsQuery.data?.filter((request) => request.status === 'open') ?? []}
                    loading={requestsQuery.isLoading}
                    error={requestsQuery.isError}
                    onRetry={() => void requestsQuery.refetch()}
                    canEdit={canMutate}
                    contractorSet={Boolean(summaryQuery.data?.maintenance_contractor_id)}
                    settingsLoading={summaryQuery.isPending}
                    settingsError={summaryQuery.isError}
                    onRetrySettings={() => void summaryQuery.refetch()}
                    onComplete={(request) => actionOverlay.open('maintenance', { request: String(request.id) })}
                  />
                  <MaintenancePanel
                    records={maintenance}
                    canDelete={canDeleteMutate}
                    isMobile={isMobile}
                    busy={deleteMaintenance.isPending}
                    onDelete={setRecordToDelete}
                  />
                </div>
              )}
              {tab === 'photos' && (
                <PhotosPanel
                  vehicle={vehicle}
                  photos={photos}
                  count={galleryCount}
                  canEdit={canMutate}
                  canDelete={canDeleteMutate}
                  uploading={uploadPhoto.isPending}
                  deleting={deletePhoto.isPending}
                  settingMain={promoteGalleryPhoto.isPending}
                  onUpload={uploadGalleryPhotos}
                  onSetMain={(photo) =>
                    promoteGalleryPhoto.mutate({ vehicleId: vehicle.id, fileId: photo.id })
                  }
                  onDelete={setPhotoToDelete}
                />
              )}
              {tab === 'certificates' && (
                <CertificatesPanel
                  key={vehicle.id}
                  vehicleId={vehicle.id}
                  certificates={certificates}
                  canEdit={canMutate}
                  canDelete={canDeleteMutate}
                />
              )}
            </div>
          </>
        )}
      </ServicePage>

      {/* URL-backed non-destructive forms; destructive confirmations stay local. */}
      {vehicle && canMutate && (
        <>
          {session?.action === 'checkout' && (
            <CheckOutDialog
              open
              key={`checkout-${vehicle.id}`}
              vehicle={vehicle}
              siteLabel={siteLabel !== EMPTY_VALUE ? siteLabel : null}
              liveAvailabilityStatus={vehicle.availability_status ?? 'available'}
              onOpenChange={handleHandoverOpenChange}
            />
          )}
          {action === 'return' && effectiveReturnId != null && (
            <ReturnVehicleDialog
              open
              key={`return-${effectiveReturnId}`}
              movementId={effectiveReturnId}
              movement={activeMovement?.id === effectiveReturnId ? activeMovement : null}
              vehicle={vehicle}
              onStartAccidentReport={handleStartAccidentFromMovement}
              onOpenChange={handleHandoverOpenChange}
            />
          )}
          {action === 'renew' && (
            <RenewLicenseDialog
              open
              vehicle={vehicle}
              onOpenChange={(open) => {
                if (!open) actionOverlay.close()
              }}
            />
          )}
          {fineTarget && (
            <FineDialog
              open
              key={fineTarget.mode === 'edit' ? `fine-${fineTarget.fine.id}` : 'fine-new'}
              vehicle={vehicle}
              fine={fineTarget.mode === 'edit' ? fineTarget.fine : null}
              onOpenChange={(open) => {
                if (!open) actionOverlay.close()
              }}
            />
          )}
          {action === 'accident' && (
            <AccidentDialog
              open
              vehicle={vehicle}
              onOpenChange={(open) => {
                if (!open) actionOverlay.close()
              }}
            />
          )}
          {accidentDraftMovement && (
            <AccidentDialog
              open
              key={`accident-from-movement-${accidentDraftMovement.id}`}
              vehicle={vehicle}
              sourceMovement={accidentDraftMovement}
              onViewExistingAccident={(accidentId) => handleViewAccident(accidentId)}
              onOpenChange={(open) => {
                if (!open) setAccidentDraftMovement(null)
              }}
            />
          )}
          {action === 'maintenance-request' && summaryQuery.data?.maintenance_contractor_id && (
            <MaintenanceRequestDialog
              open
              vehicle={vehicle}
              lastMaintenance={lastMaintenance}
              onOpenChange={(open) => {
                if (!open) actionOverlay.close()
              }}
            />
          )}
          {action === 'maintenance' && (linkedRequestId == null || maintenanceRequest) && (
            <MaintenanceDialog
              open
              key={maintenanceRequest?.id ?? 'new'}
              request={maintenanceRequest}
              vehicle={vehicle}
              onOpenChange={(open) => {
                if (!open) actionOverlay.close()
              }}
            />
          )}
        </>
      )}

      {canMutate && paymentTarget && (
        <FinePaymentDialog
          open
          key={`fine-payment-${paymentTarget.fine.id}-${paymentTarget.mode}`}
          fine={paymentTarget.fine}
          mode={paymentTarget.mode}
          onOpenChange={(open) => {
            if (!open) actionOverlay.close()
          }}
        />
      )}

      {vehicle && canDeleteMutate && (
        <>
          <ConfirmDialog
            open={fineToDelete != null}
            onOpenChange={(open) => {
              if (!open) setFineToDelete(null)
            }}
            title={t('vehicles.delete')}
            description={t('vehicles.deleteConfirm')}
            confirmLabel={t('vehicles.delete')}
            destructive
            onConfirm={() => {
              if (fineToDelete) {
                deleteFine.mutate({
                  vehicleId: vehicle.id,
                  fineId: fineToDelete.id,
                  version: fineToDelete.version,
                })
              }
              setFineToDelete(null)
            }}
          />
          <ConfirmDialog
            open={fineArchiveTarget != null}
            onOpenChange={(open) => {
              if (!open) setFineArchiveTarget(null)
            }}
            title={t('vehicles.fines.archiveOne')}
            description={t('vehicles.fines.archiveOneConfirm')}
            confirmLabel={t('vehicles.fines.archive')}
            onConfirm={() => {
              if (fineArchiveTarget) {
                archiveFine.mutate({
                  vehicleId: fineArchiveTarget.vehicle_id,
                  id: fineArchiveTarget.id,
                  version: fineArchiveTarget.version,
                })
              }
              setFineArchiveTarget(null)
            }}
          />
          <ConfirmDialog
            open={recordToDelete != null}
            onOpenChange={(open) => {
              if (!open) setRecordToDelete(null)
            }}
            title={t('vehicles.delete')}
            description={t('vehicles.deleteConfirm')}
            confirmLabel={t('vehicles.delete')}
            destructive
            onConfirm={() => {
              if (recordToDelete) {
                deleteMaintenance.mutate({
                  vehicleId: vehicle.id,
                  maintenanceId: recordToDelete.id,
                })
              }
              setRecordToDelete(null)
            }}
          />
          <ConfirmDialog
            open={photoToDelete != null}
            onOpenChange={(open) => {
              if (!open) setPhotoToDelete(null)
            }}
            title={t('vehicles.delete')}
            description={t('vehicles.deleteConfirm')}
            confirmLabel={t('vehicles.delete')}
            destructive
            onConfirm={() => {
              if (photoToDelete) {
                deletePhoto.mutate({ vehicleId: vehicle.id, fileId: photoToDelete.id })
              }
              setPhotoToDelete(null)
            }}
          />
        </>
      )}
      {vehicle && canMutate && (
        <VehiclePhotoPicker
          open={action === 'photos'}
          onOpenChange={(open) => {
            if (!open) actionOverlay.close()
          }}
          currentAssetId={vehicle.photo_asset_id ?? null}
          currentPreviewUrl={vehicle.photo_url}
          onSave={(asset) =>
            saveMainPhoto.mutateAsync({
              vehicleId: vehicle.id,
              photoAssetId: asset?.id ?? null,
            }).then(() => undefined)
          }
        />
      )}
      {detailMovement && (
        <MovementDetailDialog
          open
          key={`detail-movement-${detailMovement.id}`}
          movement={detailMovement}
          canEdit={canMutate}
          onStartReturn={(target) => openReturn(target.id)}
          onStartAccidentReport={canMutate ? handleStartAccidentFromMovement : undefined}
          onViewAccident={handleViewAccident}
          onOpenChange={(open) => {
            if (!open) setDetailMovement(null)
          }}
        />
      )}
      {vehicle && canDelete && (
        <>
          <ConfirmDialog
            open={archiveConfirmOpen}
            onOpenChange={setArchiveConfirmOpen}
            title={t('vehicles.archiveConfirmTitle', { plate: isolateBidi(plate ?? '') })}
            description={t('vehicles.archiveConfirmDesc')}
            confirmLabel={t('vehicles.archiveVehicle')}
            destructive
            onConfirm={() => archiveVehicle.mutate(vehicle.id)}
          />
          <ConfirmDialog
            open={restoreConfirmOpen}
            onOpenChange={setRestoreConfirmOpen}
            title={t('vehicles.restoreConfirmTitle', { plate: isolateBidi(plate ?? '') })}
            description={t('vehicles.restoreConfirmDesc')}
            confirmLabel={t('vehicles.restoreVehicle')}
            onConfirm={() => restoreVehicle.mutate(vehicle.id)}
          />
        </>
      )}
    </div>
  )
}

// ── Shared page furniture ───────────────────────────────────────────────────

function Panel({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <section className={cn('overflow-hidden rounded-b-md border border-t-2 border-border border-t-primary bg-surface', className)}>
      {children}
    </section>
  )
}

function PanelHeader({
  title,
  subtitle,
  actions,
}: {
  title: string
  subtitle?: React.ReactNode
  actions?: React.ReactNode
}): React.JSX.Element {
  return (
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-2.5">
      <div className="min-w-0">
        <h2 className="text-[0.88rem] font-semibold tracking-tight text-foreground">{title}</h2>
        {subtitle != null && (
          <p className="mt-0.5 text-[0.7rem] text-muted-foreground">{subtitle}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}

/** A digit run (plate, code, date, VIN) kept left-to-right inside Arabic. */
function Mono({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <bdi dir="ltr" className="font-mono tabular-nums">
      {children}
    </bdi>
  )
}

function InfoItem({
  label,
  children,
  className,
}: {
  label: string
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <div className={cn('min-w-0', className)}>
      <dt className="text-[0.63rem] uppercase tracking-[0.06em] text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-[0.78rem] font-medium text-foreground">{children}</dd>
    </div>
  )
}

/**
 * An attachment the API exposes as a bare URL: the main photo, the current
 * license scan, an archived renewal scan, a maintenance receipt. `VehicleRead`
 * carries no media type for those (only `photos[]` are full `VehicleFileRead`
 * rows), so the tile renders the file as an image and, when the browser cannot
 * decode it, switches to the PDF viewer — `.pdf` is the only non-image type
 * `vehicle_service` accepts for a license or a receipt. PDFs are read through
 * `?encoding=base64`, which the WebView2/IDM handler cannot hijack.
 */
function UrlFileTile({
  url,
  viewerUrl = url,
  label,
  className,
  imageClassName,
  showLabel = false,
}: {
  url: string
  viewerUrl?: string
  label: string
  className?: string
  imageClassName?: string
  showLabel?: boolean
}): React.JSX.Element {
  const [isPdf, setIsPdf] = useState(false)
  const [open, setOpen] = useState(false)
  const item: DocViewerItem = isPdf
    ? { name: label, kind: 'pdf', pdfBase64Url: toBase64Url(url), openUrl: url, downloadUrl: url }
    : { name: label, kind: 'image', imageUrl: viewerUrl, openUrl: viewerUrl, downloadUrl: viewerUrl }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={label}
        title={label}
        className={cn(
          'flex flex-col items-stretch overflow-hidden rounded-lg border border-border bg-surface-raised',
          'transition-colors hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background',
          'motion-reduce:transition-none',
          className ?? 'h-[38px] w-[54px]',
        )}
      >
        {isPdf ? (
          <span className="flex min-h-0 w-full flex-1 items-center justify-center p-1.5">
            <FileTypeIcon kind="pdf" size={22} />
          </span>
        ) : (
          <img
            src={url}
            alt=""
            loading="lazy"
            onError={() => setIsPdf(true)}
            className={cn('min-h-0 w-full flex-1 object-cover', imageClassName)}
          />
        )}
        {showLabel && (
          <span
            className="truncate border-t border-hairline px-2 py-1 text-[0.66rem] text-muted-foreground"
            dir="auto"
          >
            {label}
          </span>
        )}
      </button>
      {open && <DocumentViewerDialog items={[item]} onClose={() => setOpen(false)} />}
    </>
  )
}

/** The same box as `UrlFileTile`, for a record that carries no file yet. */
function MissingFileTile({
  icon: Icon,
  label,
  className,
}: {
  icon: LucideIcon
  label: string
  className?: string
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'grid place-items-center rounded-lg border border-dashed border-border bg-surface-raised',
        className ?? 'h-[38px] w-[54px]',
      )}
    >
      <span className="flex flex-col items-center gap-1 p-2 text-center text-[0.64rem] text-muted-foreground">
        <Icon className="h-4 w-4 text-faint" strokeWidth={1.6} aria-hidden />
        {label}
      </span>
    </span>
  )
}

// ── Overview ────────────────────────────────────────────────────────────────

function OverviewPanel({
  vehicle,
  siteLabel,
  canEdit,
  onEditPhoto,
}: {
  vehicle: VehicleRead
  siteLabel: string
  canEdit: boolean
  onEditPhoto: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language

  return (
    <Panel className="md:grid md:grid-cols-[240px_1fr]">
      <div className="flex min-h-[170px] flex-col md:min-h-[228px]">
        {vehicle.photo_url ? (
          <UrlFileTile
            url={vehicle.photo_url}
            viewerUrl={vehicle.photo_full_url ?? vehicle.photo_url}
            label={t('vehicles.mainPhoto')}
            className="min-h-[170px] w-full flex-1 rounded-none border-0"
            imageClassName="object-contain"
          />
        ) : (
          <MissingFileTile
            icon={Car}
            label={t('vehicles.mainPhoto')}
            className="min-h-[170px] w-full flex-1 rounded-none border-0"
          />
        )}
        {canEdit && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="m-2"
            onClick={onEditPhoto}
          >
            <Pencil className="h-3.5 w-3.5" aria-hidden />
            {t('vehicles.photoLibrary.choose')}
          </Button>
        )}
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-hairline p-4 sm:grid-cols-3 md:border-s md:border-t-0 md:p-6">
        <InfoItem label={t('vehicles.trafficCode')}>
          <Mono>{vehicle.traffic_code}</Mono>
        </InfoItem>
        <InfoItem label={t('vehicles.licenseStart')}>
          <Mono>{formatIsoDate(vehicle.license_start)}</Mono>
        </InfoItem>
        <InfoItem label={t('vehicles.licenseExpiry')}>
          <span className="flex flex-wrap items-center gap-1.5">
            <Mono>{formatIsoDate(vehicle.license_expiry)}</Mono>
            <VehicleStatusBadge family="expiry" status={vehicle.expiry_status} />
          </span>
        </InfoItem>
        <InfoItem label={t('vehicles.insuranceExpiry')}>
          {vehicle.insurance_expiry ? (
            <span className="flex flex-wrap items-center gap-1.5">
              <Mono>{formatIsoDate(vehicle.insurance_expiry)}</Mono>
              {vehicle.insurance_status && (
                <VehicleStatusBadge family="expiry" status={vehicle.insurance_status} />
              )}
            </span>
          ) : (
            <span className="text-muted-foreground">{t('vehicles.insuranceNotRecorded')}</span>
          )}
        </InfoItem>
        <InfoItem label={t('vehicles.vin')}>
          <Mono>{vehicle.vin || EMPTY_VALUE}</Mono>
        </InfoItem>
        <InfoItem label={t('vehicles.site')}>
          <span dir="auto">{siteLabel}</span>
        </InfoItem>
        <InfoItem label={t('vehicles.odometer')}>
          <Mono>{vehicle.current_odometer_km == null ? EMPTY_VALUE : formatCount(vehicle.current_odometer_km)}</Mono>{' '}{t('vehicles.km')}
        </InfoItem>
        <InfoItem label={t('vehicles.movements.availabilityLabel')}>
          <span className="flex flex-col items-start gap-1">
            <VehicleStatusBadge
              family="availability"
              status={vehicle.availability_status ?? 'available'}
            />
            {vehicle.availability_status === 'out' && vehicle.active_movement_employee_id && (
              <span className="text-[0.7rem] text-muted-foreground">
                <span dir="auto" className="font-medium text-foreground">
                  {employeeLabel(
                    {
                      employee_id: vehicle.active_movement_employee_id,
                      employee_name_ar: vehicle.active_movement_employee_name_ar,
                      employee_name_en: vehicle.active_movement_employee_name_en,
                    },
                    lang,
                    vehicle.active_movement_employee_id,
                  )}
                </span>{' '}
                <Mono>({vehicle.active_movement_employee_id})</Mono>
              </span>
            )}
            <Link
              to={`/vehicles/movements?vehicle=${vehicle.id}`}
              className="text-[0.7rem] font-medium text-primary-text underline-offset-4 hover:underline"
            >
              {t('vehicles.movements.viewInRegister')}
            </Link>
          </span>
        </InfoItem>
        <InfoItem label={t('vehicles.contractNote')} className="col-span-2 sm:col-span-1">
          <span dir="auto">
            {localized(vehicle.contract_note_ar, vehicle.contract_note_en, lang) || EMPTY_VALUE}
          </span>
        </InfoItem>
      </dl>
    </Panel>
  )
}

// ── Fines ───────────────────────────────────────────────────────────────────

function FinesPanel({
  vehicle,
  fines,
  canEdit,
  canDelete,
  isMobile,
  busy,
  showArchived,
  onToggleShowArchived,
  onEdit,
  onDelete,
  onRecordPayment,
  onAttachReceipt,
  onMarkUnpaid,
  onArchive,
  onRestore,
}: {
  vehicle: VehicleRead
  fines: readonly VehicleFineRead[]
  canEdit: boolean
  canDelete: boolean
  isMobile: boolean
  busy: boolean
  showArchived: boolean
  onToggleShowArchived: () => void
  onEdit: (fine: VehicleFineRead) => void
  onDelete: (fine: VehicleFineRead) => void
  onRecordPayment: (fine: VehicleFineRead) => void
  onAttachReceipt: (fine: VehicleFineRead) => void
  onMarkUnpaid: (fine: VehicleFineRead) => void
  onArchive: (fine: VehicleFineRead) => void
  onRestore: (fine: VehicleFineRead) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const showActions = canEdit || canDelete
  const archivedCount = fines.filter((fine) => fine.archived_at).length
  const visible = showArchived ? fines : fines.filter((fine) => !fine.archived_at)
  const actions = {
    onEdit,
    onDelete,
    onRecordPayment,
    onAttachReceipt,
    onMarkUnpaid,
    onArchive,
    onRestore,
  }

  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.tabFines')}
        subtitle={
          <span className="flex flex-wrap items-center gap-1">
            <bdi>{formatCount(fines.length)}</bdi> {t('vehicles.fineCount')} · <FineAmount fils={vehicle.fines_amount_fils} size="sm" /> · <bdi>{formatCount(vehicle.black_points)}</bdi> {t('vehicles.points')}
          </span>
        }
        actions={
          archivedCount > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={onToggleShowArchived}>
              {showArchived
                ? t('vehicles.fines.hideArchived')
                : t('vehicles.fines.showArchived', { count: archivedCount })}
            </Button>
          )
        }
      />
      {visible.length === 0 ? (
        <EmptyState
          icon={FileText}
          message={t(fines.length === 0 ? 'vehicles.noFines' : 'vehicles.fines.noActiveFines')}
        />
      ) : isMobile ? (
        <div className="flex flex-col gap-2.5 p-2.5">
          {visible.map((fine, index) => (
            <FineCard
              key={fine.id}
              fine={fine}
              index={index}
              canEdit={canEdit}
              canDelete={canDelete}
              busy={busy}
              {...actions}
            />
          ))}
        </div>
      ) : (
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[860px] text-sm">
            <TableHeader>
              <TableRow>
                <TableHead className="w-[54px]">{t('vehicles.sequence')}</TableHead>
                <TableHead>{t('vehicles.employee')}</TableHead>
                <TableHead>{t('vehicles.gNumber')}</TableHead>
                <TableHead>{t('vehicles.date')}</TableHead>
                <TableHead>{t('vehicles.amount')}</TableHead>
                <TableHead>{t('vehicles.blackPoints')}</TableHead>
                <TableHead>{t('vehicles.fines.statusColumn')}</TableHead>
                {showActions && <TableHead className="text-end">{t('vehicles.action')}</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((fine, index) => (
                <TableRow key={fine.id}>
                  <TableCell className="w-[54px] font-mono text-[0.72rem] tabular-nums text-muted-foreground">
                    <bdi>{formatCount(index + 1)}</bdi>
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-col">
                      <strong className="text-[0.78rem] font-semibold text-foreground" dir="auto">
                        {employeeLabel(fine, lang, t('vehicles.unassigned'))}
                      </strong>
                      {fine.evg_ticket_no && (
                        <small
                          className="font-mono text-[0.64rem] text-muted-foreground"
                          title={t('vehicles.evg.sourceRow')}
                        >
                          <bdi dir="ltr">{fine.evg_ticket_no}</bdi>
                        </small>
                      )}
                    </span>
                  </TableCell>
                  <TableCell className="text-[0.72rem]">
                    <Mono>{fine.employee_id || EMPTY_VALUE}</Mono>
                  </TableCell>
                  <TableCell className="text-[0.74rem]">
                    <Mono>{formatDateTime(fine.date, fine.time)}</Mono>
                  </TableCell>
                  <TableCell className="text-[0.76rem] font-medium">
                    <FineAmount fils={fine.amount_fils} />
                  </TableCell>
                  <TableCell className="font-mono text-[0.74rem] tabular-nums">
                    <bdi>{formatCount(fine.black_points)}</bdi>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-col items-start gap-1">
                      <VehicleStatusBadge family="payment" status={fine.payment_status} />
                      {fine.receipt && (
                        <VehicleFileThumb
                          vehicleId={vehicle.id}
                          file={fine.receipt}
                          className="h-[26px] w-[36px]"
                        />
                      )}
                    </div>
                  </TableCell>
                  {showActions && (
                    <TableCell className="text-end">
                      <FineActions fine={fine} canEdit={canEdit} canDelete={canDelete} busy={busy} {...actions} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </table>
        </div>
      )}
    </Panel>
  )
}

function FineCard({
  fine,
  index,
  canEdit,
  canDelete,
  busy,
  onEdit,
  onDelete,
  onRecordPayment,
  onAttachReceipt,
  onMarkUnpaid,
  onArchive,
  onRestore,
}: FineActionCallbacks & {
  fine: VehicleFineRead
  index: number
  canEdit: boolean
  canDelete: boolean
  busy: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  return (
    <article className="rounded-xl border border-border bg-surface-raised p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[0.82rem] font-semibold text-foreground" dir="auto">
            <><bdi>{formatCount(index + 1)}</bdi>. {employeeLabel(fine, lang, t('vehicles.unassigned'))}</>
          </h3>
          <p className="mt-0.5 text-[0.68rem] text-muted-foreground">
            <Mono>{fine.employee_id || EMPTY_VALUE}</Mono>
            {fine.evg_ticket_no && (
              <>
                {' · '}
                <Mono>{fine.evg_ticket_no}</Mono>
              </>
            )}
          </p>
        </div>
        {(canEdit || canDelete) && (
          <FineActions
            fine={fine}
            canEdit={canEdit}
            canDelete={canDelete}
            busy={busy}
            onEdit={onEdit}
            onDelete={onDelete}
            onRecordPayment={onRecordPayment}
            onAttachReceipt={onAttachReceipt}
            onMarkUnpaid={onMarkUnpaid}
            onArchive={onArchive}
            onRestore={onRestore}
          />
        )}
      </div>
      <dl className="mt-2.5 grid grid-cols-3 gap-2 border-t border-hairline pt-2.5">
        <InfoItem label={t('vehicles.date')}>
          <Mono>{formatDateTime(fine.date, fine.time)}</Mono>
        </InfoItem>
        <InfoItem label={t('vehicles.amount')}>
          <FineAmount fils={fine.amount_fils} />
        </InfoItem>
        <InfoItem label={t('vehicles.blackPoints')}>
          <Mono>{formatCount(fine.black_points)}</Mono>
        </InfoItem>
      </dl>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <VehicleStatusBadge family="payment" status={fine.payment_status} />
        {fine.receipt && (
          <VehicleFileThumb vehicleId={fine.vehicle_id} file={fine.receipt} className="h-[26px] w-[36px]" />
        )}
      </div>
      {fine.location && (
        <p className="mt-2 text-[0.7rem] text-muted-foreground" dir="auto">
          {fine.location}
        </p>
      )}
    </article>
  )
}

// ── Renewals ────────────────────────────────────────────────────────────────

function RenewalsPanel({
  vehicle,
  renewals,
  canEdit,
  replacingLicense,
  onReplaceLicense,
}: {
  vehicle: VehicleRead
  renewals: readonly Renewal[]
  canEdit: boolean
  replacingLicense: boolean
  onReplaceLicense: (file: File) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const previousLicenseFiles = (vehicle.license_files ?? []).filter(
    (file) => file.id !== vehicle.license_file_id,
  )

  return (
    <>
      <Panel>
        <PanelHeader
          title={t('vehicles.currentLicense')}
          subtitle={
            <Mono>{`${formatIsoDate(vehicle.license_start)} — ${formatIsoDate(vehicle.license_expiry)}`}</Mono>
          }
          actions={<VehicleStatusBadge family="expiry" status={vehicle.expiry_status} />}
        />
        <div className="grid gap-3.5 p-3.5 sm:grid-cols-[210px_1fr]">
          <div className="flex min-w-0 flex-col gap-2">
            {vehicle.license_url ? (
              <UrlFileTile
                url={vehicle.license_url}
                label={t('vehicles.licenseScan')}
                className="h-[152px] w-full"
                showLabel
              />
            ) : (
              <MissingFileTile
                icon={FileText}
                label={t('vehicles.licenseScan')}
                className="h-[152px] w-full"
              />
            )}
            {canEdit && (
              <FileUploadZone
                accept={DOCUMENT_ACCEPT}
                label={t('vehicles.replaceLicenceFile')}
                hint={t('vehicles.replaceLicenceFileHint')}
                busy={replacingLicense}
                onFile={onReplaceLicense}
              />
            )}
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 self-start">
            <InfoItem label={t('vehicles.licenseStart')}>
              <Mono>{formatIsoDate(vehicle.license_start)}</Mono>
            </InfoItem>
            <InfoItem label={t('vehicles.licenseExpiry')}>
              <Mono>{formatIsoDate(vehicle.license_expiry)}</Mono>
            </InfoItem>
            <InfoItem label={t('vehicles.status')}>
              <VehicleStatusBadge family="expiry" status={vehicle.expiry_status} />
            </InfoItem>
          </dl>
        </div>
        {previousLicenseFiles.length > 0 && (
          <div className="border-t border-hairline px-3.5 py-3">
            <h3 className="text-[0.7rem] font-semibold text-muted-foreground">
              {t('vehicles.previousLicenceFiles')}
            </h3>
            <div className="mt-2 flex flex-wrap gap-2">
              {previousLicenseFiles.map((file) => (
                <VehicleFileThumb
                  key={file.id}
                  vehicleId={vehicle.id}
                  file={file}
                  siblings={previousLicenseFiles}
                  showLabel
                  className="h-[92px] w-[128px]"
                />
              ))}
            </div>
          </div>
        )}
      </Panel>

      <Panel className="mt-3">
        <PanelHeader
          title={t('vehicles.renewalHistory')}
          subtitle={
            <bdi>{`${formatCount(renewals.length)} ${t('vehicles.records')}`}</bdi>
          }
        />
        {renewals.length === 0 ? (
          <EmptyState icon={History} message={t('vehicles.noRenewals')} />
        ) : (
          <ol className="flex flex-col gap-2.5 p-2.5">
            {renewals.map((renewal) => (
              <li
                key={renewal.id}
                className="flex items-center gap-3 rounded-xl border border-hairline bg-surface-raised p-3"
              >
                <span
                  aria-hidden
                  className="h-2.5 w-2.5 shrink-0 rounded-full bg-primary ring-4 ring-primary-soft"
                />
                <div className="min-w-0 flex-1">
                  <h3 className="text-[0.78rem] font-semibold text-foreground">
                    <Mono>{`${formatIsoDate(renewal.start)} — ${formatIsoDate(renewal.expiry)}`}</Mono>
                  </h3>
                  <p className="mt-0.5 text-[0.68rem] text-muted-foreground">
                    {`${t('vehicles.renewedOn')}: `}
                    <Mono>{formatIsoDate(renewal.renewed_on)}</Mono>
                    {renewal.cost != null && (
                      <>
                        {` · ${t('vehicles.cost')}: `}
                        <AedAmount value={renewal.cost} size="sm" />
                      </>
                    )}
                  </p>
                </div>
                {renewal.scan_url && (
                  <UrlFileTile url={renewal.scan_url} label={t('vehicles.licenseScan')} />
                )}
              </li>
            ))}
          </ol>
        )}
      </Panel>
    </>
  )
}

// ── Accidents ───────────────────────────────────────────────────────────────

function AccidentsPanel({
  accidents,
  readOnly = false,
  highlightedAccidentId = null,
}: {
  accidents: NonNullable<VehicleRead['accidents']>
  readOnly?: boolean
  highlightedAccidentId?: number | null
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.tabAccidents')}
        subtitle={
          <bdi>{`${formatCount(accidents.length)} ${t('vehicles.records')}`}</bdi>
        }
      />
      {accidents.length === 0 ? (
        <EmptyState icon={FileText} message={t('vehicles.noAccidents')} />
      ) : (
        <AccidentLedger
          accidents={accidents}
          readOnly={readOnly}
          highlightedAccidentId={highlightedAccidentId}
        />
      )}
    </Panel>
  )
}

// ── Maintenance ─────────────────────────────────────────────────────────────

function MaintenanceRequestsPanel({
  requests, loading, error, onRetry, canEdit, contractorSet, settingsLoading,
  settingsError, onRetrySettings, onComplete,
}: {
  requests: readonly VehicleMaintenanceRequestRead[]
  loading: boolean
  error: boolean
  onRetry: () => void
  canEdit: boolean
  contractorSet: boolean
  settingsLoading: boolean
  settingsError: boolean
  onRetrySettings: () => void
  onComplete: (request: VehicleMaintenanceRequestRead) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const hintId = useId()
  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.openMaintenanceRequests')}
      />
      {canEdit && !contractorSet && !settingsLoading && !settingsError && (
        <p id={hintId} className="px-3.5 py-2 text-xs text-muted-foreground">
          {t('vehicles.maintenanceContractorRequired')}{' '}
          <Link to="/vehicles" className="font-medium text-primary underline">{t('vehicles.vehicleSettings')}</Link>
        </p>
      )}
      {canEdit && settingsError && (
        <div className="flex flex-wrap items-center gap-2 px-3.5 py-2 text-xs text-destructive">
          <span>{t('common.loadError')}</span>
          <Button type="button" size="sm" variant="outline" onClick={onRetrySettings}>{t('common.retry')}</Button>
        </div>
      )}
      {loading ? <div className="p-3.5"><Skeleton className="h-12 w-full" /></div> : error ? (
        <EmptyState icon={Wrench} message={t('common.loadError')} actionLabel={t('common.retry')} onAction={onRetry} />
      ) : requests.length === 0 ? (
        <p className="px-3.5 py-4 text-sm text-muted-foreground">{t('vehicles.noOpenMaintenanceRequests')}</p>
      ) : (
        <ul className="divide-y divide-hairline">
          {requests.map((request) => (
            <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3">
              <div className="flex min-w-0 flex-col gap-1 text-sm">
                {request.book_id ? (
                  <VehicleRecordLink bookId={request.book_id} className="font-mono font-medium text-primary hover:underline"><bdi dir="ltr">{request.ref_number || `#${request.book_id}`}</bdi></VehicleRecordLink>
                ) : <span>{EMPTY_VALUE}</span>}
                <span>{t(`vehicles.${request.type}`)}{' · '}<bdi dir="ltr">{formatIsoDate(request.created_at.slice(0, 10))}</bdi></span>
                <span className="whitespace-pre-wrap break-words text-xs text-muted-foreground" dir="auto">{request.description}</span>
              </div>
              {canEdit && <Button type="button" size="sm" variant="outline" onClick={() => onComplete(request)}>{t('vehicles.markMaintenanceDone')}</Button>}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

function MaintenancePanel({
  records,
  canDelete,
  isMobile,
  busy,
  onDelete,
}: {
  records: readonly VehicleMaintenanceRead[]
  canDelete: boolean
  isMobile: boolean
  busy: boolean
  onDelete: (record: VehicleMaintenanceRead) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language

  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.tabMaintenance')}
        subtitle={<bdi>{`${formatCount(records.length)} ${t('vehicles.records')}`}</bdi>}
      />
      {records.length === 0 ? (
        <EmptyState icon={Wrench} message={t('vehicles.noMaintenance')} />
      ) : isMobile ? (
        <div className="flex flex-col gap-2.5 p-2.5">
          {records.map((record) => (
            <MaintenanceCard
              key={record.id}
              record={record}
              canDelete={canDelete}
              busy={busy}
              onDelete={onDelete}
            />
          ))}
        </div>
      ) : (
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[840px] text-sm">
            <TableHeader>
              <TableRow>
                <TableHead>{t('vehicles.date')}</TableHead>
                <TableHead>{t('vehicles.maintenanceType')}</TableHead>
                <TableHead>{t('vehicles.odometer')}</TableHead>
                <TableHead>{t('vehicles.cost')}</TableHead>
                <TableHead>{t('vehicles.garage')}</TableHead>
                <TableHead>{t('vehicles.nextDue')}</TableHead>
                <TableHead>{t('vehicles.receipt')}</TableHead>
                {canDelete && <TableHead className="text-end">{t('vehicles.action')}</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.map((record) => (
                <TableRow key={record.id}>
                  <TableCell className="text-[0.74rem]">
                    <Mono>{formatIsoDate(record.date)}</Mono>
                  </TableCell>
                  <TableCell className="text-[0.76rem]" dir="auto">
                    {t(`vehicles.${record.type}`)}
                  </TableCell>
                  <TableCell className="text-[0.74rem]">
                    {record.odometer_km == null ? (
                      EMPTY_VALUE
                    ) : (
                      <bdi>{`${formatCount(record.odometer_km)} ${t('vehicles.km')}`}</bdi>
                    )}
                  </TableCell>
                  <TableCell className="text-[0.76rem] font-medium">
                    <AedAmount value={record.cost} />
                  </TableCell>
                  <TableCell className="text-[0.76rem]" dir="auto">
                    {localized(record.vendor_ar, record.vendor_en, lang) || EMPTY_VALUE}
                  </TableCell>
                  <TableCell>
                    <span className="flex flex-col items-start gap-1">
                      <Mono>{formatIsoDate(record.next_due)}</Mono>
                      {record.due_state && (
                        <VehicleStatusBadge family="due" status={record.due_state} />
                      )}
                    </span>
                  </TableCell>
                  <TableCell>
                    {record.receipt_url ? (
                      <UrlFileTile url={record.receipt_url} label={t('vehicles.receipt')} />
                    ) : (
                      <span className="text-[0.74rem] text-muted-foreground">{EMPTY_VALUE}</span>
                    )}
                  </TableCell>
                  {canDelete && (
                    <TableCell className="text-end">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground hover:text-destructive"
                        disabled={busy}
                        aria-label={t('vehicles.delete')}
                        title={t('vehicles.delete')}
                        onClick={() => onDelete(record)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden />
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </table>
        </div>
      )}
    </Panel>
  )
}

function MaintenanceCard({
  record,
  canDelete,
  busy,
  onDelete,
}: {
  record: VehicleMaintenanceRead
  canDelete: boolean
  busy: boolean
  onDelete: (record: VehicleMaintenanceRead) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  return (
    <article className="rounded-xl border border-border bg-surface-raised p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[0.82rem] font-semibold text-foreground" dir="auto">
            {t(`vehicles.${record.type}`)}
          </h3>
          <p className="mt-0.5 text-[0.68rem] text-muted-foreground">
            <Mono>{formatIsoDate(record.date)}</Mono>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {record.due_state && <VehicleStatusBadge family="due" status={record.due_state} />}
          {canDelete && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground hover:text-destructive"
              disabled={busy}
              aria-label={t('vehicles.delete')}
              title={t('vehicles.delete')}
              onClick={() => onDelete(record)}
            >
              <Trash2 className="h-4 w-4" aria-hidden />
            </Button>
          )}
        </div>
      </div>

      <dl className="mt-2.5 grid grid-cols-2 gap-2 border-y border-hairline py-2.5">
        <InfoItem label={t('vehicles.odometer')}>
          {record.odometer_km == null ? (
            EMPTY_VALUE
          ) : (
            <bdi>{`${formatCount(record.odometer_km)} ${t('vehicles.km')}`}</bdi>
          )}
        </InfoItem>
        <InfoItem label={t('vehicles.cost')}>
          <AedAmount value={record.cost} />
        </InfoItem>
        <InfoItem label={t('vehicles.garage')}>
          <span dir="auto">{localized(record.vendor_ar, record.vendor_en, lang) || EMPTY_VALUE}</span>
        </InfoItem>
        <InfoItem label={t('vehicles.nextDue')}>
          <Mono>{formatIsoDate(record.next_due)}</Mono>
        </InfoItem>
      </dl>

      {record.receipt_url && (
        <div className="mt-2.5">
          <UrlFileTile url={record.receipt_url} label={t('vehicles.receipt')} />
        </div>
      )}
    </article>
  )
}

function MultiFileUploadZone({
  accept,
  label,
  busy,
  disabled,
  onFiles,
}: {
  accept: string
  label: string
  busy: boolean
  disabled: boolean
  onFiles: (files: readonly File[]) => void | Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const blocked = busy || disabled

  return (
    <label
      className={cn(
        'flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border px-4 py-6 text-center transition-colors',
        'focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background',
        blocked
          ? 'cursor-not-allowed opacity-70'
          : 'cursor-pointer hover:border-primary hover:bg-surface-tinted',
      )}
    >
      <input
        type="file"
        accept={accept}
        multiple
        disabled={blocked}
        className="sr-only"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (files.length > 0) void onFiles(files)
        }}
      />
      {busy ? (
        <>
          <Loader2
            role="status"
            aria-label={t('common.loading')}
            strokeWidth={2}
            className="h-5 w-5 animate-spin text-primary motion-reduce:animate-none"
          />
          <span className="text-xs text-muted-foreground">{t('common.loading')}</span>
        </>
      ) : (
        <>
          <Upload className="h-5 w-5 text-muted-foreground" strokeWidth={1.75} aria-hidden />
          <span className="text-sm font-medium text-foreground">{label}</span>
        </>
      )}
    </label>
  )
}

// ── Photos ──────────────────────────────────────────────────────────────────

function PhotosPanel({
  vehicle,
  photos,
  count,
  canEdit,
  canDelete,
  uploading,
  deleting,
  settingMain,
  onUpload,
  onSetMain,
  onDelete,
}: {
  vehicle: VehicleRead
  photos: readonly VehicleFileRead[]
  count: number
  canEdit: boolean
  canDelete: boolean
  uploading: boolean
  /** A removal is in flight: every tile's delete stays out of reach until the
   *  refreshed gallery comes back, so a second tap cannot fire on stale rows. */
  deleting: boolean
  settingMain: boolean
  onUpload: (files: readonly File[]) => void | Promise<void>
  onSetMain: (photo: VehicleFileRead) => void
  onDelete: (photo: VehicleFileRead) => void
}): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.gallery')}
        subtitle={<bdi>{formatCount(count)}</bdi>}
      />
      <div className="grid grid-cols-2 gap-2.5 p-2.5 sm:grid-cols-3 lg:grid-cols-4">
        {vehicle.photo_url && (
          <UrlFileTile
            url={vehicle.photo_url}
            viewerUrl={vehicle.photo_full_url ?? vehicle.photo_url}
            label={t('vehicles.mainPhoto')}
            className="h-[132px] w-full"
            imageClassName="object-contain"
            showLabel
          />
        )}
        {vehicle.license_url && (
          <UrlFileTile
            url={vehicle.license_url}
            label={t('vehicles.licenseScan')}
            className="h-[132px] w-full"
            showLabel
          />
        )}
        {photos.map((photo) => (
          // The delete control is a sibling of the tile, never nested inside
          // its button: one tap opens the photo, the other removes it.
          <div key={photo.id} className="relative">
            <VehicleFileThumb
              vehicleId={vehicle.id}
              file={photo}
              siblings={photos}
              showLabel
              className="h-[132px] w-full"
            />
            {canEdit && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="absolute start-1 top-1 bg-surface/85 text-muted-foreground hover:text-primary"
                disabled={uploading || deleting || settingMain}
                aria-label={t('vehicles.setAsMainPhoto')}
                title={t('vehicles.setAsMainPhoto')}
                onClick={() => onSetMain(photo)}
              >
                <Star className="h-3.5 w-3.5" aria-hidden />
              </Button>
            )}
            {canDelete && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="absolute end-1 top-1 bg-surface/85 text-muted-foreground hover:text-destructive"
                disabled={deleting || settingMain}
                aria-label={t('vehicles.delete')}
                title={t('vehicles.delete')}
                onClick={() => onDelete(photo)}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden />
              </Button>
            )}
          </div>
        ))}
        {canEdit && (
          <MultiFileUploadZone
            accept={IMAGE_ACCEPT}
            label={t('vehicles.addPhoto')}
            busy={uploading}
            disabled={deleting || settingMain}
            onFiles={onUpload}
          />
        )}
        {count === 0 && !canEdit && (
          <div className="col-span-2 sm:col-span-3 lg:col-span-4">
            <EmptyState icon={ImageIcon} message={t('vehicles.gallery')} />
          </div>
        )}
      </div>
    </Panel>
  )
}
// ── Certificates ────────────────────────────────────────────────────────────

/** Server error codes mapped to certificate-panel-local copy. `VEHICLE_FILE_*`
 *  rows re-target the shared upload codes so this panel never leaks the
 *  generic wording used by photo/license uploads elsewhere in the module. */
const CERTIFICATE_ERROR_KEYS: Record<string, string> = {
  VEHICLE_CERTIFICATE_INVALID: 'vehicles.certificateErrors.invalid',
  VEHICLE_CERTIFICATE_ANIMATED: 'vehicles.certificateErrors.animated',
  VEHICLE_CERTIFICATE_DIMENSIONS_TOO_LARGE: 'vehicles.certificateErrors.dimensionsTooLarge',
  VEHICLE_CERTIFICATE_LABEL_TOO_LONG: 'vehicles.certificateErrors.labelTooLong',
  VEHICLE_CERTIFICATE_PROCESSING_FAILED: 'vehicles.certificateErrors.processingFailed',
  VEHICLE_CERTIFICATE_EXPIRY_REQUIRED: 'vehicles.certificateErrors.expiryRequired',
  VEHICLE_CERTIFICATE_EXPIRY_CONFLICT: 'vehicles.certificateErrors.expiryConflict',
  VEHICLE_CERTIFICATE_REQUIRED: 'vehicles.certificateErrors.certificateRequired',
  VEHICLE_CERTIFICATE_EMPTY_UPDATE: 'vehicles.certificateErrors.emptyUpdate',
  VEHICLE_CERTIFICATE_REPLACED: 'vehicles.certificateErrors.alreadyReplaced',
  VEHICLE_CERTIFICATE_HAS_REPLACEMENT: 'vehicles.certificateErrors.hasReplacement',
  VEHICLE_FILE_TOO_LARGE: 'vehicles.certificateErrors.tooLarge',
  VEHICLE_FILE_EMPTY: 'vehicles.certificateErrors.invalid',
  VEHICLE_FILE_BAD_EXTENSION: 'vehicles.certificateErrors.invalid',
  VEHICLE_FILE_MEDIA_MISMATCH: 'vehicles.certificateErrors.invalid',
}

function certificateErrorMessage(err: unknown, t: Translate): string {
  if (err instanceof ApiError) {
    const key = CERTIFICATE_ERROR_KEYS[err.code]
    if (key) return t(key)
  }
  return vehicleErrorMessage(err)
}

const CERTIFICATE_NAME_MAX_LENGTH = 128

/** The filename without its extension, trimmed to the same limit the server
 *  enforces on the document name — the operator can still rename it. */
function certificateNameFromFilename(filename: string): string {
  const withoutExtension = filename.replace(/\.[^./\\]+$/, '')
  return (withoutExtension || filename).slice(0, CERTIFICATE_NAME_MAX_LENGTH)
}

interface PendingCertificate {
  id: string
  file: File
  name: string
  expiryDate: string
  noExpiry: boolean
  replacesFileId: number | null
  error: string | null
}

function pendingHasDuplicateReplacement(
  entry: PendingCertificate,
  allPending: readonly PendingCertificate[],
): boolean {
  return (
    entry.replacesFileId != null &&
    allPending.some((other) => other.id !== entry.id && other.replacesFileId === entry.replacesFileId)
  )
}

function pendingCertificateIsValid(
  entry: PendingCertificate,
  allPending: readonly PendingCertificate[],
): boolean {
  return (
    entry.name.trim().length > 0 &&
    (entry.noExpiry || entry.expiryDate !== '') &&
    !pendingHasDuplicateReplacement(entry, allPending)
  )
}

function CertificatesPanel({
  vehicleId,
  certificates,
  canEdit,
  canDelete,
}: {
  vehicleId: number
  certificates: readonly VehicleFileRead[]
  canEdit: boolean
  canDelete: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language
  const queryClient = useQueryClient()

  const [pending, setPending] = useState<PendingCertificate[]>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [certificateToDelete, setCertificateToDelete] = useState<VehicleFileRead | null>(null)
  const [historicalTarget, setHistoricalTarget] = useState<VehicleFileRead | null>(null)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editExpiryDate, setEditExpiryDate] = useState('')
  const [editNoExpiry, setEditNoExpiry] = useState(false)

  const uploadCertificate = useMutation({
    mutationFn: (entry: PendingCertificate) =>
      api.uploadVehicleFile(vehicleId, 'certificate', entry.file, {
        label_ar: entry.name,
        label_en: entry.name,
        expiry_date: entry.noExpiry ? null : entry.expiryDate,
        no_expiry: entry.noExpiry,
        replaces_file_id: entry.replacesFileId,
      }),
  })

  const deleteCertificate = useMutation({
    mutationFn: (target: { vehicleId: number; fileId: number }) =>
      api.deleteVehicleFile(target.vehicleId, target.fileId),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
      toast.success(t('common.deletedToast'))
    },
    onError: (err) => toast.error(certificateErrorMessage(err, t)),
  })

  const updateCertificate = useMutation({
    mutationFn: (target: {
      vehicleId: number
      fileId: number
      body: Partial<VehicleCertificateUpdate>
    }) => api.updateVehicleCertificate(target.vehicleId, target.fileId, target.body),
    onSuccess: (_result, target) => {
      invalidateVehicleQueries(queryClient, { vehicleId: target.vehicleId })
    },
    onError: (err) => toast.error(certificateErrorMessage(err, t)),
  })

  function addPendingFiles(files: readonly File[]): void {
    setPending((current) => [
      ...current,
      ...files.map((file) => ({
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}-${file.name}`,
        file,
        name: certificateNameFromFilename(file.name),
        expiryDate: '',
        noExpiry: false,
        replacesFileId: null,
        error: null,
      })),
    ]
    )
  }

  function updatePending(id: string, patch: Partial<PendingCertificate>): void {
    setPending((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, ...patch, error: null } : entry)),
    )
  }

  function removePending(id: string): void {
    setPending((current) => current.filter((entry) => entry.id !== id))
  }

  async function submitPending(): Promise<void> {
    const capturedVehicleId = vehicleId
    const batch = pending.filter((entry) => pendingCertificateIsValid(entry, pending))
    if (batch.length === 0) return
    setBatchBusy(true)
    for (const entry of batch) {
      try {
        await uploadCertificate.mutateAsync(entry)
        setPending((current) => current.filter((item) => item.id !== entry.id))
        invalidateVehicleQueries(queryClient, { vehicleId: capturedVehicleId })
      } catch (err) {
        const message = certificateErrorMessage(err, t)
        setPending((current) =>
          current.map((item) => (item.id === entry.id ? { ...item, error: message } : item)),
        )
      }
    }
    setBatchBusy(false)
  }

  function replacementOptions(rowId: string): readonly VehicleFileRead[] {
    const chosenByOthers = new Set(
      pending
        .filter((entry) => entry.id !== rowId && entry.replacesFileId != null)
        .map((entry) => entry.replacesFileId),
    )
    return certificates.filter(
      (candidate) => !candidate.superseded_by_file_id && !chosenByOthers.has(candidate.id),
    )
  }

  function beginEditExpiry(certificate: VehicleFileRead): void {
    setEditingId(certificate.id)
    setEditExpiryDate(certificate.expiry_date ? certificate.expiry_date.slice(0, 10) : '')
    setEditNoExpiry(certificate.expiry_date == null)
  }

  function saveEditExpiry(): void {
    if (editingId == null) return
    updateCertificate.mutate({
      vehicleId,
      fileId: editingId,
      body: { expiry_date: editNoExpiry ? null : editExpiryDate, no_expiry: editNoExpiry },
    })
    setEditingId(null)
  }

  const allValid =
    pending.length > 0 && pending.every((entry) => pendingCertificateIsValid(entry, pending))
  const controlsDisabled = batchBusy

  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.tabCertificates')}
        subtitle={<bdi>{formatCount(certificates.length)}</bdi>}
      />
      <div className="flex flex-col gap-3 p-2.5">
        {certificates.length === 0 && pending.length === 0 && !canEdit && (
          <EmptyState icon={FileText} message={t('vehicles.noCertificates')} />
        )}

        {certificates.map((certificate) => {
          const isEditing = editingId === certificate.id
          const canRestore = certificate.is_historical && !certificate.superseded_by_file_id
          return (
            <div
              key={certificate.id}
              className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface p-2.5"
            >
              <VehicleFileThumb
                vehicleId={vehicleId}
                file={certificate}
                siblings={certificates}
                className="h-[54px] w-[54px] shrink-0"
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-foreground" dir="auto">
                  {fileLabel(certificate, lang)}
                  {certificate.is_historical && (
                    <span className="ms-2 rounded-full bg-surface-tinted px-2 py-0.5 text-[0.65em] font-semibold uppercase tracking-wide text-muted-foreground">
                      {t('vehicles.certificateHistorical')}
                    </span>
                  )}
                </p>
                <p className="truncate text-xs text-muted-foreground" dir="auto">
                  {certificate.original_name}
                </p>
                {isEditing ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      type="date"
                      aria-label={t('vehicles.certificateExpiryDate')}
                      value={editExpiryDate}
                      disabled={editNoExpiry}
                      onChange={(event) => setEditExpiryDate(event.target.value)}
                      className="h-9 rounded-md border border-input bg-surface px-3 font-mono text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                    />
                    <label className="flex items-center gap-1.5 text-xs text-foreground">
                      <input
                        type="checkbox"
                        checked={editNoExpiry}
                        onChange={(event) => setEditNoExpiry(event.target.checked)}
                        className="h-4 w-4 rounded border-input accent-primary"
                      />
                      {t('vehicles.certificateNoExpiry')}
                    </label>
                    <Button type="button" size="sm" onClick={saveEditExpiry}>
                      {t('common.save')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setEditingId(null)}
                    >
                      {t('common.cancel')}
                    </Button>
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {t('vehicles.certificateExpiryDate')}:
                    </span>{' '}
                    <bdi>
                      {certificate.expiry_date
                        ? formatIsoDate(certificate.expiry_date)
                        : t('vehicles.certificateNoExpiry')}
                    </bdi>
                  </p>
                )}
              </div>
              {canEdit && !isEditing && (
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => beginEditExpiry(certificate)}
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden />
                    {t('vehicles.editCertificateExpiry')}
                  </Button>
                  {certificate.is_historical ? (
                    canRestore && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          updateCertificate.mutate({
                            vehicleId,
                            fileId: certificate.id,
                            body: { is_historical: false },
                          })
                        }
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                        {t('vehicles.restoreCertificateCurrent')}
                      </Button>
                    )
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setHistoricalTarget(certificate)}
                    >
                      <History className="h-3.5 w-3.5" aria-hidden />
                      {t('vehicles.markCertificateHistorical')}
                    </Button>
                  )}
                </div>
              )}
              {canDelete && !isEditing && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="shrink-0 text-muted-foreground hover:text-destructive"
                  aria-label={t('vehicles.delete')}
                  title={t('vehicles.delete')}
                  onClick={() => setCertificateToDelete(certificate)}
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden />
                </Button>
              )}
            </div>
          )
        })}

        {canEdit && (
          <div className="flex flex-col gap-3">
            {pending.length > 0 && (
              <div className="flex flex-col gap-2.5 rounded-lg border border-dashed border-border p-2.5">
                {pending.map((entry) => (
                  <div
                    key={entry.id}
                    className="flex flex-col gap-2 rounded-md border border-border bg-surface p-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <label className="text-xs font-medium text-muted-foreground">
                          {t('vehicles.certificateName')}
                        </label>
                        <input
                          type="text"
                          value={entry.name}
                          maxLength={CERTIFICATE_NAME_MAX_LENGTH}
                          disabled={controlsDisabled}
                          onChange={(event) => updatePending(entry.id, { name: event.target.value })}
                          className="mt-0.5 h-9 w-full rounded-md border border-input bg-surface px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <p className="mt-0.5 truncate text-[0.7em] text-muted-foreground" dir="auto">
                          {entry.file.name}
                        </p>
                        {entry.name.trim().length === 0 && (
                          <p className="mt-0.5 text-[0.72em] text-destructive">
                            {t('vehicles.certificateErrors.nameRequired')}
                          </p>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={controlsDisabled}
                        aria-label={t('common.remove')}
                        onClick={() => removePending(entry.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden />
                      </Button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="date"
                        aria-label={t('vehicles.certificateExpiryDate')}
                        value={entry.expiryDate}
                        disabled={entry.noExpiry || controlsDisabled}
                        required={!entry.noExpiry}
                        onChange={(event) =>
                          updatePending(entry.id, { expiryDate: event.target.value })
                        }
                        className="h-9 rounded-md border border-input bg-surface px-3 font-mono text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                      />
                      <label className="flex items-center gap-1.5 text-xs text-foreground">
                        <input
                          type="checkbox"
                          checked={entry.noExpiry}
                          disabled={controlsDisabled}
                          onChange={(event) =>
                            updatePending(entry.id, {
                              noExpiry: event.target.checked,
                              expiryDate: event.target.checked ? '' : entry.expiryDate,
                            })
                          }
                          className="h-4 w-4 rounded border-input accent-primary"
                        />
                        {t('vehicles.certificateNoExpiry')}
                      </label>
                    </div>

                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-medium text-muted-foreground">
                        {t('vehicles.certificateReplaces')}
                      </label>
                      <select
                        value={entry.replacesFileId == null ? '' : String(entry.replacesFileId)}
                        disabled={controlsDisabled}
                        onChange={(event) =>
                          updatePending(entry.id, {
                            replacesFileId: event.target.value ? Number(event.target.value) : null,
                          })
                        }
                        className="h-9 w-full rounded-md border border-input bg-surface px-2.5 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                      >
                        <option value="">{t('vehicles.certificateIndependent')}</option>
                        {replacementOptions(entry.id).map((candidate) => (
                          <option key={candidate.id} value={candidate.id}>
                            {`${fileLabel(candidate, lang)} · ${candidate.original_name} · #${candidate.id}`}
                          </option>
                        ))}
                      </select>
                      {entry.replacesFileId != null &&
                        (pendingHasDuplicateReplacement(entry, pending) ? (
                          <p className="text-[0.72em] text-destructive" role="alert">
                            {t('vehicles.certificateDuplicateReplacement')}
                          </p>
                        ) : (
                          <p className="text-[0.72em] text-muted-foreground">
                            {t('vehicles.certificateReplacementHint')}
                          </p>
                        ))}
                    </div>

                    {entry.error && (
                      <p className="text-xs text-destructive" role="alert">
                        {entry.error}
                      </p>
                    )}
                  </div>
                ))}
                <div className="flex justify-end">
                  <Button
                    type="button"
                    size="sm"
                    disabled={!allValid || controlsDisabled}
                    onClick={() => void submitPending()}
                  >
                    {batchBusy ? (
                      <Loader2
                        className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                        aria-hidden
                      />
                    ) : null}
                    {t('vehicles.uploadCertificates')}
                  </Button>
                </div>
              </div>
            )}

            <MultiFileUploadZone
              accept={DOCUMENT_ACCEPT}
              label={t('vehicles.addCertificates')}
              busy={false}
              disabled={controlsDisabled}
              onFiles={addPendingFiles}
            />
            <p className="text-xs text-muted-foreground">{t('vehicles.certificateUploadHint')}</p>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={certificateToDelete != null}
        onOpenChange={(open) => {
          if (!open) setCertificateToDelete(null)
        }}
        title={t('vehicles.delete')}
        description={
          certificateToDelete ? fileLabel(certificateToDelete, lang) : t('vehicles.deleteConfirm')
        }
        confirmLabel={t('vehicles.delete')}
        destructive
        onConfirm={() => {
          if (certificateToDelete) {
            deleteCertificate.mutate({ vehicleId, fileId: certificateToDelete.id })
          }
          setCertificateToDelete(null)
        }}
      />
      <ConfirmDialog
        open={historicalTarget != null}
        onOpenChange={(open) => {
          if (!open) setHistoricalTarget(null)
        }}
        title={t('vehicles.markCertificateHistorical')}
        description={t('vehicles.certificateHistoricalConfirm')}
        confirmLabel={t('vehicles.markCertificateHistorical')}
        onConfirm={() => {
          if (historicalTarget) {
            updateCertificate.mutate({
              vehicleId,
              fileId: historicalTarget.id,
              body: { is_historical: true },
            })
          }
          setHistoricalTarget(null)
        }}
      />
    </Panel>
  )
}

// ── Movements history panel ─────────────────────────────────────────────────

function MovementsPanel({
  vehicleId,
  movements,
  canMutate,
  isMobile,
  onReturn,
  onInspect,
}: {
  vehicleId: number
  movements: readonly VehicleMovementRead[]
  canMutate: boolean
  isMobile: boolean
  onReturn: (movementId: number) => void
  onInspect: (movement: VehicleMovementRead) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language

  return (
    <Panel>
      <PanelHeader
        title={t('vehicles.movements.historyTitle')}
        subtitle={
          <bdi>
            {formatCount(movements.length)} {t('vehicles.records')}
          </bdi>
        }
        actions={
          <Link
            to={`/vehicles/movements?vehicle=${vehicleId}`}
            className={buttonVariants({ variant: 'secondary', size: 'sm' })}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden />
            {t('vehicles.movements.viewInRegister')}
          </Link>
        }
      />

      {movements.length === 0 ? (
        <EmptyState
          icon={ArrowLeftRight}
          message={t('vehicles.movements.empty')}
          description={t('vehicles.movements.emptyDesc')}
        />
      ) : isMobile ? (
        <div className="flex flex-col gap-2.5 p-2.5">
          {movements.map((movement) => {
            const driver = employeeLabel(movement, lang, movement.employee_id)
            const canReturnNow = canMutate && movement.status === 'out'
            return (
              <article
                key={movement.id}
                className="rounded-xl border border-border bg-surface-raised p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-foreground" dir="auto">
                      {driver}
                    </p>
                    <p className="font-mono text-[0.68rem] text-muted-foreground">
                      <bdi dir="ltr">{movement.employee_id}</bdi>
                    </p>
                  </div>
                  <VehicleStatusBadge family="movement" status={movement.status} />
                </div>
                <dl className="my-2 grid grid-cols-2 gap-2 border-y border-hairline py-2 text-xs">
                  <div>
                    <dt className="text-[0.65rem] text-muted-foreground">
                      {t('vehicles.movements.checkedOutAt')}
                    </dt>
                    <dd className="mt-0.5 font-mono text-foreground">
                      <bdi>{formatMovementDateTime(movement.checked_out_at, lang)}</bdi>
                    </dd>
                    <dd className="font-mono text-[0.68rem] text-muted-foreground">
                      <bdi dir="ltr">{formatCount(movement.checkout_odometer_km)}</bdi>{' '}
                      {t('vehicles.km')}
                    </dd>
                    <dd className="mt-0.5 text-[0.68rem] text-muted-foreground">
                      {t('vehicles.movements.fuelOutShort')}:{' '}
                      {movement.checkout_fuel_level ? (
                        <span className="font-medium text-foreground">
                          {t(`vehicles.movements.fuel.${movement.checkout_fuel_level}`)}
                        </span>
                      ) : (
                        <span>{t('vehicles.movements.notRecorded')}</span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[0.65rem] text-muted-foreground">
                      {t('vehicles.movements.returnedAt')}
                    </dt>
                    {movement.status === 'returned' ? (
                      <>
                        <dd className="mt-0.5 font-mono text-foreground">
                          <bdi>{formatMovementDateTime(movement.returned_at, lang)}</bdi>
                        </dd>
                        <dd className="font-mono text-[0.68rem] text-muted-foreground">
                          <bdi dir="ltr">
                            {movement.return_odometer_km != null
                              ? formatCount(movement.return_odometer_km)
                              : EMPTY_VALUE}
                          </bdi>{' '}
                          {t('vehicles.km')}
                          {movement.distance_km != null && (
                            <>
                              {' · '}
                              <bdi dir="ltr" className="font-semibold text-primary-text">
                                +{formatCount(movement.distance_km)}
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
                  <div className="mb-2 flex flex-wrap gap-1">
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
                      <Badge
                        tone={conditionTone(movement.condition_status)}
                        className="gap-1 text-[0.66rem]"
                      >
                        {movement.condition_status === 'damaged' ? (
                          <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
                        ) : (
                          <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden />
                        )}
                        {movement.condition_status === 'damaged'
                          ? t('vehicles.movements.damagedZonesCount', {
                              count: movement.damage_zones?.length ?? 0,
                            })
                          : t('vehicles.movements.condition.no_damage')}
                      </Badge>
                    )}
                    {(movement.damage_photos?.length ?? 0) > 0 && (
                      <Badge tone="neutral" className="gap-1 text-[0.66rem]">
                        <Camera className="h-3 w-3 shrink-0" aria-hidden />
                        {t('vehicles.movements.photos.countBadge', {
                          count: movement.damage_photos?.length ?? 0,
                          formattedCount: formatCount(movement.damage_photos?.length ?? 0),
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
                )}
                <div className="flex justify-end">
                  {canReturnNow ? (
                    <Button type="button" size="sm" onClick={() => onReturn(movement.id)}>
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                      {t('vehicles.movements.recordReturn')}
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => onInspect(movement)}
                    >
                      <Eye className="h-3.5 w-3.5" aria-hidden />
                      {t('vehicles.movements.viewRecord')}
                    </Button>
                  )}
                </div>
              </article>
            )
          })}
        </div>
      ) : (
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[780px] text-sm">
            <TableHeader>
              <TableRow>
                <TableHead>{t('vehicles.movements.columns.status')}</TableHead>
                <TableHead>{t('vehicles.movements.columns.employee')}</TableHead>
                <TableHead>{t('vehicles.movements.columns.checkout')}</TableHead>
                <TableHead>{t('vehicles.movements.columns.returnAssessment')}</TableHead>
                <TableHead className="text-end">{t('vehicles.action')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {movements.map((movement) => {
                const driver = employeeLabel(movement, lang, movement.employee_id)
                const canReturnNow = canMutate && movement.status === 'out'
                return (
                  <TableRow key={movement.id}>
                    <TableCell>
                      <VehicleStatusBadge family="movement" status={movement.status} />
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
                          <bdi>{formatMovementDateTime(movement.checked_out_at, lang)}</bdi>
                        </span>
                        <span className="font-mono text-[0.7rem] tabular-nums text-muted-foreground">
                          <bdi dir="ltr">{formatCount(movement.checkout_odometer_km)}</bdi>{' '}
                          {t('vehicles.km')}
                        </span>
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
                      </div>
                    </TableCell>
                    <TableCell>
                      {movement.status === 'returned' ? (
                        <div className="flex flex-col text-xs">
                          <span className="font-mono font-medium tabular-nums text-foreground">
                            <bdi>{formatMovementDateTime(movement.returned_at, lang)}</bdi>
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
                                {' · '}
                                <bdi dir="ltr" className="font-semibold text-primary-text">
                                  +{formatCount(movement.distance_km)}
                                </bdi>{' '}
                                {t('vehicles.km')}
                              </>
                            )}
                          </span>
                          <div className="mt-1 flex flex-wrap gap-1">
                            <Badge tone="neutral" className="text-[0.66rem]">
                              {t('vehicles.movements.fuelReturnShort')}:{' '}
                              {movement.fuel_level
                                ? t(`vehicles.movements.fuel.${movement.fuel_level}`)
                                : t('vehicles.movements.notRecorded')}
                            </Badge>
                            {movement.cleanliness && (
                              <Badge
                                tone={cleanlinessTone(movement.cleanliness)}
                                className="text-[0.66rem]"
                              >
                                {t(`vehicles.movements.cleanliness.${movement.cleanliness}`)}
                              </Badge>
                            )}
                            {movement.condition_status && (
                              <Badge
                                tone={conditionTone(movement.condition_status)}
                                className="gap-1 text-[0.66rem]"
                              >
                                {movement.condition_status === 'damaged' ? (
                                  <AlertCircle className="h-3 w-3 shrink-0" aria-hidden />
                                ) : (
                                  <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden />
                                )}
                                {movement.condition_status === 'damaged'
                                  ? t('vehicles.movements.damagedZonesCount', {
                                      count: movement.damage_zones?.length ?? 0,
                                    })
                                  : t('vehicles.movements.condition.no_damage')}
                              </Badge>
                            )}
                            {(movement.damage_photos?.length ?? 0) > 0 && (
                              <Badge tone="neutral" className="gap-1 text-[0.66rem]">
                                <Camera className="h-3 w-3 shrink-0" aria-hidden />
                                {t('vehicles.movements.photos.countBadge', {
                                  count: movement.damage_photos?.length ?? 0,
                                  formattedCount: formatCount(movement.damage_photos?.length ?? 0),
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
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">{EMPTY_VALUE}</span>
                      )}
                    </TableCell>
                    <TableCell className="text-end">
                      {canReturnNow ? (
                        <Button type="button" size="sm" onClick={() => onReturn(movement.id)}>
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                          {t('vehicles.movements.recordReturn')}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => onInspect(movement)}
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden />
                          {t('vehicles.movements.viewRecord')}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </table>
        </div>
      )}
    </Panel>
  )
}
