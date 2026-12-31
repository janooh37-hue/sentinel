/**
 * Shared book approval mutations (decide = reject/return/note, sign = approve)
 * for the book-decision surface (`BookRecordPage`): the mutations (incl. the
 * NO_SIGNATURE hint on sign) and the shared invalidation.
 *
 * The post-success behaviour differs on purpose and is left to the caller via
 * `onDecided` / `onSigned`: the record page stays on the record after a
 * decision and after a sign (so the signer watches their signature land on the
 * document).
 */

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api, ApiError, apiErrorMessage, type BookDecideAction, type BookRead } from '@/lib/api'

interface Params {
  bookId: number | undefined
  versionId: number | undefined
  /** A Report's "sign" only records the manager's review. */
  isReport?: boolean
  /** The included-papers revision on screen: the server refuses to sign any other. */
  packageRevision?: number
  onDecided?: (act: BookDecideAction) => void
  onSigned?: () => void
  onForwarded?: () => void
}

interface SignInput {
  note?: string
  confirmedClosing?: string
}

interface Actions {
  decideMutation: UseMutationResult<BookRead, unknown, { act: BookDecideAction; note?: string }>
  signMutation: UseMutationResult<BookRead, unknown, SignInput>
  forwardMutation: UseMutationResult<BookRead, unknown, { branchApproverUserId: number; note?: string }>
}

export function useBookApprovalActions({ bookId, versionId, isReport = false, packageRevision, onDecided, onSigned, onForwarded }: Params): Actions {
  const { t } = useTranslation()
  const qc = useQueryClient()

  const invalidateAll = (): void => {
    void qc.invalidateQueries({ queryKey: ['books'] })
    void qc.invalidateQueries({ queryKey: ['books', 'awaiting'] })
    void qc.invalidateQueries({ queryKey: ['dashboard'] })
    // Signing creates the tracked signature; until this refetches, the
    // record's "Adjust signature" eligibility stays at its pre-sign "no".
    void qc.invalidateQueries({ queryKey: ['signature-editor'] })
  }

  /** A stale write (someone else advanced the record's revision since this
   *  page loaded) never auto-retries: refetch the real current revision and
   *  say so, leaving the caller's typed text in place. Every other error
   *  falls through to the generic message. */
  function handleMutationError(err: unknown): void {
    if (err instanceof ApiError && err.code === 'NOT_YOUR_STEP') {
      invalidateAll()
      toast.error(t('books.approval.notYourStep'))
      return
    }
    if (err instanceof ApiError && err.code === 'REVISION_CHANGED') {
      void qc.invalidateQueries({ queryKey: ['books', 'detail', bookId] })
      toast.error(t('books.approval.revisionChanged'))
      return
    }
    toast.error(apiErrorMessage(err))
  }

  // Never queue a decision for reconnect: the observer can receive another
  // version, package or account while offline. Send now or report failure.
  const decideMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ act, note }: { act: BookDecideAction; note?: string }) =>
      api.decideBook(bookId!, versionId!, act, note),
    onSuccess: (book, { act }) => {
      invalidateAll()
      const key =
        act === 'reject'
          ? 'books.approval.rejected'
          : act === 'return'
            ? 'books.approval.returned'
            : 'books.approval.noteAdded'
      toast.success(t(key), { reference: book.ref_number })
      onDecided?.(act)
    },
    onError: handleMutationError,
  })

  const signMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ note, confirmedClosing }: SignInput) => {
      if (confirmedClosing) return api.signBook(bookId!, versionId!, note, packageRevision, confirmedClosing)
      if (packageRevision !== undefined) return api.signBook(bookId!, versionId!, note, packageRevision)
      if (note !== undefined) return api.signBook(bookId!, versionId!, note)
      return api.signBook(bookId!, versionId!)
    },
    onSuccess: (book) => {
      invalidateAll()
      toast.success(t(isReport ? 'books.approval.reviewedToast' : 'books.approval.signed'), {
        reference: book.ref_number,
      })
      onSigned?.()
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'NO_SIGNATURE') {
        toast.error(t('books.approval.noSignatureHint'), {
          description: t('books.approval.noSignatureDescription'),
        })
      } else {
        handleMutationError(err)
      }
    },
  })

  const forwardMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ branchApproverUserId, note }: { branchApproverUserId: number; note?: string }) =>
      api.forwardToBranch(bookId!, versionId!, branchApproverUserId, note),
    onSuccess: (book) => {
      invalidateAll()
      toast.success(t('books.fleetReporter.forwarded'), { reference: book.ref_number })
      onForwarded?.()
    },
    onError: (err) => {
      if (err instanceof ApiError && err.code === 'NOT_LINE_MANAGER_STAGE') invalidateAll()
      handleMutationError(err)
    },
  })

  return { decideMutation, signMutation, forwardMutation }
}
