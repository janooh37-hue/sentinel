/**
 * Records inner tab.
 *
 * Desktop (≥ md): the Annual Report view (`report/LeavesReport`) — masthead,
 * figure folio, insight line, register table. It owns its own fetch and
 * loading / empty / error states.
 *
 * Mobile (< md): a paged, virtualized list with a detail drawer. The full
 * report is loaded on a phone only when the user opens the print view.
 *
 * While a detail has unsaved work, keep its current register and detail
 * mounted. Resume following the viewport once that work is done.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useCapabilities } from '@/lib/useCapabilities'
import { useSearchParam, useUrlOverlay } from '@/lib/urlState'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'

import { api, type LeaveRead } from '@/lib/api'
import { splitBilingual } from '@/lib/bilingualValue'
import { Button } from '@/components/ui/button'
import { NotifyEmployeeToggle } from '@/components/notify/NotifyEmployeeToggle'
import { EmptyState } from '@/components/ui/empty-state'
import { actionsFor, canonStatus, displayState, lifecycleGroup } from './lifecycle'
import { leaveApprovalEvent, useApprovalNotify } from './approvalNotify'
import { LEAVE_DELETE_CAP, LEAVE_EDIT_CAP, useLeaveDecisionActions } from './useLeaveDecisionActions'
import { NationalServiceDialog } from './NationalServiceDialog'
import { NsControls } from './NsControls'
import { AmendLeaveDialog } from './AmendLeaveDialog'
import { EditLeaveDialog } from './EditLeaveDialog'
import { ReturnFormDialog } from './ReturnFormDialog'
import { StatusBadge } from './StatusBadge'
import { LeaveDetailDraftContext, useRetainLeaveDetail } from './leaveDetailDraft'
import { leaveEmployeeName } from './leaveEmployeeName'
import { useLeaveSnapshot } from './useLeaveSnapshot'
import { LeaveRefreshNotice } from './LeaveRefreshNotice'
import { LeavePaperPreview } from './LeavePaperPreview'
import { LeavesReport } from './report/LeavesReport'
import { dateLocale, fmtDayMonthYear } from './report/fmt'
import { SendButton } from '@/components/notify/SendButton'
import { MobileLeavePrintReport, MobileLeaveRecords } from './MobileLeaveRecords'

// Use Tailwind's md boundary for this tab, including the browser's default font
// size in media queries. The app shell intentionally has its own px boundary.
const COMPACT_QUERY = '(width < 48rem)'

function useCompactLeaveRecords(): boolean {
  const [compact, setCompact] = useState(() => typeof window !== 'undefined' && window.matchMedia(COMPACT_QUERY).matches)
  useEffect(() => {
    const media = window.matchMedia(COMPACT_QUERY)
    // Print media can report the paper width. Keep the selected screen view
    // mounted through the whole print job, including its sort and scope.
    let printing = false
    const update = () => {
      if (!printing && !window.matchMedia('print').matches) setCompact(media.matches)
    }
    const before = () => { printing = true }
    const after = () => { printing = false; update() }
    media.addEventListener('change', update)
    window.addEventListener('beforeprint', before)
    window.addEventListener('afterprint', after)
    update()
    return () => {
      media.removeEventListener('change', update)
      window.removeEventListener('beforeprint', before)
      window.removeEventListener('afterprint', after)
    }
  }, [])
  return compact
}

// ─── LeaveDetailDrawer ───────────────────────────────────────────────────────

function LeaveDetailDrawer({
  leaveId,
  onClose,
}: {
  leaveId: number
  onClose: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const { has } = useCapabilities()
  const canEdit = has(LEAVE_EDIT_CAP)
  const canDelete = has(LEAVE_DELETE_CAP)
  const notesId = useId()
  const [draftNotes, setDraftNotes] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [returnOpen, setReturnOpen] = useState(false)
  const [amendOpen, setAmendOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)

  const today = new Date().toISOString().slice(0, 10)

  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      if (e.defaultPrevented || e.key !== 'Escape' || editOpen || amendOpen || returnOpen) return
      if (confirmDelete) setConfirmDelete(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, editOpen, amendOpen, returnOpen, confirmDelete])

  const detailQuery = useLeaveSnapshot(['leave', leaveId], () => api.getLeave(leaveId))
  const leave = detailQuery.data
  const approvalNotify = useApprovalNotify(leave?.leave_type ?? '')
  const savedNotes = leave?.notes ?? ''
  const notes = draftNotes ?? savedNotes
  if (leave && draftNotes === savedNotes) setDraftNotes(null)

  const { updateMutation, deleteMutation } = useLeaveDecisionActions({
    leaveId,
    employeeId: leave?.employee_id ?? '',
    onDeleted: onClose,
  })

  // Lifecycle-driven actions (derived from the loaded leave detail).
  const isNs = leave ? lifecycleGroup(leave.leave_type) === 'ns' : false
  const hasCertificate = !!leave?.certificate_path
  const acts = canEdit && leave ? actionsFor(leave.leave_type, leave.status, leave.end_date, today, hasCertificate) : []
  const hasRequestActions =
    acts.includes('approve') || acts.includes('reject') || acts.includes('cancel')
  useRetainLeaveDetail(!!leave && (
    (hasRequestActions && notes !== savedNotes) ||
    (acts.includes('approve') && approvalNotify.hasChoice) ||
    (acts.includes('edit') && editOpen) ||
    (acts.includes('amend') && amendOpen) ||
    (acts.includes('return') && returnOpen) ||
    (canDelete && confirmDelete) ||
    updateMutation.isPending || deleteMutation.isPending
  ))
  const sendEvent = leaveApprovalEvent(leave?.leave_type ?? '')
  const awaitingCert =
    leave != null &&
    isNs &&
    displayState(leave.leave_type, leave.status, leave.end_date, today, hasCertificate) === 'AwaitingCertificate'

  return (
    <>
    {/* Overlay */}
    <div
      className="fixed inset-0 z-50 flex justify-end"
      data-print-hide
      role="dialog"
      aria-modal="true"
      aria-label={t('leaves.columns.id') + ' ' + String(leaveId)}
    >
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/30"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Sheet */}
      <div className="relative z-10 flex h-full w-full max-w-md flex-col overflow-y-auto bg-background shadow-xl">
        <div className="flex items-center justify-between border-b border-hairline bg-surface px-5 py-4">
          <h2 className="text-base font-semibold text-foreground">
            <span className="font-mono">#{leaveId}</span>
            <span className="ms-2 text-muted-foreground">{t('leaves.columns.id')}</span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full p-2 text-muted-foreground hover:bg-surface-tinted hover:text-foreground"
            aria-label={t('common.close')}
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>
        </div>

        {detailQuery.isPending ? (
          <div role="status" className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : !leave ? (
          <div role="alert" className="p-5">
            <EmptyState message={t('common.loadError')} actionLabel={t('common.retry')} onAction={() => void detailQuery.refetch()} />
          </div>
        ) : (
          <div className="flex flex-1 flex-col gap-5 p-5">
            {detailQuery.refreshFailed && <LeaveRefreshNotice retry={() => void detailQuery.refetch()} />}
            {/* Fields */}
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
              <div className="col-span-2 flex flex-col gap-0.5">
                <dt className="text-[0.7em] font-semibold uppercase tracking-[0.1em] text-muted-foreground rtl:tracking-normal">
                  {t('leaves.report.filed')}
                </dt>
                <dd className="flex flex-col items-start gap-2 text-[0.9em]">
                  <bdi dir="ltr" className="font-mono tabular-nums">
                    {fmtDayMonthYear(leave.created_at, dateLocale(i18n.language))}
                  </bdi>
                  {leave.submitted_by_g ? (
                    <span className="inline-flex items-baseline gap-1 text-muted-foreground">
                      <span>{t('leaves.report.submittedBy')}</span>
                      <bdi dir="ltr" className="font-mono tabular-nums">{leave.submitted_by_g}</bdi>
                    </span>
                  ) : null}
                </dd>
              </div>
              {([
                ['leaves.columns.employee', leaveEmployeeName(leave, i18n.language)],
                ['leaves.columns.leaveType', t(`leaves.type.${leave.leave_type}`, { defaultValue: splitBilingual(leave.leave_type, i18n.language) })],
                ['leaves.columns.startDate', leave.start_date],
                ['leaves.columns.endDate', leave.end_date],
                ['leaves.columns.days', String(leave.days)],
                ['leaves.columns.status', undefined],
              ] as Array<[string, string | undefined]>).map(([labelKey, val]) => (
                <div key={labelKey} className="flex flex-col gap-0.5">
                  <dt className="text-[0.7em] font-semibold uppercase tracking-[0.1em] text-muted-foreground">
                    {t(labelKey)}
                  </dt>
                  <dd>
                    {labelKey === 'leaves.columns.status' ? (
                      <StatusBadge status={leave.status} leaveType={leave.leave_type} endDate={leave.end_date} hasCertificate={hasCertificate} />
                    ) : (
                      <bdi className="font-medium tabular-nums [overflow-wrap:anywhere]">{val}</bdi>
                    )}
                  </dd>
                </div>
              ))}
            </dl>

            {/* Notes — shown for request actions */}
            {hasRequestActions && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor={notesId} className="text-xs font-semibold text-muted-foreground">
                  {t('leaves.report.notes')}
                </label>
                <textarea
                  id={notesId}
                  rows={3}
                  value={notes}
                  onChange={(e) => setDraftNotes(e.target.value === savedNotes ? null : e.target.value)}
                  className="rounded-md border border-hairline bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                {acts.includes('cancel') && (
                  <p className="text-[0.72em] text-muted-foreground">
                    {t('leaves.report.cancelReasonHint')}
                  </p>
                )}
              </div>
            )}

            {/* Approve-only notify opt-out */}
            {acts.includes('approve') && (
              <NotifyEmployeeToggle
                checked={approvalNotify.checked}
                onChange={approvalNotify.onChange}
                label={t('leaves.notify.label')}
              />
            )}

            {/* Request action buttons: Edit / Approve / Reject / Cancel */}
            {hasRequestActions && (
              <div className="flex flex-wrap gap-2">
                {acts.includes('edit') && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setEditOpen(true)}
                    disabled={updateMutation.isPending}
                    className="rounded-full"
                  >
                    {t('leaves.edit.action')}
                  </Button>
                )}
                {acts.includes('approve') && (
                  <Button
                    size="sm"
                    onClick={() =>
                      updateMutation.mutate({ status: 'Approved', n: notes, notify: approvalNotify.field })
                    }
                    disabled={updateMutation.isPending}
                    className="rounded-full"
                  >
                    {t('leaves.actions.approve')}
                  </Button>
                )}
                {acts.includes('reject') && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => updateMutation.mutate({ status: 'Rejected', n: notes })}
                    disabled={updateMutation.isPending}
                    className="rounded-full"
                  >
                    {t('leaves.actions.reject')}
                  </Button>
                )}
                {acts.includes('cancel') && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => updateMutation.mutate({ status: 'Cancelled', n: notes })}
                    disabled={updateMutation.isPending || !notes.trim()}
                    className="rounded-full"
                  >
                    {t('leaves.report.cancel')}
                  </Button>
                )}
              </div>
            )}

            {/* File return form */}
            {acts.includes('return') && (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  onClick={() => setReturnOpen(true)}
                  className="rounded-full"
                >
                  {t('leaves.report.fileReturn')}
                </Button>
              </div>
            )}

            {/* Edit leave — post-approval date amendment for request kinds */}
            {acts.includes('amend') && (
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setAmendOpen(true)}
                  className="rounded-full"
                >
                  {t('leaves.amend.action')}
                </Button>
              </div>
            )}

            {/* Notify (WhatsApp → SMS fallback) */}
            {canonStatus(leave.status) === 'Approved' && (
              <SendButton eventType={sendEvent} recordId={leave.id} />
            )}
            {(!!leave.return_date || !!leave.return_doc_path) && (
              <SendButton eventType="duty_resumption" recordId={leave.id} />
            )}

            {/* NS controls: Delay / Extend / Certificate.
                Also rendered for Completed NS rows with a certificate so the
                user can always access View certificate. */}
            {isNs && (acts.length > 0 || hasCertificate) && (
              <div className="border-t border-hairline pt-3">
                <NsControls
                  row={leave}
                  canEdit={acts.includes('delay')}
                  hasCertificate={hasCertificate}
                  awaitingCert={awaitingCert}
                />
              </div>
            )}

            {/* Delete */}
            {canDelete && <div className="mt-auto border-t border-hairline pt-4">
              {confirmDelete ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-full text-sm font-medium text-foreground">
                    {t('leaves.actions.confirmDelete')}
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    autoFocus
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-full"
                  >
                    {t('common.cancel')}
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => deleteMutation.mutate()}
                    disabled={deleteMutation.isPending}
                  >
                    {t('leaves.actions.softDelete')}
                  </Button>
                </div>
              ) : (
                <Button
                  variant="ghost"
                  size="sm"
                  className="rounded-full text-accent hover:text-accent"
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('common.delete')}
                </Button>
              )}
            </div>}
          </div>
        )}
      </div>
    </div>
    {leave && acts.includes('return') && (
      <ReturnFormDialog
        open={returnOpen}
        leave={leave}
        onOpenChange={setReturnOpen}
      />
    )}
    {leave && acts.includes('amend') && (
      <AmendLeaveDialog open={amendOpen} leave={leave} onOpenChange={setAmendOpen} />
    )}
    {leave && acts.includes('edit') && (
      <EditLeaveDialog
        open={editOpen}
        leave={leave}
        onOpenChange={setEditOpen}
        onEdited={() => {
          const updatedNotes = queryClient.getQueryData<LeaveRead>(['leave', leaveId])?.notes ?? ''
          // A date-only edit must not discard an unsaved decision reason.
          if (updatedNotes !== savedNotes) setDraftNotes(null)
        }}
      />
    )}
    </>
  )
}

