import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { WordReopenButton } from '@/components/books/BookWordActions'
import { Button } from '@/components/ui/button'
import { useIsMobile } from '@/lib/useIsMobile'
import { scopedRoleOf } from '@/lib/scopedRole'
import { ForwardToBranchDialog } from '@/components/books/ForwardToBranchDialog'
import { useBookApprovalActions } from '@/components/books/useBookApprovalActions'
import { approverStep } from '@/components/books/reviewers'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { api, ApiError, type ApprovalLogItem } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { bidi } from '@/lib/bidi'
import { useCapabilities } from '@/lib/useCapabilities'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useLeaveGuard } from '@/pages/permits/useLeaveGuard'
import { DecisionReasonForm } from './DecisionReasonForm'
import { RecordDecisionActions } from './RecordDecisionActions'

export type ApprovalActionOutcome = 'signed' | 'returned' | 'rejected' | 'forwarded'

export interface ApprovalPreviewActionsHandle {
  openSign: () => boolean
  openReturn: () => boolean
  openReject: () => boolean
  /** Leave the run by `go`: asks first when typed text would be lost, waits while a decision is sent. */
  leave: (go: () => void) => void
}

export interface ApprovalPreviewActionsProps {
  item: ApprovalLogItem
  onClose: () => void
  reviewOnly?: boolean
  /** Called after the server confirms the decision, before `onClose`. */
  onResolved?: (outcome: ApprovalActionOutcome) => void
  /** Run mode: an unavailable paper says why and offers the next paper. */
  onNextPaper?: () => void
  onInteractionChange?: (busy: boolean, formOpen: boolean) => void
  className?: string
}

/** What the server holds for a step that this signer decided. */
const RECORDED: Partial<Record<string, ApprovalActionOutcome>> = {
  approved: 'signed', returned: 'returned', rejected: 'rejected',
}

type UnavailableReason =
  | 'permission'
  | 'revision'
  | 'decided'
  | 'notYours'
  | 'voided'
  | 'accessLost'
  | 'unavailable'

const UNAVAILABLE_KEYS: Record<UnavailableReason, string> = {
  permission: 'books.approval.runNoPermission',
  revision: 'books.approval.runRevisionChanged',
  decided: 'books.approval.runAlreadyDecided',
  notYours: 'books.approval.runNotYourStep',
  voided: 'books.approval.runVoided',
  accessLost: 'books.approval.runAccessLost',
  unavailable: 'books.approval.runNoLongerSignable',
}

