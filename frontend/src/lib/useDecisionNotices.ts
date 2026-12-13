import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'

export function useDecisionNotices(enabled = true) {
  const { status, user } = useAuth()
  return useQuery({
    queryKey: ['notifications', 'decisions', user?.id ?? 0],
    queryFn: api.getDecisionNotices,
    enabled: enabled && status === 'authed' && scopedRoleOf(user) !== 'inmate_reporter',
    staleTime: 30_000,
    // The counts stream refetches this only when the total moves, and an
    // acknowledgement plus a new decision leaves the total level.
    refetchInterval: 60_000,
  })
}
