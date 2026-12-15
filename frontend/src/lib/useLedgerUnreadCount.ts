import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'

// Same own-mailbox count as the Ledger folder rail. The bell preview has a
// separate cache so it can stay inactive until opened.
export const ledgerUnreadCountKey = ['ledger-unread-count'] as const

export function useLedgerUnreadCount(enabled: boolean) {
  return useQuery({
    queryKey: ledgerUnreadCountKey,
    queryFn: () => api.getLedgerUnreadCount(),
    enabled,
    staleTime: 15_000,
  })
}
