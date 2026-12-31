import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { SigningClosingNotice } from '@/components/books/SigningClosingNotice'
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
import { DecisionReasonForm } from './DecisionReasonForm'
import { RecordDecisionActions } from './RecordDecisionActions'

/** The log item is not an authorization snapshot: fetch its exact revision. */
export function ApprovalPreviewActions({ item, onClose, reviewOnly = false }: { item: ApprovalLogItem; onClose: () => void; reviewOnly?: boolean }): React.JSX.Element | null {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { has } = useCapabilities()
  const mobile = useIsMobile()
  const canApprove = !reviewOnly && has('books.approve')
  const canEdit = item.access_scope === 'full' && !scopedRoleOf(user) && (has('books.edit') || has('books.author'))
  const detail = useQuery({
    queryKey: ['books', 'detail', item.book_id, item.version_id ?? null],
    queryFn: () => api.getBook(item.book_id, item.version_id ?? undefined),
    enabled: canApprove || canEdit,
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
  // The revision the open reason form or sign confirmation is for. A refetch
  // that lands another revision, or withdraws the decision, closes both and
  // drops the reason instead of acting on a target it was not opened for.
  const [openFor, setOpenFor] = useState<number | null>(null)
  const [signNote, setSignNote] = useState('')
  const [forwardOpen, setForwardOpen] = useState(false)
  const reasonRef = useRef<HTMLTextAreaElement>(null)
  const signRef = useRef<HTMLButtonElement>(null)
  const { decideMutation, signMutation } = useBookApprovalActions({
    bookId: item.book_id,
    versionId: current?.id,
    isReport,
    onDecided: onClose,
    onSigned: onClose,
  })
  const busy = decideMutation.isPending || signMutation.isPending

  // Hide actions on any refresh failure, but a transient error does not
  // revoke the cached revision. Never restore a draft after access is lost.
  const accessLost = detail.error instanceof ApiError && [401, 403, 404].includes(detail.error.status)
  if (openFor !== null && (accessLost || !canDecide || openFor !== current?.id)) {
    setOpenFor(null)
    setDecision(null)
    setReason('')
    setSignOpen(false)
    setSignNote('')
  }
  if (!canApprove && !canEdit) return null
  if (detail.isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 border-t border-hairline px-4 py-2 text-sm">
        {t('books.approvals.detailError')}
        <Button type="button" size="sm" variant="outline" onClick={() => void detail.refetch()}>{t('common.retry')}</Button>
      </div>
    )
  }
  if (!book || !current || !matches || book.voided_at) return null
  const word = canEdit && book.can_write && book.access_scope === 'full' && current.docx_url && (
    <WordReopenButton book={book} isMobile={mobile} />
  )
  if (!canDecide) return word ? <div className="px-4 py-2 empty:hidden">{word}</div> : null
  const isOpenFor = openFor === current.id

  const openDecision = (act: 'return' | 'reject'): void => {
    setReason('')
    setOpenFor(current.id)
    setDecision(act)
    requestAnimationFrame(() => reasonRef.current?.focus())
  }

  return (
    <div className="max-h-[44dvh] shrink-0 space-y-2 overflow-y-auto border-t border-hairline px-4 py-3">
      {!busy && !decision && word}
      <RecordDecisionActions
        busy={busy}
        pending={signMutation.isPending ? 'sign' : decideMutation.isPending && decideMutation.variables?.act !== 'note' ? decideMutation.variables?.act : null}
        review={isReport}
        canForwardToBranch={canForward}
        onForward={() => setForwardOpen(true)}
        onReturn={() => openDecision('return')}
        onReject={() => openDecision('reject')}
        onSign={() => { setSignNote(''); setOpenFor(current.id); setSignOpen(true) }}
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
          onConfirm={(act) => { if (isOpenFor) decideMutation.mutate({ act, note: reason.trim() }) }}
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
            {!isReport && <SigningClosingNotice bookId={book.id} versionId={current.id} />}
            {signingBranch && (
              <label className="block space-y-1 text-start">
                <span>{t('books.approval.branchNotes')}</span>
                <textarea dir="auto" rows={3} maxLength={1000} value={signNote} onChange={(event) => setSignNote(event.target.value)} className="block w-full rounded-lg border border-hairline bg-background px-3 py-2 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
              </label>
            )}
          </div>
        }
        confirmLabel={t(canForward ? 'books.fleetReporter.approveFinish' : isReport ? 'books.approval.markReviewed' : 'books.approval.signApprove')}
        onConfirm={() => { if (!busy && isOpenFor) signMutation.mutate(signingBranch ? signNote : undefined) }}
        returnFocusRef={signRef}
      />
      {forwardOpen && canForward && (
        <ForwardToBranchDialog bookId={book.id} versionId={current.id} onClose={() => setForwardOpen(false)} />
      )}
    </div>
  )
}
