/**
 * SubmitForApprovalDialog — modal for submitting a book into the approval flow.
 *
 * Props: { bookId: number | null; onClose: () => void }
 *
 * Features:
 *  - Priority toggle (Normal / High)
 *  - Manager pre-fill: reads doc_manager_user_id / doc_manager_name from the
 *    book. Renders a read-only chip + "Change" affordance when linked, falling
 *    back to the approver <select> otherwise or after "Change" is clicked.
 *  - No-signature warning (amber inline note) when the linked manager has no
 *    signature on file. Submit stays ENABLED (lenient — manager adds it later).
 *  - A branch stage, and a paper a branch manager signs, list branch managers only.
 *  - Reviewers multi-select (bounded checkbox list) from listReviewerCandidates,
 *    excluding the currently-selected approver.
 *  - Submit calls api.submitBook, invalidates ['books'], ['books','awaiting'],
 *    ['dashboard'], shows a toast, calls onClose()
 *  - Gated behind books.submit (caller already gates the trigger)
 */

import { useId, useState } from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { toast } from '@/lib/toast'
import { CheckCircle2, X } from 'lucide-react'

import { api, ApiError, type ApproverOptionRead, apiErrorMessage } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { SignerListError } from './SignerListError'
import { useApproverList, useSignerChoice } from './useSigner'
import { pickEmployeeName } from '@/lib/employeeName'

interface Props {
  bookId: number
  onClose: () => void
}

