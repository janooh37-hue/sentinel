/**
 * PermitDetailDialog — the read + manage surface for one permit.
 *
 * Fetches the permit fresh (so the people list is always current), shows the
 * header facts and any missing scan, and — for users with `permits.edit` — hosts the
 * amendment actions: add / remove people, renew, revoke, delete. Renewing issues a new
 * permit, so the page then opens that one. Renew and revoke use
 * inline panels (not nested modals) to keep the Radix dialog stack shallow;
 * delete uses the AlertDialog-based ConfirmDialog.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Trash2, UserPlus, FileText, Upload, Car, Printer, Send } from 'lucide-react'
import { toast } from '@/lib/toast'

import { api, apiErrorMessage, ApiError, type PermitRead, type PermitValidityPeriod } from '@/lib/api'
import { PermitDocumentVersions } from './PermitDocumentVersions'
import { PermitSendButton } from './PermitSendButton'
import { SendForApprovalPanel } from './SendForApprovalPanel'
import { SigningManagerSelect } from '@/components/books/SigningManagerSelect'
import { useSigningManagers } from '@/components/books/useSigningManagers'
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
  periodEnd,
  permitBookQuery,
  rowStatus,
  todayISO,
  type PermitApprovalState,
} from './permitUtils'
import { EMIRATES } from './emirates'
import { PeopleEditor } from './PeopleEditor'
import { ValidityPicker } from './ValidityPicker'
import { useLeaveGuard } from './useLeaveGuard'
import { LetterChangesNotice } from './LetterChangesNotice'
import { attachScans, lastChange } from './attachScans'
import { SessionEnded, forThisAccount, forget, forgetPermit, isGone, lostAccess, readWhileAllowed } from './lostAccess'
import { RosterSuggestions } from './RosterTools'
import { VehicleFields } from './VehiclesEditor'
import {
  VEHICLE_SUGGESTED,
  isBlankPerson,
  isBlankVehicle,
  missingFields,
  newPerson,
  newVehicle,
  personPayload,
  vehiclePayload,
  type PersonRow,
  type VehicleRow,
} from './rosterRows'

const inputCls =
  'h-9 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

interface Props {
  permitId: number
  open: boolean
  onOpenChange: (open: boolean) => void
  onEdit: (permit: PermitRead) => void
  onNotFound: () => void
  /** Open another permit: the renewal just issued, or the one a link names. */
  onOpenPermit: (id: number) => void
  /** Start on the renewal panel (the register's Renew button). */
  startRenewing?: boolean
}