/** The log item is not an authorization snapshot: fetch its exact revision. */
export const ApprovalPreviewActions = forwardRef<ApprovalPreviewActionsHandle, ApprovalPreviewActionsProps>(
function ApprovalPreviewActions(
  { item, onClose, reviewOnly = false, onResolved, onNextPaper, onInteractionChange, className }: ApprovalPreviewActionsProps,
  ref,
): React.JSX.Element | null {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { has } = useCapabilities()
  const mobile = useIsMobile()
  const canApprove = !reviewOnly && has('books.approve')
  const canEdit = item.access_scope === 'full' && !scopedRoleOf(user) && has('books.edit')
  const detail = useQuery({
    queryKey: ['books', 'detail', item.book_id, item.version_id ?? null],
    queryFn: () => api.getBook(item.book_id, item.version_id ?? undefined),
    enabled: canApprove || canEdit,
    meta: { dropOnRefusal: true },
  })
  const book = detail.data
  const live = book?.versions?.at(-1)
  const current = book?.selected_version_id != null
    ? book.versions?.find((version) => version.id === book.selected_version_id)
    : live
  const steps = current?.approval_steps ?? book?.approval_steps ?? []
  // Authority is the server's flag for this exact revision, never a step that
  // still looks pending on the last revision this reader can see.
  const matches = current != null && current.id === live?.id && (item.version_id == null || current.id === item.version_id)
  const canDecide = canApprove && matches && book?.can_sign === true &&
    !book.voided_at && book.approval_state === 'pending'
  const canForward = canDecide && book?.can_forward_to_branch === true
  const isReport = book?.service_id === 'Report'
  const signingBranch = approverStep(steps)?.stage_label === 'branch_manager'
  const [decision, setDecision] = useState<'return' | 'reject' | null>(null)
  const [reason, setReason] = useState('')
  const [signOpen, setSignOpen] = useState(false)
  // The version and its pages, as shown.
  const shown = `${current?.id}:${book?.included_papers_revision}`
  // The revision the open reason form or sign confirmation is for. A refetch
  // that lands another revision, or withdraws the decision, closes both and
  // drops the reason instead of acting on a target it was not opened for.
  const [openFor, setOpenFor] = useState<string | null>(null)
  const [signNote, setSignNote] = useState('')
  // Where the open forwarding goes. It outlives a refresh that no longer offers it.
  const [forwardFor, setForwardFor] = useState<{ bookId: number; versionId: number } | null>(null)
  const forwardOpen = forwardFor !== null
  const [forwardBusy, setForwardBusy] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  const signRef = useRef<HTMLButtonElement>(null)
  const submittingRef = useRef(false)
  const interactionRef = useRef(onInteractionChange)
  const { decideMutation, signMutation } = useBookApprovalActions({
    bookId: item.book_id,
    versionId: current?.id,
    isReport,
    packageRevision: onNextPaper ? book?.included_papers_revision : undefined,
    onDecided: (act) => {
      if (act === 'reject') onResolved?.('rejected')
      else if (act === 'return') onResolved?.('returned')
      onClose()
    },
    onSigned: () => {
      onResolved?.('signed')
      onClose()
    },
  })
  const busy = decideMutation.isPending || signMutation.isPending || forwardBusy || verifying
  const isOpenFor = current != null && openFor === shown
  const formOpen = decision !== null || signOpen || forwardOpen
  const typed = (decision !== null && reason.trim() !== '') || (signOpen && signNote.trim() !== '') || forwardOpen
  // The run is a page of its own, so Back and every link can leave it. The preview dialog is not.
  const running = onNextPaper !== undefined
  const guard = useLeaveGuard(running && typed, running && busy)
  const nextPaper = (): void => { if (onNextPaper) guard.leave(onNextPaper) }

  interactionRef.current = onInteractionChange
  useEffect(() => {
    interactionRef.current?.(busy, formOpen)
  }, [busy, formOpen])
  useEffect(() => () => interactionRef.current?.(false, false), [])

  // Hide actions on any refresh failure, but a transient error does not
  // revoke the cached revision. Never restore a draft after access is lost.
  const accessLost = detail.error instanceof ApiError && [401, 403, 404].includes(detail.error.status)
  if (openFor !== null && (accessLost || !canDecide || openFor !== shown)) {
    setOpenFor(null)
    setDecision(null)
    setReason('')
    setSignOpen(false)
    setSignNote('')
  }

  // No longer theirs to forward. A request already sent is waited for first.
  if (forwardFor && !forwardBusy && (accessLost || !canForward)) setForwardFor(null)

  const openDecision = (act: 'return' | 'reject'): void => {
    if (!current) return
    setReason('')
    setOpenFor(shown)
    setDecision(act)
    requestAnimationFrame(() => reasonRef.current?.focus())
  }

  // While the refresh notice replaces the forms, a shortcut would open one unseen.
  const readable = !detail.isError && !detail.isPending
  useImperativeHandle(ref, () => ({
    openSign: () => {
      if (!readable || !current || !canDecide || busy || signOpen || decision !== null || forwardOpen) return false
      setSignNote('')
      setOpenFor(shown)
      setSignOpen(true)
      return true
    },
    openReturn: () => {
      if (!readable || !current || !canDecide || busy || signOpen || decision !== null || forwardOpen) return false
      openDecision('return')
      return true
    },
    leave: guard.leave,
    openReject: () => {
      if (!readable || !current || !canDecide || busy || signOpen || decision !== null || forwardOpen) return false
      openDecision('reject')
      return true
    },
  }))

  // A lost reply can hide a decision the server did record. Ask before offering it again.
  const checkOutcome = (): void => {
    if (!onNextPaper) return
    setVerifying(true)
    void detail.refetch().then(({ data }) => {
      setVerifying(false)
      const version = data?.versions?.find(({ id }) => id === current?.id)
      const mine = (version?.approval_steps ?? []).findLast((step) => step.assignee_user_id === user?.id && step.kind !== 'reviewer')
      const recorded = mine && RECORDED[mine.state]
      if (!recorded) return
      toast.success(t('books.approval.runRecorded'), { reference: data?.ref_number })
      onResolved?.(recorded)
    })
  }

  const submitDecision = (act: 'return' | 'reject'): void => {
    if (!isOpenFor || submittingRef.current || busy) return
    submittingRef.current = true
    decideMutation.mutate(
      { act, note: reason.trim() },
      { onSettled: () => { submittingRef.current = false }, onError: checkOutcome },
    )
  }

  const submitSign = (note: string | undefined): void => {
    if (!isOpenFor || submittingRef.current || busy) return
    submittingRef.current = true
    signMutation.mutate(note, { onSettled: () => { submittingRef.current = false }, onError: checkOutcome })
  }

  const unavailableNotice = (reasonKey: UnavailableReason): React.JSX.Element => (
    <div
      role="alert"
      className={cn(
        'max-h-[44dvh] shrink-0 space-y-2 overflow-y-auto border-t border-hairline px-4 py-3 text-sm',
        className,
      )}
    >
      <p>{t(UNAVAILABLE_KEYS[reasonKey])}</p>
      {onNextPaper && (
        <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={nextPaper}>
          {t('books.approval.runNextPaper')}
        </Button>
      )}
    </div>
  )

  const renderActions = (): React.JSX.Element | null => {
    if (!canApprove && !canEdit) {
      return onNextPaper ? unavailableNotice('permission') : null
    }
    if (detail.isError) {
      if (accessLost && onNextPaper) return unavailableNotice('accessLost')
      return (
        <div role="alert" className="flex flex-wrap items-center gap-2 border-t border-hairline px-4 py-2 text-sm">
          {t('books.approvals.detailError')}
          <Button type="button" size="sm" variant="outline" onClick={() => void detail.refetch()}>{t('common.retry')}</Button>
          {onNextPaper && (
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={nextPaper}>
              {t('books.approval.runNextPaper')}
            </Button>
          )}
        </div>
      )
    }
    if (detail.isPending) return null
    if (!book || !current) {
      return onNextPaper ? unavailableNotice('unavailable') : null
    }
    if (!matches) {
      return onNextPaper ? unavailableNotice('revision') : null
    }
    if (book.voided_at) {
      return onNextPaper ? unavailableNotice('voided') : null
    }
    const word = canEdit && book.can_write && book.access_scope === 'full' && current.docx_url && (
      <WordReopenButton book={book} isMobile={mobile} />
    )
    if (!canDecide) {
      if (onNextPaper) {
        const reasonKey: UnavailableReason = !canApprove
          ? 'permission'
          : book.approval_state !== 'pending'
            ? 'decided'
            : book.can_sign !== true
              ? 'notYours'
              : 'unavailable'
        return unavailableNotice(reasonKey)
      }
      return word ? <div className="px-4 py-2 empty:hidden">{word}</div> : null
    }

    return (
      <div className={cn('max-h-[44dvh] shrink-0 space-y-2 overflow-y-auto border-t border-hairline px-4 py-3', className)}>
        {!busy && !decision && word}
        <RecordDecisionActions
          busy={busy}
          pending={signMutation.isPending ? 'sign' : decideMutation.isPending && decideMutation.variables?.act !== 'note' ? decideMutation.variables?.act : null}
          review={isReport}
          canForwardToBranch={canForward}
          onForward={() => setForwardFor({ bookId: book.id, versionId: current.id })}
          onReturn={() => openDecision('return')}
          onReject={() => openDecision('reject')}
          onSign={() => { setSignNote(''); setOpenFor(shown); setSignOpen(true) }}
          signButtonRef={signRef}
        />
        {decision && (
          <DecisionReasonForm
            act={decision}
            reason={reason}
            reasonValid={reason.trim().length > 0}
            busy={busy}
            allowMarks={false}
            inputRef={reasonRef}
            onReasonChange={setReason}
            onCancel={() => setDecision(null)}
            onConfirm={(act) => { submitDecision(act) }}
          />
        )}
        <ConfirmDialog
          open={signOpen && isOpenFor}
          onOpenChange={setSignOpen}
          title={t(isReport ? 'books.approval.reviewConfirmTitle' : 'books.approval.signConfirmTitle')}
          description={
            <div className="space-y-3">
              <p>{t(isReport ? 'books.approval.reviewConfirmBody' : 'books.approval.signConfirmBody', {
                ref: bidi(book.ref_number), version: current.version_no, subject: bidi(book.subject ?? ''),
              })}</p>
              {signingBranch && (
                <label className="block space-y-1 text-start">
                  <span>{t('books.approval.branchNotes')}</span>
                  <textarea dir="auto" rows={3} maxLength={1000} value={signNote} onChange={(event) => setSignNote(event.target.value)} className="block w-full rounded-lg border border-hairline bg-background px-3 py-2 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
                </label>
              )}
            </div>
          }
          confirmLabel={t(canForward ? 'books.fleetReporter.approveFinish' : isReport ? 'books.approval.markReviewed' : 'books.approval.signApprove')}
          onConfirm={() => { if (isOpenFor) submitSign(signingBranch ? signNote : undefined) }}
          returnFocusRef={signRef}
        />
      </div>
    )
  }

  return (
    <>
      {renderActions()}
      {/* Outside the actions, so that a failed refresh in between does not empty it. */}
      {forwardFor && (
        <ForwardToBranchDialog
          bookId={forwardFor.bookId}
          versionId={forwardFor.versionId}
          onClose={() => { setForwardFor(null); setForwardBusy(false) }}
          onForwarded={() => {
            setForwardFor(null)
            setForwardBusy(false)
            onResolved?.('forwarded')
            onClose()
          }}
          onBusyChange={setForwardBusy}
        />
      )}
      {guard.element}
    </>
  )
})