// ─── TabRecords ──────────────────────────────────────────────────────────────
export function TabRecords(): React.JSX.Element {
  const [params, setSearchParams] = useSearchParams()
  const { state } = useLocation()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const { value: detailValue, open: openDetail, close: closeDetail } = useUrlOverlay('open', ['papers'])
  const [papers, setPapers] = useSearchParam('papers')
  const { value: actionValue, close: closeAction } = useUrlOverlay('action')
  const { value: reportView, open: openReport, close: closeReport } = useUrlOverlay('view')
  const compactViewport = useCompactLeaveRecords()

  const requestedId = Number(detailValue)
  const selectedId = Number.isSafeInteger(requestedId) && requestedId > 0 ? requestedId : null
  const previewing = selectedId !== null && papers === '1' && reportView !== 'report'
  const showDetails = useCallback(() => setPapers(null), [setPapers])
  const [heldLayout, setHeldLayout] = useState<{ id: number | null; compact: boolean; drafts: number } | null>(null)
  const compact = heldLayout?.id === selectedId ? heldLayout.compact : compactViewport
  // Multiple controls in the same detail can be active (e.g. NS dates and
  // delete confirmation). One control closing must not release the others.
  const retain = useCallback(() => {
    setHeldLayout((held) => held?.id === selectedId
      ? { ...held, drafts: held.drafts + 1 }
      : { id: selectedId, compact, drafts: 1 })
    return () => setHeldLayout((held) => {
      if (held?.id !== selectedId) return held
      return held.drafts === 1 ? null : { ...held, drafts: held.drafts - 1 }
    })
  }, [selectedId, compact])
  const draftLayout = useMemo(() => ({ compactViewport, retain }), [compactViewport, retain])

  const previewInvoker = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (previewing) return
    if (selectedId === null) previewInvoker.current?.focus({ preventScroll: true })
    previewInvoker.current = null
  }, [previewing, selectedId])

  const selectRecord = useCallback((id: number | null, previewButton?: HTMLButtonElement) => {
    if (previewButton) previewInvoker.current = previewButton
    if (id === null) closeDetail()
    else if (detailValue === null) openDetail(String(id), { papers: previewButton ? '1' : null })
    else {
      // A deep link isn't a pushed overlay. Switching rows must not make
      // closing the new row reopen the original one.
      const next = new URLSearchParams(params)
      next.set('open', String(id))
      if (previewButton) next.set('papers', '1')
      else next.delete('papers')
      setSearchParams(next, { replace: true, state })
    }
  }, [closeDetail, detailValue, openDetail, params, setSearchParams, state])
  const recordDrawer = (id: number): React.JSX.Element =>
    <LeaveDetailDrawer key={id} leaveId={id} onClose={closeDetail} />

  useEffect(() => {
    if (detailValue !== null && selectedId === null) closeDetail()
  }, [closeDetail, detailValue, selectedId])

  useEffect(() => {
    if (actionValue === 'ns-new' && !capabilitiesLoading && !has('leaves.create')) {
      closeAction()
    }
  }, [actionValue, capabilitiesLoading, closeAction, has])

  return (
    <div inert={previewing} className="flex h-full flex-col gap-2 overflow-hidden px-4 pb-6 pt-3 md:gap-3 md:px-6 md:pt-4">
      <LeaveDetailDraftContext.Provider value={draftLayout}>
        {reportView === 'report' ? (
          <MobileLeavePrintReport onBack={closeReport} />
        ) : compact ? (
          <>
            <MobileLeaveRecords onRowClick={selectRecord} onShowReport={() => openReport('report', { open: null })} />
            {!previewing && selectedId !== null && recordDrawer(selectedId)}
          </>
        ) : (
          <div className="h-full overflow-auto">
            <LeavesReport
              openId={previewing ? null : selectedId}
              onOpenChange={selectRecord}
              renderUnlistedRecord={recordDrawer}
              retainOpenDetail={heldLayout?.id === selectedId}
            />
          </div>
        )}
      </LeaveDetailDraftContext.Provider>

      {previewing && (
        <LeavePaperPreview key={selectedId} leaveId={selectedId} onDetails={showDetails} onClose={closeDetail} />
      )}
      <NationalServiceDialog
        open={!previewing && actionValue === 'ns-new' && !capabilitiesLoading && has('leaves.create')}
        onClose={closeAction}
        onCreated={(id) => {
          setSearchParams((prev) => {
            const next = new URLSearchParams(prev)
            next.delete('action')
            next.set('open', String(id))
            return next
          }, { replace: true, state: null })
        }}
      />
    </div>
  )
}
