import { useQuery } from '@tanstack/react-query'

import { useAuth } from '@/lib/authContext'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'

import { directApi, directRoot } from './directApi'

export function useDirectUnread(): number {
  const { user, status } = useAuth()
  const { has } = useCapabilities()
  const enabled = status === 'authed' && !!user && scopedRoleOf(user) === null && has(BOOKS_LEDGER_CAP)
  const query = useQuery({
    queryKey: [...directRoot(user?.id), 'unread'],
    queryFn: ({ signal }) => directApi.unread(signal),
    enabled,
    staleTime: 10_000,
    refetchInterval: 20_000,
  })
  return enabled && !query.isError ? query.data?.count ?? 0 : 0
}
