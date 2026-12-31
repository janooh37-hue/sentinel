import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { SigningClosingNotice } from '@/components/books/SigningClosingNotice'
import { useSigningClosing } from '@/components/books/useSigningClosing'
import { WordReopenButton, type WordReopenTrigger } from '@/components/books/BookWordActions'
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
  /** A failed read leaves the paper for later; only a confirmed refusal retires it. */
  onNextPaper?: (status: 'skipped' | 'unavailable') => void
  onInteractionChange?: (busy: boolean, formOpen: boolean) => void
  /** False until the pages to be signed are on screen. */
  pagesShown?: boolean
  /** `bar`: lays its parts out in the caller's wrapping flex row instead of a panel. */
  layout?: 'panel' | 'bar'
  /** The caller shows "Edit in Word" itself, beside the paper. Must be stable. */
  onWordTrigger?: (trigger: WordReopenTrigger | null) => void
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
  { item, onClose, reviewOnly = false, onResolved, onNextPaper, onInteractionChange, pagesShown = true, layout = 'panel', onWordTrigger }: ApprovalPreviewActionsProps,
  ref,
): React.JSX.Element | null {
  const bar = layout === 'bar'
  const { t } = useTranslation()
  const { user } = useAuth()
  const { has, isLoading: loadingCapabilities, isPaused, retry: retryCapabilities } = useCapabilities()
  const mobile = useIsMobile()
  const canApprove = !reviewOnly && has('books.approve')
  const canEdit = item.access_scope === 'full' && !scopedRoleOf(user) && (has('books.edit') || has('books.author'))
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
  const [discardReason, setDiscardReason] = useState(false)
  const clearDecision = (): void => {
    setDecision(null)
    setReason('')
    setDiscardReason(false)
  }
  // The version and its pages, as shown.
  const shown = `${current?.id}:${book?.included_papers_revision}`
  // The revision the open reason form or sign confirmation is for. A refetch
  // that lands another revision, or withdraws the decision, closes both and
  // drops the reason instead of acting on a target it was not opened for.
  const [openFor, setOpenFor] = useState<number | null>(null)
  // A signature is for these pages: other pages close the question, not the typed note.
  const [signFor, setSignFor] = useState<string | null>(null)
  const signOpen = signFor !== null
  // A paper written in Word: its fields are empty and the typed closing is the author's.
  const wordClosing = !isReport && current?.has_fields === false
  const signingClosing = useSigningClosing(item.book_id, current?.id, wordClosing, signOpen)
  const [signNote, setSignNote] = useState('')
  // Where the open forwarding goes. It outlives a refresh that no longer offers it.
  const [forwardFor, setForwardFor] = useState<{ bookId: number; versionId: number } | null>(null)
  const forwardOpen = forwardFor !== null
  const [forwardTyped, setForwardTyped] = useState(false)
  const [checking, setChecking] = useState<{
    versionId: number
    stepId: number
    expected: ApprovalActionOutcome
  } | null>(null)
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  const signRef = useRef<HTMLButtonElement>(null)
  const submittingRef = useRef(false)
  const interactionRef = useRef(onInteractionChange)
  const { decideMutation, signMutation, forwardMutation } = useBookApprovalActions({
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
    onForwarded: () => {
      setForwardFor(null)
      onResolved?.('forwarded')
      onClose()
    },
  })
  // An offline read is paused, not finished. Its cached pending step is not an answer.
  const verifying = checking !== null && (!detail.isError || detail.fetchStatus !== 'idle')
  const busy = decideMutation.isPending || signMutation.isPending || forwardMutation.isPending || verifying
  const isOpenFor = current != null && openFor === current.id
  const formOpen = decision !== null || signOpen || forwardOpen
  const typed = reason.trim() !== '' || signNote.trim() !== '' || (forwardOpen && forwardTyped)
  // The run is a page of its own, so Back and every link can leave it. The preview dialog is not.
  const running = onNextPaper !== undefined
  const guard = useLeaveGuard(running && typed, running && busy)
  const nextPaper = (): void => {
    const status = detail.isError && !accessLost ? 'skipped' : 'unavailable'
    if (onNextPaper) guard.leave(() => onNextPaper(status))
  }

  interactionRef.current = onInteractionChange
  useEffect(() => {
    interactionRef.current?.(busy, formOpen)
  }, [busy, formOpen])
  useEffect(() => () => interactionRef.current?.(false, false), [])

  // Hide actions on any refresh failure, but a transient error does not
  // revoke the cached revision. Never restore a draft after access is lost.
  const accessLost = detail.error instanceof ApiError && [401, 403, 404].includes(detail.error.status)
  if (openFor !== null && (accessLost || !canDecide || openFor !== current?.id)) {
    setOpenFor(null)
    clearDecision()
    setSignFor(null)
    setSignNote('')
  }
  if (signFor !== null && (signFor !== shown || !pagesShown)) setSignFor(null)
  // No longer theirs to forward. A request already sent keeps its form unless access is gone.
  if (forwardFor && (accessLost || (!canForward && !forwardMutation.isPending))) setForwardFor(null)

  const openDecision = (act: 'return' | 'reject'): void => {
    if (!current) return
    setOpenFor(current.id)
    setDecision(act)
    requestAnimationFrame(() => reasonRef.current?.focus())
  }

  const openSign = (): void => {
    if (!current) return
    setOpenFor(current.id)
    setSignFor(shown)
  }

  // While the refresh notice replaces the forms, a shortcut would open one unseen.
  const readable = !detail.isError && !detail.isPending
  useImperativeHandle(ref, () => ({
    openSign: () => {
      if (!pagesShown || !readable || !current || !canDecide || busy || signOpen || decision !== null || forwardOpen) return false
      openSign()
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
  const checkOutcome = (expected: ApprovalActionOutcome): void => {
    const step = approverStep(steps)
    if (!running || !current || !step) return
    setChecking({ versionId: current.id, stepId: step.id, expected })
    void detail.refetch()
  }

  // A failed verification is not a verdict. Reconcile the same step on the
  // next successful read, whether from Retry or a background refresh.
  useEffect(() => {
    if (!checking || !detail.isSuccess || detail.fetchStatus !== 'idle') return
    setChecking(null)
    const version = book?.versions?.find(({ id }) => id === checking.versionId)
    const chain = version?.approval_steps ?? []
    const mine = chain.find((step) => step.id === checking.stepId && step.assignee_user_id === user?.id)
    if (!mine) return
    const forwarded = mine.stage_label === 'line_manager' && mine.state === 'approved' &&
      chain.some((step) => step.stage_label === 'branch_manager' && step.step_order > mine.step_order)
    const recorded = forwarded ? 'forwarded' : RECORDED[mine.state]
    if (recorded !== checking.expected) return
    toast.success(t('books.approval.runRecorded'), { reference: book?.ref_number })
    onResolved?.(recorded)
  }, [checking, detail.isSuccess, detail.fetchStatus, book, user?.id, onResolved, t])

  const submitDecision = (act: 'return' | 'reject'): void => {
    if (!isOpenFor || submittingRef.current || busy) return
    submittingRef.current = true
    decideMutation.mutate(
      { act, note: reason.trim() },
      { onSettled: () => { submittingRef.current = false }, onError: () => checkOutcome(act === 'reject' ? 'rejected' : 'returned') },
    )
  }

  const submitSign = (note: string | undefined): void => {
    if (!isOpenFor || signFor !== shown || !pagesShown || submittingRef.current || busy) return
    submittingRef.current = true
    signMutation.mutate(
      { note, confirmedClosing: signingClosing.confirmed },
      { onSettled: () => { submittingRef.current = false }, onError: () => checkOutcome('signed') },
    )
  }

  const unavailableNotice = (reasonKey: UnavailableReason): React.JSX.Element => (
    <div
      role="alert"
      className={cn(
        'text-sm',
        bar ? 'order-first flex basis-full flex-wrap items-center justify-between gap-2 px-1.5 pb-1' : 'max-h-[44dvh] shrink-0 space-y-2 overflow-y-auto border-t border-hairline px-4 py-3',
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
    if (running && (loadingCapabilities || isPaused)) return <p role="status">{t('common.loading')}</p>
    if (running && retryCapabilities) {
      return (
        <div role="alert">
          {t('common.loadError')}
          <Button type="button" variant="outline" onClick={retryCapabilities}>{t('common.retry')}</Button>
        </div>
      )
    }
    if (!canApprove && !canEdit) {
      return onNextPaper ? unavailableNotice('permission') : null
    }
    if (detail.isError) {
      if (accessLost && onNextPaper) return unavailableNotice('accessLost')
      return (
        <div role="alert" className={cn('flex flex-wrap items-center gap-2 text-sm', bar ? 'order-first basis-full px-1.5 pb-1' : 'border-t border-hairline px-4 py-2')}>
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
      <WordReopenButton book={book} isMobile={mobile} hideTrigger={onWordTrigger !== undefined} onTriggerChange={onWordTrigger} />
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
      <div className={bar ? 'contents' : 'max-h-[44dvh] shrink-0 space-y-2 overflow-y-auto border-t border-hairline px-4 py-3'}>
        {bar && (
          <div role="status" className="sr-only">{pagesShown ? '' : t('books.approval.runLoadingPages')}</div>
        )}
        {/* Word cannot run on a phone: in a signing run that space belongs to the paper. */}
        {!busy && !decision && !(mobile && onNextPaper) && word}
        <RecordDecisionActions
          layout={layout}
          busy={busy}
          pending={signMutation.isPending ? 'sign' : decideMutation.isPending && decideMutation.variables?.act !== 'note' ? decideMutation.variables?.act : null}
          review={isReport}
          canForwardToBranch={canForward}
          onForward={() => setForwardFor({ bookId: book.id, versionId: current.id })}
          onReturn={() => openDecision('return')}
          onReject={() => openDecision('reject')}
          onSign={openSign}
          signDisabled={!pagesShown}
          signButtonRef={signRef}
        />
        {!bar && !pagesShown && <p role="status" className="text-xs text-muted-foreground">{t('books.approval.runLoadingPages')}</p>}
        {decision && (
          <div className={bar ? 'order-first basis-full px-1.5 pb-1 pt-1' : undefined}>
            <DecisionReasonForm
              act={decision}
              reason={reason}
              reasonValid={reason.trim().length > 0}
              busy={busy}
              allowMarks={false}
              inputRef={reasonRef}
              onReasonChange={setReason}
              onCancel={() => { if (reason.trim()) setDiscardReason(true); else clearDecision() }}
              onConfirm={(act) => { submitDecision(act) }}
            />
            <ConfirmDialog
              open={discardReason}
              onOpenChange={setDiscardReason}
              title={t('permits.form.discardTitle')}
              description={t('permits.form.discardHelp')}
              confirmLabel={t('permits.form.discard')}
              destructive
              onConfirm={clearDecision}
            />
          </div>
        )}
        <ConfirmDialog
          open={signOpen && isOpenFor && pagesShown}
          onOpenChange={(open) => { if (!open) setSignFor(null) }}
          title={t(isReport ? 'books.approval.reviewConfirmTitle' : 'books.approval.signConfirmTitle')}
          description={
            <div className="space-y-3">
              <p>{t(isReport ? 'books.approval.reviewConfirmBody' : 'books.approval.signConfirmBody', {
                ref: bidi(book.ref_number), version: current.version_no, subject: bidi(book.subject ?? ''),
              })}</p>
              {wordClosing && <SigningClosingNotice closing={signingClosing} />}
              {signingBranch && (
                <label className="block space-y-1 text-start">
                  <span>{t('books.approval.branchNotes')}</span>
                  <textarea dir="auto" rows={3} maxLength={1000} value={signNote} onChange={(event) => setSignNote(event.target.value)} className="block w-full rounded-lg border border-hairline bg-background px-3 py-2 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
                </label>
              )}
            </div>
          }
          confirmLabel={t(canForward ? 'books.fleetReporter.approveFinish' : isReport ? 'books.approval.markReviewed' : 'books.approval.signApprove')}
          confirmDisabled={!signingClosing.ready}
          onConfirm={() => { if (isOpenFor && signingClosing.ready) submitSign(signingBranch ? signNote : undefined) }}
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
          onClose={() => setForwardFor(null)}
          onTypedChange={setForwardTyped}
          mutation={forwardMutation}
          onFailure={() => checkOutcome('forwarded')}
          verifying={verifying}
          retryCheck={checking && detail.isError ? () => void detail.refetch() : undefined}
        />
      )}
      {guard.element}
    </>
  )
})
