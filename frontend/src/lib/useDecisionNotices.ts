import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'

export function useDecisionNotices(enabled = true, after?: string) {
  const { status, user } = useAuth()
  const key = ['notifications', 'decisions', user?.id ?? 0]
  return useQuery({
    queryKey: after ? [...key, after] : key,
    queryFn: () => api.getDecisionNotices(after),
    enabled: enabled && status === 'authed' && scopedRoleOf(user) !== 'inmate_reporter',
    staleTime: 30_000,
    // The counts stream refetches this only when the total moves, and an
    // acknowledgement plus a new decision leaves the total level.
    refetchInterval: 60_000,
  })
}