export function SubmitForApprovalDialog({ bookId, onClose }: Props): React.JSX.Element {
  const submitReasonId = useId()
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const canSubmitCap = has('books.submit')
  const canApprove = has('books.approve')

  const [priority, setPriority] = useState<'Normal' | 'High'>('Normal')
  // undefined = untouched linked/default project approver; null = has to be chosen.
  const [pickedUserId, setPickedUserId] = useState<number | null | undefined>(undefined)
  const [branchUserId, setBranchUserId] = useState<number | null>(null)

  // Reviewer ids selected in the checkbox list.
  const [reviewerIds, setReviewerIds] = useState<number[]>([])

  // --- book detail (for linked manager) ---
  const bookQuery = useQuery({
    queryKey: ['books', 'detail', bookId],
    queryFn: () => api.getBook(bookId),
    enabled: canSubmitCap,
    staleTime: 60_000,
  })
  const book = bookQuery.data
  const canManage = canSubmitCap && !!book?.can_write
  const docManagerUserId: number | null = book?.doc_manager_user_id ?? null
  const docManagerName = pickEmployeeName({ name_en: book?.doc_manager_name ?? '', name_ar: book?.doc_manager_name_ar }, i18n.language)
  const docManagerHasSignature: boolean = book?.doc_manager_has_signature ?? true
  // A Report already carries its author's signature: the manager only reviews it.
  const isReport = book?.service_id === 'Report'
  const templateId = book?.versions?.at(-1)?.template_id
  const requiresBranch = templateId === 'Administrative Leave Form'
  // This paper's only signature is a branch manager's.
  const branchSigns = templateId === 'Inmate Conduct Violations'
  const sendLabel = t(isReport ? 'books.approval.sendForReview' : 'books.approval.submitForApproval')
  const managerLabel = t(
    isReport
      ? 'books.approval.reviewManager'
      : requiresBranch
        ? 'books.approval.projectManager'
        : branchSigns
          ? 'books.approval.branchManager'
          : 'books.approval.signingManager',
  )

  // --- approver candidates (for the <select> fallback) ---
  const approverList = useApproverList(canManage)
  // The linked manager, else the admin-designated default manager (forms signing
  // paths, 2026-06-11 §5), until the picker is touched.
  const preselectedId =
    docManagerUserId ??
    approverList.options.find((a) => a.is_default && (!branchSigns || a.is_branch_manager))?.id ??
    null
  const approver = useSignerChoice(approverList, {
    value: pickedUserId === undefined ? preselectedId : pickedUserId,
    onChange: setPickedUserId,
    offers: (a) => !branchSigns || a.is_branch_manager,
  })
  const branchApprover = useSignerChoice(approverList, {
    value: branchUserId,
    onChange: setBranchUserId,
    offers: (a) => a.is_branch_manager,
  })

  // Whether we're showing the linked-manager chip (not manually overridden).
  const showLinkedChip = docManagerUserId !== null && pickedUserId === undefined

  // --- reviewer candidates ---
  const reviewerQuery = useQuery({
    queryKey: ['books', 'reviewer-candidates'],
    queryFn: () => api.listReviewerCandidates(),
    enabled: canManage,
    staleTime: 5 * 60_000,
  })

  // Exclude the currently selected approver from reviewer list.
  const reviewerCandidates: ApproverOptionRead[] = (reviewerQuery.data ?? []).filter(
    (r) => r.id !== approver.value && (!requiresBranch || r.id !== branchUserId),
  )

  function toggleReviewer(id: number) {
    setReviewerIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  const submitMutation = useMutation({
    mutationFn: () =>
      api.submitBook(bookId, {
        priority,
        approver_user_id: approver.value,
        ...(requiresBranch ? { branch_approver_user_id: branchUserId } : {}),
        reviewer_user_ids: reviewerIds.filter((id) => id !== approver.value && (!requiresBranch || id !== branchUserId)),
      }),
    onSuccess: (submitted) => {
      void qc.invalidateQueries({ queryKey: ['books'] })
      void qc.invalidateQueries({ queryKey: ['books', 'awaiting'] })
      void qc.invalidateQueries({ queryKey: ['dashboard'] })
      // Rare milestone — mark it with a one-shot settling check (frequency
      // gate; reduced-motion guarded by .anim-check-settle in index.css).
      toast.success(t(isReport ? 'books.approval.sentForReview' : 'books.approval.submitted'), {
        reference: submitted.ref_number,
        icon: <CheckCircle2 className="anim-check-settle h-4 w-4" strokeWidth={2} />,
      })
      onClose()
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'APPROVER_REQUIRED') {
        toast.error(t('books.approval.managerNotLinked'))
      } else if (err instanceof ApiError && err.code === 'BRANCH_APPROVER_REQUIRED') {
        toast.error(t('books.approval.branchApproverRequired'))
      } else if (err instanceof ApiError && err.code === 'BRANCH_APPROVER_NOT_ELIGIBLE') {
        toast.error(t('books.approval.branchApproverNotEligible'))
      } else if (err instanceof ApiError && err.code === 'BRANCH_APPROVER_SAME_AS_PROJECT') {
        toast.error(t('books.approval.branchApproverDistinct'))
      } else if (err instanceof ApiError && err.code === 'BRANCH_STAGE_WORD_REVISION_UNSUPPORTED') {
        toast.error(t('books.approval.branchStageWordRevision'))
      } else if (err instanceof ApiError && err.code === 'APPROVER_NOT_ELIGIBLE') {
        toast.error(t('books.approval.approverNotEligible'))
      } else {
        toast.error(apiErrorMessage(err))
      }
    },
  })

  // submit is enabled as soon as a valid approver id is chosen or the linked
  // manager is in place. No-signature warning does NOT disable submit (lenient).
  const branchMissing = requiresBranch && branchUserId === null
  const branchSame = requiresBranch && branchUserId !== null && branchUserId === approver.value
  const canSubmit = canManage && approver.value !== null && !branchMissing && !branchSame

  if (!canSubmitCap || (book != null && !book.can_write)) return <></>

  // Whether we should show the approver <select> (no linked manager, or user clicked "Change")
  const showApproverSelect = !showLinkedChip

  // Loading: both book + approvers need to be ready before we show anything.
  const isLoading = bookQuery.isPending || (showApproverSelect && approverList.loading)

  // The "pick an approver" reason explains a visible-but-disabled Submit — not
  // the loading skeleton, and not the no-approvers state (which has no button).
  const showSubmitReason = !isLoading && (showLinkedChip || approver.options.length > 0) && !canSubmit

  return (
    <RadixDialog.Root open onOpenChange={(open) => { if (!open) onClose() }}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay
          className={cn(
            'fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]',
            'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:duration-300',
            'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:duration-200',
            'motion-reduce:animate-none',
          )}
        />
        <RadixDialog.Content
          className={cn(
            // `.bottom-sheet` carries the motion: slide-up from translateY(100%)
            // on mobile, zoom+fade (with centering preserved) above md. Both
            // reduced-motion guarded in index.css.
            'bottom-sheet fixed inset-x-0 bottom-0 z-50 flex max-h-[92dvh] flex-col rounded-t-2xl bg-surface shadow-2xl',
            'focus-visible:outline-none',
            'md:inset-auto md:left-1/2 md:top-1/2 md:max-h-[80dvh] md:w-full md:max-w-lg',
            'md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-2xl',
          )}
          aria-modal
        >
          {/* grabber (mobile) */}
          <span
            aria-hidden
            className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-hairline md:hidden"
          />

          {/* header */}
          <header className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
            <RadixDialog.Title className="text-[0.9em] font-semibold text-foreground">
              {sendLabel}
            </RadixDialog.Title>
            <RadixDialog.Close asChild>
              <button
                type="button"
                aria-label={t('common.close')}
                className="flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </RadixDialog.Close>
          </header>

          {/* scrollable body */}
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-5">
            {/* Priority toggle */}
            <div>
              <p className="mb-2 text-[0.78em] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('books.approval.priority')}
              </p>
              <div className="inline-flex rounded-lg border border-hairline bg-surface-tinted p-0.5">
                {(['Normal', 'High'] as const).map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    onClick={() => setPriority(opt)}
                    className={cn(
                      'rounded-md px-3.5 py-1.5 text-[0.82em] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      priority === opt
                        ? opt === 'High'
                          ? 'bg-accent text-white shadow-sm'
                          : 'bg-surface text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t(`books.approval.${opt.toLowerCase()}`)}
                  </button>
                ))}
              </div>
            </div>

            {/* Project signing manager (or the report review manager). */}
            <div>
              <p className="mb-2 text-[0.78em] font-semibold uppercase tracking-wider text-muted-foreground">
                {managerLabel}
              </p>

              {isLoading ? (
                <div className="h-10 w-full animate-pulse rounded-lg bg-surface-tinted" />
              ) : showLinkedChip ? (
                /* Linked manager chip — read-only, with a "Change" escape hatch */
                <div>
                  <div
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-surface-tinted px-3 py-2"
                    data-testid="linked-manager-chip"
                  >
                    <span className="min-w-0 break-words text-[0.84em] font-medium text-foreground" dir="auto">
                      {docManagerName}
                    </span>
                    <button
                      type="button"
                      onClick={() => setPickedUserId(null)}
                      className="ms-3 shrink-0 rounded text-[0.76em] font-medium text-primary hover:underline pointer-coarse:min-h-[44px] pointer-coarse:px-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t('books.approval.changeManager')}
                    </button>
                  </div>
                  {/* No-signature warning — submit stays enabled (lenient) */}
                  {!docManagerHasSignature && !isReport && (
                    <div
                      className="mt-2 rounded-lg border border-warning/40 bg-warning-soft/50 px-3 py-2"
                      data-testid="no-signature-warning"
                    >
                      <p className="text-[0.8em] text-foreground">
                        {t('books.approval.managerNoSignature')}{' '}
                        <button
                          type="button"
                          onClick={() => { onClose(); navigate('/settings') }}
                          className="text-primary underline hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
                        >
                          {t('books.approval.managerNoSignatureLink')}
                        </button>
                      </p>
                    </div>
                  )}
                </div>
              ) : approver.failed ? null : approver.options.length === 0 ? (
                /* Empty state: no approvers configured at all */
                <div className="rounded-lg border border-warning/40 bg-warning-soft/50 p-4">
                  <p className="text-[0.84em] font-semibold text-foreground">{t(branchSigns ? 'books.fleetReporter.noCandidatesTitle' : 'books.approval.noApproversTitle')}</p>
                  <p className="mt-1 text-[0.8em] text-muted-foreground">{t(branchSigns ? 'books.fleetReporter.noCandidatesBody' : 'books.approval.noApproversBody')}</p>
                  {canApprove && !branchSigns && (
                    <p className="mt-1 text-[0.8em] text-muted-foreground">{t('books.approval.noApproversSelfHint')}</p>
                  )}
                  <button
                    type="button"
                    onClick={() => { onClose(); navigate('/settings') }}
                    className="mt-3 inline-flex h-8 items-center rounded-lg bg-primary px-3 text-[0.8em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t('books.approval.goToSettings')}
                  </button>
                </div>
              ) : (
                /* Approver <select> — shown when no linked manager, or after "Change" */
                <>
                  <select
                    value={approver.value ?? ''}
                    onChange={(e) => approver.choose(e.target.value ? Number(e.target.value) : null)}
                    aria-invalid={approver.dropped || undefined}
                    className="w-full rounded-lg border border-hairline bg-background px-3 py-2 text-[0.84em] text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30"
                    aria-label={managerLabel}
                  >
                    <option value="">{t(isReport ? 'books.approval.selectReviewManager' : branchSigns ? 'books.approval.selectBranchManager' : 'books.approval.selectApprover')}</option>
                    {approver.options.map((a) => (
                      <option key={a.id} value={a.id}>{pickEmployeeName({ name_en: a.name ?? '', name_ar: a.name_ar }, i18n.language)}</option>
                    ))}
                  </select>
                  <p className="mt-2 text-[0.76em] text-muted-foreground">{t(isReport ? 'books.approval.reviewHint' : requiresBranch ? 'books.approval.sequentialSignerHint' : 'books.approval.singleSignerHint')}</p>
                </>
              )}
              {approver.dropped && !approver.failed && (
                <p role="alert" className="mt-2 text-xs text-destructive">{t('application.signerDropped')}</p>
              )}
              <SignerListError list={approver} />
            </div>

            {requiresBranch && (
              <div>
                <label htmlFor={`${submitReasonId}-branch`} className="mb-2 block text-[0.78em] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('books.approval.branchManager')}
                </label>
                <select
                  id={`${submitReasonId}-branch`}
                  required
                  value={branchUserId ?? ''}
                  onChange={(e) => branchApprover.choose(e.target.value ? Number(e.target.value) : null)}
                  aria-invalid={branchSame || undefined}
                  className="w-full rounded-lg border border-hairline bg-background px-3 py-2 text-[0.84em] text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30"
                >
                  <option value="">{t('books.approval.selectBranchManager')}</option>
                  {branchApprover.options.map((a) => (
                    <option key={a.id} value={a.id}>{pickEmployeeName({ name_en: a.name ?? '', name_ar: a.name_ar }, i18n.language)}</option>
                  ))}
                </select>
                {!branchApprover.loading && !branchApprover.failed && branchApprover.options.length === 0 && (
                  <p className="mt-2 text-[0.76em] text-warning">{t('books.fleetReporter.noCandidatesBody')}</p>
                )}
              </div>
            )}

            {/* Reviewers multi-select (optional) */}
            {canSubmit && reviewerCandidates.length > 0 && (
              <div>
                <p className="mb-1 text-[0.78em] font-semibold uppercase tracking-wider text-muted-foreground">
                  {t('books.approval.reviewers')}
                </p>
                <p className="mb-2 text-[0.76em] text-muted-foreground">
                  {t('books.approval.reviewersHint')}
                </p>
                <div
                  className="max-h-56 overflow-y-auto rounded-lg border border-hairline bg-background"
                  data-testid="reviewer-list"
                >
                  {reviewerCandidates.map((r) => (
                    <label
                      key={r.id}
                      className="flex cursor-pointer items-center gap-2.5 border-b border-hairline px-3 py-2.5 last:border-b-0 hover:bg-surface-tinted"
                    >
                      <input
                        type="checkbox"
                        checked={reviewerIds.includes(r.id)}
                        onChange={() => toggleReviewer(r.id)}
                        className="h-4 w-4 rounded border-hairline accent-primary"
                      />
                      <span className="text-[0.84em] text-foreground">{pickEmployeeName({ name_en: r.name ?? '', name_ar: r.name_ar }, i18n.language)}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* footer */}
          <footer className="border-t border-hairline px-5 pb-[calc(1rem+var(--safe-bottom))] pt-4 md:pb-4">
            <div className="flex flex-wrap items-center justify-end gap-2.5">
              {showSubmitReason && (
                <span
                  id={submitReasonId}
                  className="me-auto text-[0.78em] leading-snug text-muted-foreground"
                >
                  {t(branchSame ? 'books.approval.branchApproverDistinct' : branchMissing ? 'books.approval.branchApproverRequired' : 'books.reason.submitNoApprover')}
                </span>
              )}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-hairline px-4 py-2 text-[0.84em] font-medium text-muted-foreground transition-colors hover:bg-surface-tinted pointer-coarse:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t('common.cancel')}
              </button>
              {(showLinkedChip || approver.options.length > 0) && (
                <button
                  type="button"
                  aria-disabled={!canSubmit || submitMutation.isPending ? true : undefined}
                  aria-describedby={showSubmitReason ? submitReasonId : undefined}
                  aria-busy={submitMutation.isPending ? true : undefined}
                  onClick={() => {
                    if (!canSubmit || submitMutation.isPending) return
                    submitMutation.mutate()
                  }}
                  className="rounded-lg bg-primary px-4 py-2 text-[0.84em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover pointer-coarse:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:opacity-40"
                >
                  {sendLabel}
                </button>
              )}
            </div>
          </footer>

          <RadixDialog.Description className="sr-only">
            {sendLabel}
          </RadixDialog.Description>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}
