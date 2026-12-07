/**
 * Pure helpers for the book record / approval surfaces (footer action,
 * send-for-approval and signed-copy gates), kept in a component-free module for
 * react-refresh (repo convention, mirrors `authContext.ts` next to
 * `AuthProvider.tsx`).
 */

import type { ReportReview } from '@/pages/books/bookStateLabel'

export type FooterAction = 'decide' | 'revise' | 'submit' | 'review' | 'none'

/**
 * Decide which footer the drawer shows for a book in `state`, given the
 * caller's capabilities and whether they own the current pending step.
 *
 * - `pending` + caller is the assignee approver → `decide` (approve/reject/return/note)
 * - caller is an advisory reviewer with a still-pending review step → `review`,
 *   REGARDLESS of aggregate state: a reviewer's pending step remains
 *   actionable — late advisory feedback — after the signer has already
 *   approved, returned, or rejected the reviewed revision. Checked before the
 *   state-gated branches below so it is never confined to `pending`.
 * - `returned`/`rejected` + revise authority (`books.edit`, `canRevise`) → `revise`
 * - `none` + submit authority (`books.submit`, `canSubmitBook`) → `submit`
 *   (independent of `canRevise`: submitting a draft does not require edit rights)
 * - `awaiting_scan` → no footer action (the scan-back upload is the move,
 *   driven from the Records pane / ＋Add-scan — not a drawer decision)
 * - otherwise read-only (`none`)
 */
export function footerActionFor(
  state: string,
  caps: {
    canRevise: boolean
    canSubmitBook: boolean
    canApprove: boolean
    isAssignee: boolean
    isReviewer?: boolean
  },
): FooterAction {
  if (state === 'pending' && caps.canApprove && caps.isAssignee) return 'decide'
  if (caps.isReviewer) return 'review'
  if (state === 'awaiting_scan') return 'none'
  if ((state === 'returned' || state === 'rejected') && caps.canRevise) return 'revise'
  if (state === 'none' && caps.canSubmitBook) return 'submit'
  return 'none'
}

/**
 * Whether an admin may file a physically-signed scan back onto the record.
 * Independent of `footerActionFor` / assignee: an operator who handles requests
 * for others (print → sign on paper → scan back) needs this on a draft (`none`,
 * the paper route as a first move), while a request is out for in-app signature
 * (`pending`), or when the paper is explicitly at the printer (`awaiting_scan`).
 * Approved/returned/rejected don't take a signed copy here (those have their own
 * moves). Requires both `books.edit` and `documents.scan` — the same gate the
 * Records pane uses for ＋Add-scan.
 */
export function canFileSignedCopy(
  state: string,
  caps: { canEdit: boolean; canScan: boolean },
): boolean {
  return (
    caps.canEdit &&
    caps.canScan &&
    (state === 'none' || state === 'pending' || state === 'awaiting_scan')
  )
}

/**
 * Whether the "Send for approval" (digital route) action shows — i.e. submit a
 * draft, or RE-ROUTE a still-pending request to a different signing manager.
 * Mirrors the backend `submit_for_approval`, which rebuilds the chain for
 * `none`/`pending` but rejects `awaiting_scan` ("file the scan instead") and an
 * already-approved version — except a Report not yet reviewed: it is signed by
 * its author at creation, so sending it asks its manager to review it.
 * Requires `books.submit`.
 */
export function canSendForApproval(
  state: string,
  caps: { canSubmitBook: boolean },
  review?: ReportReview | null,
): boolean {
  return caps.canSubmitBook && (state === 'none' || state === 'pending' || review === 'unsent')
}

/**
 * Shared gate for showing "Send for approval" on any record surface (row menu,
 * preview pane, record page). Mirrors `BookRecordPage` and `recordNextStep`'s
 * `canResubmit` rule (no voided records; an inmate's returned report cannot
 * resubmit without first revising).
 */
export function shouldShowSendForApproval(
  book: {
    approval_state: string
    service_id?: string
    voided_at?: string | null
    edit_session?: { state: string } | null
  } | null | undefined,
  opts: {
    canMutateCurrent: boolean
    canSubmitBook: boolean
    isScopedRole: boolean
    isInmateReport: boolean
    reporterAction: ScopedReporterAction
    review?: ReportReview | null
  },
): boolean {
  if (!book || book.voided_at) return false
  if (!opts.canMutateCurrent || !opts.canSubmitBook || book.edit_session?.state === 'active') {
    return false
  }
  if (!opts.isScopedRole) {
    return canSendForApproval(book.approval_state, { canSubmitBook: opts.canSubmitBook }, opts.review)
  }
  if (opts.reporterAction === 'edit-submit') return true
  if (opts.reporterAction === 'correct-resubmit') {
    return (
      !opts.isInmateReport &&
      !isFleetLetter(book) &&
      (book.service_id === 'General Book' || book.service_id === 'Report')
    )
  }
  return false
}

/** i18n label key for the "Send for approval" action across surfaces. */
export function sendForApprovalLabelKey(
  state: string,
  opts: { isScopedRole: boolean; review?: ReportReview | null },
): 'books.fleetReporter.resubmit' | 'books.approval.sendForReview' | 'books.approval.submitForApproval' {
  if (opts.isScopedRole && state === 'returned') return 'books.fleetReporter.resubmit'
  if (opts.review) return 'books.approval.sendForReview'
  return 'books.approval.submitForApproval'
}

export type ScopedReporterAction = 'edit-submit' | 'correct-resubmit' | 'read-only'

/** The restricted reporter's complete state/ownership action matrix. */
export function scopedReporterActionFor(
  book: { approval_state: string; original_creator_user_id?: number | null; service_id?: string },
  userId: number | undefined,
): ScopedReporterAction {
  const ownsPaper = userId !== undefined && book.original_creator_user_id === userId
  if (ownsPaper && book.approval_state === 'none') return 'edit-submit'
  if (ownsPaper && book.approval_state === 'returned' && !isFleetLetter(book)) return 'correct-resubmit'
  return 'read-only'
}

/** Fleet-generated papers are corrected by rebuilding from their source data. */
export function isFleetLetter(book: { service_id?: string }): boolean {
  return book.service_id === 'Vehicle Fines' ||
    book.service_id === 'Vehicle Accident Report' ||
    book.service_id === 'Vehicle Mileage Log'
}
