/**
 * PermitDetailDialog — the read + manage surface for one permit.
 *
 * Fetches the permit fresh (so the people list is always current), shows the
 * header facts, and — for users with `permits.edit` — hosts the amendment
 * actions: add / remove person, renew, revoke, delete. Renew and revoke use
 * inline panels (not nested modals) to keep the Radix dialog stack shallow;
 * delete uses the AlertDialog-based ConfirmDialog.
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2, UserPlus, FileText, Upload, Car, ScanLine, Printer, Send } from 'lucide-react'
import { toast } from '@/lib/toast'

import { api, apiErrorMessage, ApiError, type PermitRead, type PermitValidityPeriod } from '@/lib/api'
import { PermitDocumentVersions } from './PermitDocumentVersions'
import { PermitSendButton } from './PermitSendButton'
import { RowDocButton } from './RowDocButton'
import {
  DialogRoot,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { useCapabilities } from '@/lib/useCapabilities'
import { downloadOrShareUrl, isIosStandalonePwa, saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { currentVersionOf, paperUrl } from '@/pages/books/recordPapers'
import { PermitAccessBadge } from './PermitAccessBadge'
import {
  approvalTone,
  fmtDate,
  fmtLongDate,
  permitBookQuery,
  statusTone,
  type PermitApprovalState,
} from './permitUtils'
import { EMIRATES } from './emirates'

const inputCls =
  'h-9 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

type Validity = PermitValidityPeriod
const PRESETS: Array<{ label: string; value: number; unit: Validity['unit'] }> = [
  { label: 'oneDay', value: 1, unit: 'day' },
  { label: 'oneWeek', value: 1, unit: 'week' },
  { label: 'oneMonth', value: 1, unit: 'month' },
  { label: 'sixMonths', value: 6, unit: 'month' },
  { label: 'oneYear', value: 1, unit: 'year' },
]

interface Props {
  permitId: number
  open: boolean
  onOpenChange: (open: boolean) => void
  onEdit: (permit: PermitRead) => void
  onNotFound: () => void
}

export function PermitDetailDialog({ permitId, open, onOpenChange, onEdit, onNotFound }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const canEdit = has('permits.edit')
  const canRevoke = has('permits.revoke')
  const canDelete = has('permits.delete')

  const query = useQuery({
    queryKey: ['permit', permitId],
    queryFn: () => api.getPermit(permitId),
    enabled: open,
  })
  const permit = query.data
  useEffect(() => {
    const missing =
      (query.isSuccess && !query.data) ||
      (query.error instanceof ApiError && query.error.status === 404)
    if (missing) onNotFound()
  }, [onNotFound, query.data, query.error, query.isSuccess])

  const [renewOpen, setRenewOpen] = useState(false)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // One confirm for every "remove" icon — they all fire a mutation immediately otherwise.
  const [pendingRemove, setPendingRemove] = useState<
    | { kind: 'person'; id: number; name: string }
    | { kind: 'vehicle'; id: number; plate: string }
    | { kind: 'paper' }
    | null
  >(null)
  const [renewValidity, setRenewValidity] = useState<Validity>({ value: 1, unit: 'month' })
  const [renewCustomOpen, setRenewCustomOpen] = useState(false)
  const [renewReason, setRenewReason] = useState('')
  const [revokeReason, setRevokeReason] = useState('')
  const [personName, setPersonName] = useState('')
  const [personUae, setPersonUae] = useState('')
  const [personRole, setPersonRole] = useState('')
  const [personNationality, setPersonNationality] = useState('')
  const [vehiclePlate, setVehiclePlate] = useState('')
  const [vehiclePlateEmirate, setVehiclePlateEmirate] = useState('')
  const [vehicleMakeModel, setVehicleMakeModel] = useState('')
  const [vehicleColour, setVehicleColour] = useState('')
  const [vehicleType, setVehicleType] = useState('')
  const [vehiclePlateCategory, setVehiclePlateCategory] = useState('')
  const [vehicleTrafficNo, setVehicleTrafficNo] = useState('')
  const [vehicleRegExpiry, setVehicleRegExpiry] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ['permit', permitId] })
    void qc.invalidateQueries({ queryKey: ['permits-list'] })
    void qc.invalidateQueries({ queryKey: ['permits-summary'] })
    void qc.invalidateQueries({ queryKey: ['books', 'permit'] })
  }

  const onErr = (err: unknown): void => {
    toast.error(apiErrorMessage(err))
  }
  const addPerson = useMutation({
    mutationFn: () =>
      api.addPermitPerson(permitId, {
        name: personName.trim(),
        uae_id: personUae.trim(),
        nationality: personNationality.trim() || null,
        role: personRole.trim(),
      }),
    onSuccess: () => {
      invalidate()
      setPersonName('')
      setPersonUae('')
      setPersonRole('')
      setPersonNationality('')
    },
    onError: onErr,
  })

  const removePerson = useMutation({
    mutationFn: (personId: number) => api.removePermitPerson(permitId, personId),
    onSuccess: invalidate,
    onError: onErr,
  })
  const renew = useMutation({
    mutationFn: () => api.renewPermit(permitId, {
      validity: renewValidity,
      reason: renewReason.trim() || undefined,
    }),
    onSuccess: () => {
      invalidate()
      setRenewOpen(false)
      setRenewReason('')
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const revoke = useMutation({
    mutationFn: () => api.revokePermit(permitId, { reason: revokeReason.trim() || undefined }),
    onSuccess: () => {
      invalidate()
      setRevokeOpen(false)
      setRevokeReason('')
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const submitApproval = useMutation({
    mutationFn: () => api.submitPermitApproval(permitId),
    onSuccess: () => {
      invalidate()
      toast.success(t('permits.approval.sentToast'))
    },
    onError: onErr,
  })

  const del = useMutation({
    mutationFn: () => api.deletePermit(permitId),
    onSuccess: () => {
      invalidate()
      onOpenChange(false)
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const uploadDoc = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading'), { reference: permit?.permit_no ?? undefined }),
    mutationFn: (file: File) => api.uploadPermitDocument(permitId, file),
    onSuccess: (_data, _vars, toastId) => {
      invalidate()
      toast.success(t('common.savedToast'), { id: toastId, reference: permit?.permit_no ?? undefined })
    },
    onError: (err, _vars, toastId) =>
      toast.error(apiErrorMessage(err), { id: toastId, reference: permit?.permit_no ?? undefined }),
  })

  const removeDoc = useMutation({
    mutationFn: () => api.removePermitDocument(permitId),
    onSuccess: invalidate,
    onError: onErr,
  })

  const pickFile = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0]
    if (file) uploadDoc.mutate(file)
    e.target.value = '' // allow re-picking the same filename
  }

  const personDoc = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading'), { reference: permit?.permit_no ?? undefined }),
    mutationFn: ({ personId, file }: { personId: number; file: File }) =>
      api.uploadPersonDocument(permitId, personId, file),
    onSuccess: (_data, _vars, toastId) => {
      invalidate()
      toast.success(t('permits.doc.scanAttached'), { id: toastId, reference: permit?.permit_no ?? undefined })
    },
    onError: (err, _vars, toastId) =>
      toast.error(apiErrorMessage(err), { id: toastId, reference: permit?.permit_no ?? undefined }),
  })

  const addVehicle = useMutation({
    mutationFn: () =>
      api.addPermitVehicle(permitId, {
        plate_no: vehiclePlate.trim() || null,
        plate_emirate: vehiclePlateEmirate.trim() || null,
        make_model: vehicleMakeModel.trim() || null,
        colour: vehicleColour.trim() || null,
        vehicle_type: vehicleType.trim() || null,
        plate_category: vehiclePlateCategory.trim() || null,
        traffic_no: vehicleTrafficNo.trim() || null,
        reg_expiry: vehicleRegExpiry.trim() || null,
      }),
    onSuccess: () => {
      invalidate()
      setVehiclePlate('')
      setVehiclePlateEmirate('')
      setVehicleMakeModel('')
      setVehicleColour('')
      setVehicleType('')
      setVehiclePlateCategory('')
      setVehicleTrafficNo('')
      setVehicleRegExpiry('')
    },
    onError: onErr,
  })

  const removeVehicle = useMutation({
    mutationFn: (vehicleId: number) => api.removePermitVehicle(permitId, vehicleId),
    onSuccess: invalidate,
    onError: onErr,
  })

  // Back-fill / correct the plate emirate on a vehicle already on the permit
  // (older vehicles were created before the dropdown existed).
  const updateVehicleEmirate = useMutation({
    mutationFn: ({ vehicleId, plate_emirate }: { vehicleId: number; plate_emirate: string }) =>
      api.updatePermitVehicle(permitId, vehicleId, { plate_emirate: plate_emirate || null }),
    onSuccess: () => {
      invalidate()
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const vehicleDoc = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading'), { reference: permit?.permit_no ?? undefined }),
    mutationFn: ({ vehicleId, file }: { vehicleId: number; file: File }) =>
      api.uploadVehicleDocument(permitId, vehicleId, file),
    onSuccess: (_data, _vars, toastId) => {
      invalidate()
      toast.success(t('permits.doc.scanAttached'), { id: toastId, reference: permit?.permit_no ?? undefined })
    },
    onError: (err, _vars, toastId) =>
      toast.error(apiErrorMessage(err), { id: toastId, reference: permit?.permit_no ?? undefined }),
  })

  const openBlob = async (fetcher: () => Promise<Blob>, fallbackName: string): Promise<void> => {
    try {
      const blob = await fetcher()
      saveOrShareBlob(blob, fallbackName, { openInTab: true, revokeAfterMs: 60_000 })
    } catch (err) {
      onErr(err)
    }
  }
  const permitSlug = permit?.permit_no ?? `permit-${permitId}`
  const previewDoc = (): Promise<void> => openBlob(() => api.fetchPermitDocumentBlob(permitId), `${permitSlug}.pdf`)
  const previewPersonDoc = (personId: number): Promise<void> =>
    openBlob(() => api.fetchPersonDocumentBlob(permitId, personId), `${permitSlug}-person-${personId}.pdf`)
  const previewVehicleDoc = (vehicleId: number): Promise<void> =>
    openBlob(() => api.fetchVehicleDocumentBlob(permitId, vehicleId), `${permitSlug}-vehicle-${vehicleId}.pdf`)

  const handleScanId = async (file: File): Promise<void> => {
    try {
      const result = await api.scanEmiratesId(file)
      if (result.name) setPersonName(result.name)
      if (result.uae_id) setPersonUae(result.uae_id)
      if (result.nationality) setPersonNationality(result.nationality)
    } catch {
      // scan failure is non-fatal; user can fill in manually
    }
  }

  const handleScanLicence = async (file: File): Promise<void> => {
    try {
      const result = await api.scanVehicleLicence(file)
      if (result.plate_no) setVehiclePlate(result.plate_no)
      if (result.plate_emirate) setVehiclePlateEmirate(result.plate_emirate)
      if (result.make_model) setVehicleMakeModel(result.make_model)
      if (result.colour) setVehicleColour(result.colour)
      if (result.vehicle_type) setVehicleType(result.vehicle_type)
      if (result.plate_category) setVehiclePlateCategory(result.plate_category)
      if (result.traffic_no) setVehicleTrafficNo(result.traffic_no)
      if (result.reg_expiry) setVehicleRegExpiry(result.reg_expiry)
    } catch {
      // scan failure is non-fatal
    }
  }

  const openBookPdf = async (): Promise<void> => {
    if (!permit?.book_id) return
    try {
      const book = await qc.fetchQuery(permitBookQuery(permit.book_id))
      const latest = currentVersionOf(book)
      const pdfUrl = latest?.document_id
        ? paperUrl({ documentId: latest.document_id, signed: Boolean(latest.signed_pdf_url) })
        : null
      if (pdfUrl) {
        if (isIosStandalonePwa()) {
          downloadOrShareUrl(pdfUrl, `${book.ref_number}${latest?.signed_pdf_url ? '-signed' : ''}.pdf`)
        } else {
          window.open(pdfUrl, '_blank', 'noopener')
        }
      } else {
        toast.error(t('permits.printNoPdf'))
      }
    } catch (err) {
      onErr(err)
    }
  }

  const activePeople = permit?.people.filter((p) => p.removed_at === null) ?? []
  const activeVehicles = permit?.vehicles.filter((v) => v.removed_at === null) ?? []
  const isRevoked = permit?.status === 'revoked'
  const approvalState = (permit?.approval_state ?? 'none') as PermitApprovalState
  // Only a letter that isn't already in the loop can be (re-)sent.
  const canSend =
    canEdit &&
    !isRevoked &&
    Boolean(permit?.book_id) &&
    ['none', 'rejected', 'returned'].includes(approvalState)

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[calc(100dvh-3.5rem)]">
        <DialogHeader>
          <DialogTitle className={permit ? undefined : 'sr-only'}>
            {permit
              ? t('permits.detail.title', { no: permit.permit_no ?? permit.id })
              : query.isError
                ? t('permits.loadError')
                : t('common.loading')}
          </DialogTitle>
          {permit && (
            <DialogDescription>
              {t('permits.detail.createdAt', { date: fmtDate(permit.created_at) })}
            </DialogDescription>
          )}
        </DialogHeader>

        <div className="flex flex-col gap-4 overflow-y-auto px-4 py-4 text-sm">
          {!permit && !query.isError && (
            <div className="flex flex-col gap-4" aria-busy="true">
              <Skeleton className="h-6 w-1/3" />
              <div className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex flex-col gap-1.5">
                    <Skeleton className="h-3 w-1/4" />
                    <Skeleton className="h-4 w-2/3" />
                  </div>
                ))}
              </div>
              <Skeleton className="h-24 w-full" />
            </div>
          )}
          {!permit && query.isError && (
            <EmptyState
              className="py-8"
              message={t('permits.loadError')}
              actionLabel={t('common.retry')}
              onAction={() => void query.refetch()}
            />
          )}
          {permit && (
            <>
              {/* Badges */}
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={statusTone(permit.derived_status)}>
                  {t(`permits.status.${permit.derived_status}`)}
                </Badge>
                {permit.book_id && (
                  <Badge tone={approvalTone(approvalState)}>
                    {t(`permits.approval.${approvalState}`)}
                  </Badge>
                )}
              </div>

              {/* Facts grid */}
              <dl className="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2">
                <Fact label={t('permits.detail.company')} value={permit.company} />
                <Fact
                  label={t('permits.detail.window')}
                  value={
                    <div>
                      <span className="block">
                        {t('permits.detail.starts', { date: fmtLongDate(permit.start_date, i18n.language) })}
                      </span>
                      <span className="block">
                        {t('permits.detail.permitTime', {
                          period: t(`permits.validityPeriod.${permit.validity.unit}`, { count: permit.validity.value }),
                        })}
                      </span>
                    </div>
                  }
                  mono
                />
                <Fact
                  label={t('permits.detail.duration')}
                  value={t('permits.duration', { count: permit.duration_days })}
                />
                <Fact
                  label={t('permits.columns.people')}
                  value={t('permits.detail.peopleCount', { count: permit.people_count })}
                />
                <Fact
                  label={t('permits.columns.vehicles')}
                  value={t('permits.detail.vehicleCount', { count: permit.vehicle_count })}
                />
                <Fact
                  label={t('permits.detail.zone')}
                  value={<PermitAccessBadge accessAreas={permit.access_areas} zones={permit.zones} full />}
                  span
                />
                {permit.purpose && (
                  <Fact label={t('permits.detail.purpose')} value={permit.purpose} span />
                )}
                {permit.notes && (
                  <Fact label={t('permits.detail.notes')} value={permit.notes} span />
                )}
                {permit.book_ref && (
                  <Fact
                    label={t('permits.detail.bookRef')}
                    value={permit.book_ref}
                    mono
                    ltr
                  />
                )}
                {isRevoked && permit.revoke_reason && (
                  <div className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive sm:col-span-2">
                    {t('permits.detail.revokedReason', { reason: permit.revoke_reason })}
                  </div>
                )}
              </dl>

              {/* Permit paper */}
              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('permits.paper.title')}
                </h3>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/pdf,image/*"
                  className="hidden"
                  onChange={pickFile}
                />
                {permit.document_name ? (
                  <div className="flex items-center gap-3 rounded-xl border border-border bg-surface-raised px-3 py-2.5">
                    <span className="grid h-9 w-9 flex-none place-items-center rounded-lg bg-accent-soft text-accent">
                      <FileText className="h-[18px] w-[18px]" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold">{permit.document_name}</div>
                      <div className="text-xs text-muted-foreground">{t('permits.paper.attached')}</div>
                    </div>
                    <div className="flex flex-none items-center gap-1.5">
                      <Button type="button" variant="outline" size="sm" onClick={() => void previewDoc()}>
                        {t('permits.paper.preview')}
                      </Button>
                      {canEdit && !isRevoked && (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={uploadDoc.isPending}
                            onClick={() => fileRef.current?.click()}
                          >
                            {t('permits.paper.replace')}
                          </Button>
                          <button
                            type="button"
                            aria-label={t('permits.paper.remove')}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive"
                            onClick={() => setPendingRemove({ kind: 'paper' })}
                          >
                            <Trash2 className="h-4 w-4" aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ) : canEdit && !isRevoked ? (
                  <button
                    type="button"
                    disabled={uploadDoc.isPending}
                    onClick={() => fileRef.current?.click()}
                    className="flex items-center gap-3 rounded-xl border border-dashed border-border-strong bg-surface px-3 py-3 text-start hover:border-ring hover:bg-surface-tinted disabled:opacity-60"
                  >
                    <span className="grid h-9 w-9 flex-none place-items-center rounded-lg bg-primary-soft text-primary">
                      <Upload className="h-[18px] w-[18px]" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-foreground">
                        {uploadDoc.isPending ? t('common.loading') : t('permits.paper.upload')}
                      </span>
                      <span className="block text-xs text-muted-foreground">{t('permits.paper.uploadHelp')}</span>
                    </span>
                  </button>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('permits.paper.none')}</p>
                )}
              </section>
              {permit.book_id != null && <PermitDocumentVersions bookId={permit.book_id} />}

              {/* People */}
              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('permits.detail.people')}
                </h3>
                {activePeople.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('permits.detail.noPeople')}</p>
                ) : (
                  <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                    {activePeople.map((p) => (
                      <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-foreground" dir="auto">
                            {p.name}
                          </div>
                          {(p.uae_id || p.nationality || p.role) && (
                            <div className="truncate text-xs text-muted-foreground">
                              {[p.uae_id, p.nationality, p.role].filter(Boolean).join(' · ')}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-none items-center gap-1.5">
                          <RowDocButton
                            docName={p.id_doc_name ?? null}
                            label={t('permits.person.idDoc')}
                            canManage={canEdit && !isRevoked}
                            busy={personDoc.isPending}
                            onUpload={(file) => personDoc.mutate({ personId: p.id, file })}
                            onPreview={() => void previewPersonDoc(p.id)}
                          />
                          {canEdit && !isRevoked && (
                            <button
                              type="button"
                              aria-label={t('permits.actions.removePerson')}
                              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive"
                              onClick={() => setPendingRemove({ kind: 'person', id: p.id, name: p.name })}
                            >
                              <Trash2 className="h-4 w-4" aria-hidden />
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {/* Add person (edit + not revoked) */}
                {canEdit && !isRevoked && (
                  <div className="flex flex-col gap-2">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1.3fr_1fr_1fr_1fr_auto]">
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.name')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.name')}
                          dir="auto"
                          value={personName}
                          onChange={(e) => setPersonName(e.target.value)}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.uaeId')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.uaeId')}
                          value={personUae}
                          onChange={(e) => setPersonUae(e.target.value)}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.role')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.role')}
                          aria-label={t('permits.person.role')}
                          dir="auto"
                          value={personRole}
                          onChange={(e) => setPersonRole(e.target.value)}
                        />
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground sm:sr-only">{t('permits.person.nationality')}</span>
                        <input
                          className={inputCls}
                          placeholder={t('permits.person.nationality')}
                          dir="auto"
                          value={personNationality}
                          onChange={(e) => setPersonNationality(e.target.value)}
                        />
                      </label>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={
                          personName.trim().length === 0 ||
                          personUae.trim().length === 0 ||
                          personRole.trim().length === 0 ||
                          addPerson.isPending
                        }
                        onClick={() => addPerson.mutate()}
                      >
                        <UserPlus className="me-1.5 h-4 w-4" aria-hidden />
                        {t('permits.person.add')}
                      </Button>
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-primary">
                      <ScanLine className="h-3.5 w-3.5" aria-hidden />
                      {t('permits.person.scanId')}
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        aria-label={t('permits.person.scanId')}
                        className="sr-only"
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file) void handleScanId(file)
                          e.target.value = ''
                        }}
                      />
                    </label>
                  </div>
                )}
              </section>

              {/* Vehicles */}
              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('permits.detail.vehicles')}
                </h3>
                {activeVehicles.length === 0 ? (
                  <p className="text-xs text-muted-foreground">{t('permits.detail.noVehicles')}</p>
                ) : (
                  <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
                    {activeVehicles.map((v) => (
                      <li key={v.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <div className="min-w-0">
                          <div className="truncate font-medium text-foreground" dir="auto">
                            <span className="font-mono">{v.plate_no ?? t('permits.vehicle.noPlate')}</span>
                            {!(canEdit && !isRevoked) && v.plate_emirate && (
                              <span className="ms-1.5 text-xs font-normal text-muted-foreground">
                                {v.plate_emirate}
                              </span>
                            )}
                          </div>
                          {canEdit && !isRevoked && (
                            <select
                              className={`${inputCls} mt-1 h-8 w-40`}
                              aria-label={`${t('permits.vehicle.plateEmirate')}${v.plate_no ? ` — ${v.plate_no}` : ''}`}
                              value={v.plate_emirate ?? ''}
                              onChange={(e) =>
                                updateVehicleEmirate.mutate({
                                  vehicleId: v.id,
                                  plate_emirate: e.target.value,
                                })
                              }
                            >
                              <option value="">{t('permits.vehicle.plateEmirate')}</option>
                              {EMIRATES.map((em) => (
                                <option key={em.value} value={em.value}>
                                  {em.label}
                                </option>
                              ))}
                            </select>
                          )}
                          {(v.make_model || v.driver_name || v.colour || v.vehicle_type) && (
                            <div className="truncate text-xs text-muted-foreground">
                              {[v.make_model, v.colour, v.vehicle_type, v.driver_name].filter(Boolean).join(' · ')}
                            </div>
                          )}
                          {(v.plate_category || v.traffic_no || v.reg_expiry) && (
                            <div className="truncate text-xs text-muted-foreground font-mono">
                              {[v.plate_category, v.traffic_no, v.reg_expiry ? t('permits.vehicle.expiry', { date: fmtDate(v.reg_expiry) }) : null].filter(Boolean).join(' · ')}
                            </div>
                          )}
                        </div>
                        <div className="flex flex-none items-center gap-1.5">
                          <RowDocButton
                            docName={v.license_doc_name ?? null}
                            label={t('permits.vehicle.licence')}
                            canManage={canEdit && !isRevoked}
                            busy={vehicleDoc.isPending}
                            onUpload={(file) => vehicleDoc.mutate({ vehicleId: v.id, file })}
                            onPreview={() => void previewVehicleDoc(v.id)}
                          />
                          {canEdit && !isRevoked && (
                            <button
                              type="button"
                              aria-label={t('permits.vehicle.remove')}
                              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive"
                              onClick={() =>
                                setPendingRemove({
                                  kind: 'vehicle',
                                  id: v.id,
                                  plate: v.plate_no || v.make_model || `#${v.id}`,
                                })
                              }
                            >
                              <Trash2 className="h-4 w-4" aria-hidden />
                            </button>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {/* Add vehicle (edit + not revoked) */}
                {canEdit && !isRevoked && (
                  <div className="flex flex-col gap-2">
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_0.9fr_1fr_auto]">
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.plate')}
                        value={vehiclePlate}
                        onChange={(e) => setVehiclePlate(e.target.value)}
                      />
                      <select
                        className={inputCls}
                        aria-label={t('permits.vehicle.plateEmirate')}
                        value={vehiclePlateEmirate}
                        onChange={(e) => setVehiclePlateEmirate(e.target.value)}
                      >
                        <option value="">{t('permits.vehicle.plateEmirate')}</option>
                        {EMIRATES.map((em) => (
                          <option key={em.value} value={em.value}>
                            {em.label}
                          </option>
                        ))}
                      </select>
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.makeModel')}
                        dir="auto"
                        value={vehicleMakeModel}
                        onChange={(e) => setVehicleMakeModel(e.target.value)}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        disabled={
                          (vehiclePlate.trim().length === 0 && vehicleMakeModel.trim().length === 0) ||
                          addVehicle.isPending
                        }
                        onClick={() => addVehicle.mutate()}
                      >
                        <Car className="me-1.5 h-4 w-4" aria-hidden />
                        {t('permits.vehicle.add')}
                      </Button>
                    </div>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.colour')}
                        dir="auto"
                        value={vehicleColour}
                        onChange={(e) => setVehicleColour(e.target.value)}
                      />
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.vehicleType')}
                        dir="auto"
                        value={vehicleType}
                        onChange={(e) => setVehicleType(e.target.value)}
                      />
                      <input
                        className={inputCls}
                        placeholder={t('permits.vehicle.plateCategory')}
                        value={vehiclePlateCategory}
                        onChange={(e) => setVehiclePlateCategory(e.target.value)}
                      />
                      <input
                        className={`${inputCls} font-mono`}
                        placeholder={t('permits.vehicle.trafficNo')}
                        value={vehicleTrafficNo}
                        onChange={(e) => setVehicleTrafficNo(e.target.value)}
                      />
                      <label className="flex flex-col gap-1">
                        <span className="text-xs text-muted-foreground">{t('permits.vehicle.regExpiry')}</span>
                        <input
                          type="date"
                          aria-label={t('permits.vehicle.regExpiry')}
                          className={`${inputCls} font-mono`}
                          value={vehicleRegExpiry}
                          onChange={(e) => setVehicleRegExpiry(e.target.value)}
                        />
                      </label>
                    </div>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-primary">
                      <ScanLine className="h-3.5 w-3.5" aria-hidden />
                      {t('permits.vehicle.scanLicence')}
                      <input
                        type="file"
                        accept="image/*,application/pdf"
                        aria-label={t('permits.vehicle.scanLicence')}
                        className="sr-only"
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file) void handleScanLicence(file)
                          e.target.value = ''
                        }}
                      />
                    </label>
                  </div>
                )}
              </section>

              {/* Renew panel */}
              {renewOpen && (
                <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">{t('permits.renew.help')}</p>
                  <fieldset className="flex min-w-0 flex-col gap-2">
                    <legend className="text-xs text-muted-foreground">{t('permits.form.permitValidity')}</legend>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                      {PRESETS.map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          aria-pressed={!renewCustomOpen && renewValidity.value === preset.value && renewValidity.unit === preset.unit}
                          onClick={() => {
                            setRenewValidity({ value: preset.value, unit: preset.unit })
                            setRenewCustomOpen(false)
                          }}
                          className={`rounded-lg border px-2 py-2 text-sm font-medium text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                            !renewCustomOpen && renewValidity.value === preset.value && renewValidity.unit === preset.unit
                              ? 'border-primary bg-primary-soft text-primary'
                              : 'border-border text-muted-foreground hover:bg-surface-tinted'
                          }`}
                        >
                          {t(`permits.form.${preset.label}`)}
                        </button>
                      ))}
                      <button
                        type="button"
                        aria-pressed={renewCustomOpen}
                        onClick={() => setRenewCustomOpen(true)}
                        className={`rounded-lg border px-2 py-2 text-sm font-medium text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                          renewCustomOpen
                            ? 'border-primary bg-primary-soft text-primary'
                            : 'border-border text-muted-foreground hover:bg-surface-tinted'
                        }`}
                      >
                        {t('permits.form.customPeriod')}
                      </button>
                    </div>
                    {renewCustomOpen && (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-muted-foreground">{t('permits.form.durationValue')}</span>
                          <input
                            type="number"
                            min="1"
                            step="1"
                            className={inputCls}
                            aria-label={t('permits.form.durationValue')}
                            value={renewValidity.value || ''}
                            autoFocus
                            onChange={(e) => setRenewValidity((current) => ({
                              ...current,
                              value: Number(e.target.value),
                            }))}
                          />
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="text-xs text-muted-foreground">{t('permits.form.durationUnit')}</span>
                          <select
                            className={inputCls}
                            aria-label={t('permits.form.durationUnit')}
                            value={renewValidity.unit}
                            onChange={(e) => setRenewValidity((current) => ({
                              ...current,
                              unit: e.target.value as Validity['unit'],
                            }))}
                          >
                            {(['day', 'week', 'month', 'year'] as const).map((unit) => (
                              <option key={unit} value={unit}>{t(`permits.form.unit${unit[0].toUpperCase()}${unit.slice(1)}`)}</option>
                            ))}
                          </select>
                        </label>
                      </div>
                    )}
                  </fieldset>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">{t('permits.renew.reason')}</span>
                    <input
                      className={inputCls}
                      dir="auto"
                      value={renewReason}
                      onChange={(e) => setRenewReason(e.target.value)}
                    />
                  </label>
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={() => setRenewOpen(false)}>
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      disabled={!Number.isInteger(renewValidity.value) || renewValidity.value <= 0 || renew.isPending}
                      onClick={() => renew.mutate()}
                    >
                      {t('permits.renew.save')}
                    </Button>
                  </div>
                </div>
              )}

              {/* Revoke panel */}
              {revokeOpen && (
                <div className="flex flex-col gap-2 rounded-lg border border-destructive/40 p-3">
                  <p className="text-xs text-muted-foreground">{t('permits.revoke.help')}</p>
                  <input
                    className={inputCls}
                    placeholder={t('permits.revoke.reason')}
                    dir="auto"
                    value={revokeReason}
                    autoFocus
                    onChange={(e) => setRevokeReason(e.target.value)}
                  />
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={() => setRevokeOpen(false)}>
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      disabled={revoke.isPending}
                      onClick={() => revoke.mutate()}
                    >
                      {t('permits.revoke.confirm')}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer actions */}
        {permit && (canDelete || canEdit || canRevoke || permit.book_id != null) && (
          <div className="flex flex-wrap justify-end gap-2 border-t border-border px-4 py-3">
            {canDelete && (
              <Button
                type="button"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                onClick={() => setDeleteOpen(true)}
              >
                {t('permits.actions.delete')}
              </Button>
            )}
            <div className="flex-1" />
            {permit.book_id && (
              <Button
                type="button"
                variant="outline"
                onClick={() => void openBookPdf()}
              >
                <Printer className="me-1.5 h-4 w-4" aria-hidden />
                {t('permits.actions.printPermit')}
              </Button>
            )}
            {permit.book_id != null && <PermitSendButton bookId={permit.book_id} />}
            {!isRevoked && (
              <>
                {canSend && (
                  <Button
                    type="button"
                    disabled={submitApproval.isPending}
                    onClick={() => submitApproval.mutate()}
                  >
                    <Send className="me-1.5 h-4 w-4" aria-hidden />
                    {t('permits.detail.sendForApproval')}
                  </Button>
                )}
                {canEdit && (
                  <Button type="button" variant="outline" onClick={() => onEdit(permit)}>
                    {t('permits.actions.edit')}
                  </Button>
                )}
                {canEdit && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setRenewValidity({ value: 1, unit: 'month' })
                      setRenewCustomOpen(false)
                      setRenewReason('')
                      setRenewOpen((v) => !v)
                      setRevokeOpen(false)
                    }}
                  >
                    {t('permits.actions.renew')}
                  </Button>
                )}
                {canRevoke && (
                  <Button
                    type="button"
                    variant="destructive"
                    onClick={() => {
                      setRevokeOpen((v) => !v)
                      setRenewOpen(false)
                    }}
                  >
                    {t('permits.actions.revoke')}
                  </Button>
                )}
              </>
            )}
          </div>
        )}

        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title={t('permits.delete.title')}
          description={t('permits.delete.help')}
          confirmLabel={t('permits.delete.confirm')}
          destructive
          onConfirm={() => del.mutate()}
        />

        <ConfirmDialog
          open={pendingRemove !== null}
          onOpenChange={(o) => {
            if (!o) setPendingRemove(null)
          }}
          title={
            pendingRemove?.kind === 'person'
              ? t('permits.confirmRemove.person', { name: pendingRemove.name })
              : pendingRemove?.kind === 'vehicle'
                ? t('permits.confirmRemove.vehicle', { plate: pendingRemove.plate })
                : t('permits.confirmRemove.paper')
          }
          confirmLabel={
            pendingRemove?.kind === 'person'
              ? t('permits.actions.removePerson')
              : pendingRemove?.kind === 'vehicle'
                ? t('permits.vehicle.remove')
                : t('permits.paper.remove')
          }
          destructive
          onConfirm={() => {
            if (pendingRemove?.kind === 'person') removePerson.mutate(pendingRemove.id)
            else if (pendingRemove?.kind === 'vehicle') removeVehicle.mutate(pendingRemove.id)
            else removeDoc.mutate()
          }}
        />
      </DialogContent>
    </DialogRoot>
  )
}

function Fact({
  label,
  value,
  mono = false,
  span = false,
  ltr = false,
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
  span?: boolean
  /** Force LTR — for values like the date window whose `→` reverses under RTL. */
  ltr?: boolean
}): React.JSX.Element {
  return (
    <div className={`flex flex-col gap-0.5 ${span ? 'sm:col-span-2' : ''}`}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`text-foreground ${mono ? 'font-mono' : ''}`} dir={ltr ? 'ltr' : 'auto'}>
        {value}
      </dd>
    </div>
  )
}
