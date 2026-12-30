/**
 * Shared live counts for customizable mobile-dock waiting signals.
 *
 * Sources intentionally mirror their existing surfaces: scan-back shares the
 * books awaiting-scan query, ledger unread shares the bell's mailbox count,
 * and approvals uses the assignment-aware worklist summary (#31) — never gated behind
 * `books.approve`, since a review-only user's late feedback is just as
 * actionable as a signer's pending decision. Every source is optional: an
 * unavailable capability or failed request produces no signal.
 */
import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { BOOKS_LEDGER_CAP, EMAIL_CAP, RECORDS_CAP } from '@/lib/paperAccess'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import { useLedgerUnreadCount } from '@/lib/useLedgerUnreadCount'
import { useInboxSummary } from '@/pages/books/useInboxCount'

import type { WaitingSignalId } from './navCustomization'

const STALE_TIME = 30_000

export function useWaitingSignals(enabled: boolean): Partial<Record<WaitingSignalId, number>> {
  const { status } = useAuth()
  const authenticated = enabled && status === 'authed'

  // This is the same cache entry consumed by useCapabilities, but unlike that
  // hook it respects the dock's enabled flag so a hidden dock starts no request.
  const capabilitiesQuery = useQuery({
    queryKey: ['my-capabilities'],
    queryFn: () => api.myCapabilities(),
    enabled: authenticated,
    staleTime: 5 * 60_000,
  })
  const capabilities = capabilitiesQuery.data
  const canViewBooks = capabilities?.includes(RECORDS_CAP) === true
  const canEditBooks = capabilities?.includes('books.edit') === true
  const canUseBooksLedger = capabilities?.includes(BOOKS_LEDGER_CAP) === true
  const canViewLedger = capabilities?.includes(EMAIL_CAP) === true

  const approvalSummaryQuery = useApprovalSummary()
  const scanBackQuery = useQuery({
    queryKey: ['books', 'awaiting-scan', 'mine'],
    queryFn: () => api.listAwaitingScanBooks('mine'),
    enabled: authenticated && canViewBooks && canEditBooks,
    staleTime: STALE_TIME,
  })
  const ledgerUnreadQuery = useLedgerUnreadCount(authenticated && canViewLedger)
  const inboxQuery = useInboxSummary(authenticated && canUseBooksLedger)

  const signals: Partial<Record<WaitingSignalId, number>> = {}
  if (approvalSummaryQuery.isSuccess && !approvalSummaryQuery.isError) {
    signals.approvals = approvalSummaryQuery.data.actionable_count
  }
  if (scanBackQuery.isSuccess && !scanBackQuery.isError) {
    signals.scanback = scanBackQuery.data.length
  }
  if (authenticated && canViewLedger && ledgerUnreadQuery.isSuccess && !ledgerUnreadQuery.isError) {
    signals.ledgerUnread = ledgerUnreadQuery.data.count
  }
  if (authenticated && canUseBooksLedger && inboxQuery.isSuccess && !inboxQuery.isError) {
    signals.inbox = inboxQuery.data.unread
  }

  return signals
}