export function PermitDetailDialog({
  permitId,
  open,
  onOpenChange,
  onEdit,
  onNotFound,
  onOpenPermit,
  startRenewing = false,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const canEdit = has('permits.edit')
  const canRevoke = has('permits.revoke')
  const canDelete = has('permits.delete')

  const query = useQuery({
    queryKey: ['permit', permitId],
    // Once it is deleted, or access is lost, nothing stays behind for the next time either.
    queryFn: () => readWhileAllowed(qc, () => api.getPermit(permitId)),
    // Nothing was left last time, but the right to see it may be back.
    refetchOnMount: (last) => (last.state.data === null ? 'always' : true),
    enabled: open,
  })
  const permit = query.data
  const [renewOpen, setRenewOpen] = useState(startRenewing)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // One confirm for every "remove" icon — they all fire a mutation immediately otherwise.
  const [pendingRemove, setPendingRemove] = useState<
    | { kind: 'person'; id: number; name: string }
    | { kind: 'vehicle'; id: number; plate: string }
    | { kind: 'paper' }
    | null
  >(null)
  const [renewValidity, setRenewValidity] = useState<PermitValidityPeriod>({ value: 1, unit: 'month' })
  const [renewReason, setRenewReason] = useState('')
  // undefined: not chosen here, so the renewal keeps this permit's manager.
  const [renewManager, setRenewManager] = useState<number | null | undefined>(undefined)
  const { loaded: managersLoaded, managers } = useSigningManagers()
  const renewSigner = renewManager ?? permit?.manager_id ?? null
  // The permit's manager no longer signs, so its renewal needs another one.
  const renewSignerGone =
    managersLoaded && renewSigner !== null && !managers.some((manager) => manager.id === renewSigner)
  const [sendOpen, setSendOpen] = useState(false)
  const [revokeReason, setRevokeReason] = useState('')
  // On by default: the renewal lets the same people in for the next period.
  const [revokeRenewal, setRevokeRenewal] = useState(true)
  const [newPeople, setNewPeople] = useState<PersonRow[]>(() => [newPerson()])
  const [vehicle, setVehicle] = useState<VehicleRow>(() => newVehicle())
  const [pasted, setPasted] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  // What was entered under a right that is gone does not come back with it.
  const [couldEdit, setCouldEdit] = useState(canEdit)
  if (couldEdit !== canEdit) {
    setCouldEdit(canEdit)
    if (!canEdit) {
      setNewPeople([newPerson()])
      setVehicle(newVehicle())
      setPasted('')
      setRenewOpen(false)
      setRenewReason('')
      setRenewManager(undefined)
      setSendOpen(false)
    }
  }
  const suggestId = useId()
  const renewPanel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The Renew button is in the footer and the panel is at the top of a long permit.
    if (renewOpen) renewPanel.current?.scrollIntoView?.({ block: 'nearest' })
  }, [renewOpen])

  const invalidate = (): void => {
    void qc.invalidateQueries({ queryKey: ['permit', permitId] })
    void qc.invalidateQueries({ queryKey: ['permits-list'] })
    void qc.invalidateQueries({ queryKey: ['permits-summary'] })
    void qc.invalidateQueries({ queryKey: ['books', 'permit'] })
  }

  const onErr = (err: unknown): void => {
    if (err instanceof SessionEnded) return
    toast.error(apiErrorMessage(err))
    if (isGone(err)) void forgetPermit(qc, permitId)
    // What was refused may be on screen still, such as the letter.
    else if (lostAccess(qc, err)) invalidate()
  }
  /** For a save that may stand with only its letter missing: show what was saved, so it is
   *  not sent twice. */
  const onErrRefresh = (err: unknown): void => {
    invalidate()
    onErr(err)
  }
  const peopleToAdd = newPeople.filter((row) => !isBlankPerson(row))
  const canAddPeople =
    peopleToAdd.length > 0 && peopleToAdd.every((row) => missingFields(row).length === 0 && row.scan !== 'reading')
  const addPeople = useMutation({
    mutationFn: (rows: PersonRow[]) => forThisAccount(qc, async (run) => {
      const saved = await api.addPermitPeople(permitId, rows.map(personPayload))
      // People come back oldest first, so these are the last ones, whoever else added some.
      const added = saved.people.slice(-rows.length)
      const uploads = rows.flatMap(({ file }, index) => {
        const id = added[index]?.id
        return file && id !== undefined ? [(seen: string) => api.uploadPersonDocument(permitId, id, file, false, seen)] : []
      })
      return (await attachScans(qc, saved, uploads, run)).failed
    }),
    onSuccess: (failed, rows) => {
      invalidate()
      // Keep what was typed for the next people while these were being saved.
      const done = new Set(rows.map((row) => row.key))
      setNewPeople((current) => {
        const left = current.filter((row) => !done.has(row.key))
        return left.length > 0 ? left : [newPerson()]
      })
      if (failed) toast.warning(t('permits.attachFailed', { count: failed }), { reference: permit?.permit_no ?? undefined })
    },
    onError: onErrRefresh,
  })

  const removePerson = useMutation({
    mutationFn: (personId: number) => forThisAccount(qc, () => api.removePermitPerson(permitId, personId)),
    onSuccess: invalidate,
    onError: onErr,
  })
  const renew = useMutation({
    mutationFn: () => forThisAccount(qc, () => api.renewPermit(permitId, {
      validity: renewValidity,
      reason: renewReason.trim() || undefined,
      manager_id: renewManager ?? undefined,
    })),
    onSuccess: (renewal) => {
      invalidate()
      setRenewOpen(false)
      setRenewReason('')
      setRenewManager(undefined)
      toast.success(t('permits.renew.issued'), { reference: renewal.permit_no ?? undefined })
      const open = (): void => onOpenPermit(renewal.id)
      if (draft) guard.ask(open)
      else {
        guard.release()
        open()
      }
    },
    onError: onErrRefresh,
  })

  const revoke = useMutation({
    mutationFn: () => forThisAccount(qc, () => api.revokePermit(permitId, {
      reason: revokeReason.trim() || undefined,
      include_renewal: permit?.renewed_by_id != null && revokeRenewal,
    })),
    onSuccess: () => {
      invalidate()
      setRevokeOpen(false)
      setRevokeReason('')
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const submitApproval = useMutation({
    mutationFn: (managerId: number) => forThisAccount(qc, () => api.submitPermitApproval(permitId, managerId)),
    onSuccess: () => {
      invalidate()
      setSendOpen(false)
      toast.success(t('permits.approval.sentToast'))
    },
    onError: onErr,
  })

  const del = useMutation({
    mutationFn: () => forThisAccount(qc, () => api.deletePermit(permitId)),
    onSuccess: () => {
      invalidate()
      guard.release()
      onOpenChange(false)
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const onScanError = (err: unknown, _vars: unknown, toastId: string | number | undefined): void => {
    if (err instanceof SessionEnded) return toast.dismiss(toastId)
    toast.error(apiErrorMessage(err), { id: toastId, reference: permit?.permit_no ?? undefined })
    if (isGone(err)) void forgetPermit(qc, permitId)
    else if (!lostAccess(qc, err)) invalidate()
  }

  const uploadDoc = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading'), { reference: permit?.permit_no ?? undefined }),
    mutationFn: (file: File) => forThisAccount(qc, () => api.uploadPermitDocument(permitId, file)),
    onSuccess: (_data, _vars, toastId) => {
      invalidate()
      toast.success(t('common.savedToast'), { id: toastId, reference: permit?.permit_no ?? undefined })
    },
    onError: onScanError,
  })

  const removeDoc = useMutation({
    mutationFn: () => forThisAccount(qc, () => api.removePermitDocument(permitId)),
    onSuccess: invalidate,
    onError: onErr,
  })

  const pickFile = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0]
    if (file) uploadDoc.mutate(file)
    e.target.value = '' // allow re-picking the same filename
  }

  // The scan is only attached. What it could fill in is offered by Edit, which says that
  // the letter is then made again.
  const personDoc = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading'), { reference: permit?.permit_no ?? undefined }),
    mutationFn: ({ personId, file, seen }: { personId: number; file: File; seen: string }) =>
      forThisAccount(qc, () => api.uploadPersonDocument(permitId, personId, file, false, seen)),
    onSuccess: (saved, _vars, toastId) => {
      // At once, so that the next scan is for the permit as this one left it.
      qc.setQueryData(['permit', permitId], saved)
      invalidate()
      toast.success(t('permits.doc.scanAttached'), { id: toastId, reference: permit?.permit_no ?? undefined })
    },
    onError: onScanError,
  })

  const addVehicle = useMutation({
    mutationFn: (row: VehicleRow) => forThisAccount(qc, async (run) => {
      const saved = await api.addPermitVehicle(permitId, vehiclePayload(row))
      const id = saved.vehicles?.at(-1)?.id
      const { file } = row
      if (!file || id === undefined) return
      const { failed } = await attachScans(qc, saved, [(seen) => api.uploadVehicleDocument(permitId, id, file, false, seen)], run)
      // The vehicle is saved, so keep the form clear and say what is left to attach.
      if (failed) toast.warning(t('permits.attachFailed', { count: failed }), { reference: permit?.permit_no ?? undefined })
    }),
    onSuccess: (_data, row) => {
      invalidate()
      setVehicle((current) => (current.key === row.key ? newVehicle() : current))
    },
    onError: onErrRefresh,
  })

  // A revoked permit, or one that may no longer be edited, takes no more rows.
  const draft =
    canEdit && permit?.status !== 'revoked' &&
    (peopleToAdd.length > 0 || pasted.trim() !== '' || !isBlankVehicle(vehicle))
  const guard = useLeaveGuard(
    draft ||
      (renewOpen && renewReason.trim() !== '') ||
      (revokeOpen && revokeReason.trim() !== ''),
    addPeople.isPending || addVehicle.isPending || renew.isPending || revoke.isPending,
  )

  const { release } = guard
  useEffect(() => {
    const missing =
      (query.isSuccess && !query.data && !query.isFetching) ||
      (query.error instanceof ApiError && query.error.status === 404)
    if (!missing) return
    // Nothing can be saved on it any more, so do not ask.
    release()
    void forget(qc, ['permit', permitId, 'letter-changes'])
    onNotFound()
  }, [onNotFound, permitId, qc, release, query.data, query.error, query.isFetching, query.isSuccess])

  const removeVehicle = useMutation({
    mutationFn: (vehicleId: number) => forThisAccount(qc, () => api.removePermitVehicle(permitId, vehicleId)),
    onSuccess: invalidate,
    onError: onErr,
  })

  // Back-fill / correct the plate emirate on a vehicle already on the permit
  // (older vehicles were created before the dropdown existed).
  const updateVehicleEmirate = useMutation({
    mutationFn: ({ vehicleId, plate_emirate }: { vehicleId: number; plate_emirate: string }) =>
      forThisAccount(qc, () => api.updatePermitVehicle(permitId, vehicleId, { plate_emirate: plate_emirate || null })),
    onSuccess: () => {
      invalidate()
      toast.success(t('common.savedToast'))
    },
    onError: onErr,
  })

  const vehicleDoc = useMutation({
    onMutate: () => toast.loading(t('application.attachments.uploading'), { reference: permit?.permit_no ?? undefined }),
    mutationFn: ({ vehicleId, file, seen }: { vehicleId: number; file: File; seen: string }) =>
      forThisAccount(qc, () => api.uploadVehicleDocument(permitId, vehicleId, file, false, seen)),
    onSuccess: (saved, _vars, toastId) => {
      // At once, so that the next scan is for the permit as this one left it.
      qc.setQueryData(['permit', permitId], saved)
      invalidate()
      toast.success(t('permits.doc.scanAttached'), { id: toastId, reference: permit?.permit_no ?? undefined })
    },
    onError: onScanError,
  })

  const openBlob = async (fetcher: () => Promise<Blob>, fallbackName: string): Promise<void> => {
    try {
      const blob = await forThisAccount(qc, fetcher)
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

  const openBookPdf = async (): Promise<void> => {
    if (!permit?.book_id) return
    try {
      const { book_id: bookId } = permit
      const book = await forThisAccount(qc, () => qc.fetchQuery(permitBookQuery(bookId)))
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
  const withoutId = activePeople.filter((person) => !person.id_doc_name)
  const withoutLicence = activeVehicles.filter((vehicle) => !vehicle.license_doc_name)
  // The renewal follows on from this permit, or starts today once it has expired.
  const comma = i18n.language === 'ar' ? '، ' : ', '
  const dayAfterEnd = permit ? periodEnd(permit.end_date, { value: 2, unit: 'day' }) : null
  const renewStart = dayAfterEnd && dayAfterEnd > todayISO() ? dayAfterEnd : todayISO()
  const renewEnd =
    renewValidity.value > 0 && Number.isInteger(renewValidity.value) ? periodEnd(renewStart, renewValidity) : null
  const approvalState = (permit?.approval_state ?? 'none') as PermitApprovalState
  // Only a letter that isn't already in the loop can be (re-)sent.
  const canSend =
    canEdit &&
    !isRevoked &&
    Boolean(permit?.book_id) &&
    ['none', 'rejected', 'returned'].includes(approvalState)

  return (
    <DialogRoot open={open} onOpenChange={(next) => (next ? onOpenChange(true) : guard.leave(() => onOpenChange(false)))}>
      <DialogContent className="max-w-[min(80rem,calc(100%-1.5rem))] max-h-[calc(100dvh-3.5rem)]">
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
                <Badge tone={rowStatus(t, permit).tone}>{rowStatus(t, permit).label}</Badge>
                {permit.book_id && (
                  <Badge tone={approvalTone(approvalState)}>
                    {t(`permits.approval.${approvalState}`)}
                  </Badge>
                )}
              </div>

              {sendOpen && canSend && (
                <SendForApprovalPanel
                  managerId={permit.manager_id ?? null}
                  pending={submitApproval.isPending}
                  onSend={(managerId) => submitApproval.mutate(managerId)}
                  onCancel={() => setSendOpen(false)}
                />
              )}

              {/* Renew panel */}
              {renewOpen && canEdit && !isRevoked && permit.renewed_by_id == null && (
                <div ref={renewPanel} className="flex flex-col gap-2 rounded-lg border border-border p-3">
                  <h3 className="font-semibold">{t('permits.renew.title')}</h3>
                  <p className="text-muted-foreground">{t('permits.renew.help')}</p>
                  <ValidityPicker value={renewValidity} onChange={setRenewValidity} />
                  {renewEnd && (
                    <p aria-live="polite">
                      {t('permits.renew.window', {
                        start: fmtLongDate(renewStart, i18n.language),
                        end: fmtLongDate(renewEnd, i18n.language),
                      })}
                    </p>
                  )}
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">{t('permits.renew.reason')}</span>
                    <input
                      className={inputCls}
                      dir="auto"
                      placeholder={t('permits.renew.reasonExample')}
                      value={renewReason}
                      onChange={(e) => setRenewReason(e.target.value)}
                    />
                  </label>
                  <SigningManagerSelect
                    label={t('books.approval.signingManager')}
                    value={renewSigner}
                    onChange={setRenewManager}
                    disabled={renew.isPending}
                    unroutableHint={t(renewSignerGone ? 'permits.detail.chooseSigner' : 'permits.form.sendForApprovalUnroutable')}
                  />
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" onClick={() => setRenewOpen(false)}>
                      {t('common.cancel')}
                    </Button>
                    <Button
                      type="button"
                      disabled={!renewEnd || renewSignerGone || renew.isPending}
                      onClick={() => renew.mutate()}
                    >
                      {t('permits.renew.save')}
                    </Button>
                  </div>
                </div>
              )}

              {(permit.renewed_from_id != null || permit.renewed_by_id != null) && (
                <p className="flex flex-wrap items-center gap-x-1.5">
                  {permit.renewed_from_id != null && (
                    <PermitLink
                      text={t('permits.renew.renewalOf')}
                      no={permit.renewed_from_no}
                      onClick={() => guard.leave(() => onOpenPermit(permit.renewed_from_id!))}
                    />
                  )}
                  {permit.renewed_by_id != null && (
                    <PermitLink
                      text={t('permits.renew.renewedBy')}
                      no={permit.renewed_by_no}
                      onClick={() => guard.leave(() => onOpenPermit(permit.renewed_by_id!))}
                    />
                  )}
                </p>
              )}

              {canEdit && !isRevoked && permit.book_id != null && (
                <LetterChangesNotice permitId={permitId} reference={permit.permit_no ?? undefined} onUpdated={invalidate} />
              )}

              {(withoutId.length > 0 || withoutLicence.length > 0) && !isRevoked && (
                <div className="rounded-lg bg-warning-soft px-3 py-2.5 text-warning">
                  <p className="font-semibold">{t('permits.missing.title')}</p>
                  <ul className="mt-1 list-disc ps-4">
                    {withoutId.length > 0 && (
                      <li>
                        {t('permits.missing.ids', { count: withoutId.length })}: <bdi>{withoutId.map((person) => person.name).join(comma)}</bdi>
                      </li>
                    )}
                    {withoutLicence.length > 0 && (
                      <li>
                        {t('permits.missing.licences', { count: withoutLicence.length })}:{' '}
                        <bdi>{withoutLicence.map((vehicle) => vehicle.plate_no ?? t('permits.vehicle.noPlate')).join(comma)}</bdi>
                      </li>
                    )}
                  </ul>
                </div>
              )}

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
                      <span className="block">
                        {t('permits.detail.ends', { date: fmtLongDate(permit.end_date, i18n.language) })}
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
                            needed={!isRevoked}
                            busy={personDoc.isPending || vehicleDoc.isPending}
                            onUpload={(file) => personDoc.mutate({ personId: p.id, file, seen: lastChange(permit) })}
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

                {canEdit && !isRevoked && (
                  <div className="flex flex-col gap-2.5 rounded-lg border border-border p-3">
                    <h4 className="text-xs font-semibold text-foreground">{t('permits.person.addMany')}</h4>
                    <PeopleEditor
                      rows={newPeople}
                      onRows={setNewPeople}
                      pasted={pasted}
                      onPasted={setPasted}
                      locked={addPeople.isPending ? addPeople.variables : undefined}
                    />
                    <Button
                      type="button"
                      className="self-end max-md:min-h-11"
                      disabled={!canAddPeople || addPeople.isPending}
                      onClick={() => addPeople.mutate(peopleToAdd)}
                    >
                      <UserPlus className="me-1.5 h-4 w-4" aria-hidden />
                      {t('permits.person.addCount', { count: Math.max(1, peopleToAdd.length) })}
                    </Button>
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
                            needed={!isRevoked}
                            busy={personDoc.isPending || vehicleDoc.isPending}
                            onUpload={(file) => vehicleDoc.mutate({ vehicleId: v.id, file, seen: lastChange(permit) })}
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

                {canEdit && !isRevoked && (
                  <div className="flex flex-col gap-2.5">
                    {/* Locked while saving: the form is cleared once it is saved. */}
                    <fieldset disabled={addVehicle.isPending} className="min-w-0">
                      <RosterSuggestions id={suggestId} fields={VEHICLE_SUGGESTED} />
                      <VehicleFields
                        row={vehicle}
                        suggestId={suggestId}
                        onRow={(change) => setVehicle((current) => (current.key === vehicle.key ? change(current) : current))}
                        onRemove={() => setVehicle(newVehicle())}
                        removeLabel={t('permits.vehicle.clear')}
                      />
                    </fieldset>
                    <Button
                      type="button"
                      className="self-end max-md:min-h-11"
                      disabled={isBlankVehicle(vehicle) || vehicle.scan === 'reading' || addVehicle.isPending}
                      onClick={() => addVehicle.mutate(vehicle)}
                    >
                      <Car className="me-1.5 h-4 w-4" aria-hidden />
                      {t('permits.vehicle.add')}
                    </Button>
                  </div>
                )}
              </section>

              {/* Revoke panel */}
              {revokeOpen && (
                <div className="flex flex-col gap-2 rounded-lg border border-destructive/40 p-3">
                  <p className="text-xs text-muted-foreground">{t('permits.revoke.help')}</p>
                  <input
                    className={inputCls}
                    placeholder={t('permits.revoke.reason')}
                    aria-label={t('permits.revoke.reason')}
                    dir="auto"
                    value={revokeReason}
                    autoFocus
                    onChange={(e) => setRevokeReason(e.target.value)}
                  />
                  {permit.renewed_by_id != null && (
                    <label className="flex min-h-11 items-center gap-2 md:min-h-0">
                      <input
                        type="checkbox"
                        className="h-4 w-4 accent-primary"
                        checked={revokeRenewal}
                        onChange={(e) => setRevokeRenewal(e.target.checked)}
                      />
                      {t('permits.revoke.includeRenewal', { no: permit.renewed_by_no ?? permit.renewed_by_id })}
                    </label>
                  )}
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
                    aria-expanded={sendOpen}
                    onClick={() => {
                      setSendOpen((open) => !open)
                      setRenewOpen(false)
                      setRevokeOpen(false)
                    }}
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
                {canEdit && permit.renewed_by_id == null && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setRenewValidity({ value: 1, unit: 'month' })
                      setRenewReason('')
                      setRenewManager(undefined)
                      setRenewOpen((v) => !v)
                      setRevokeOpen(false)
                      setSendOpen(false)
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
                      setSendOpen(false)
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
        {guard.element}
      </DialogContent>
    </DialogRoot>
  )
}

function PermitLink({ text, no, onClick }: { text: string; no?: string | null; onClick: () => void }): React.JSX.Element {
  return (
    <span className="inline-flex items-center gap-1">
      {text}
      <button
        type="button"
        dir="ltr"
        className="min-h-11 rounded-sm font-mono font-medium text-primary underline underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
        onClick={onClick}
      >
        {no}
      </button>
    </span>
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
