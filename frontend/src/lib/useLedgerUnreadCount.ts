import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'

// Same own-mailbox count as the Ledger folder rail. The bell preview has a
// separate cache so it can stay inactive until opened.
export const ledgerUnreadCountKey = ['ledger-unread-count'] as const

export function useLedgerUnreadCount(enabled: boolean, afterId?: number) {
  return useQuery({
    queryKey: afterId === undefined ? ledgerUnreadCountKey : [...ledgerUnreadCountKey, 'after', afterId],
    queryFn: () => api.getLedgerUnreadCount(undefined, afterId),
    enabled,
    // A read and an arrival can cancel out in the unfiltered SSE count.
    refetchInterval: afterId === undefined ? false : 60_000,
    staleTime: 15_000,
  })
}
