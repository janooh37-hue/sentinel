import { useQuery, type UseQueryResult } from '@tanstack/react-query'

import { api, type GatewayStatusOut } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'

export type GatewayState = 'disabled' | 'unreachable' | 'disconnected' | 'connected'

export function pollInterval(state: GatewayState | undefined, stale = false): number | false {
  if (state === 'disabled') return false
  // Revisit an old sample promptly rather than waiting a full poll interval.
  return stale ? 4_000 : 60_000
}

/**
 * Shared gateway-status query. All consumers hit the same ['gateway-status'] cache;
 * the desktop header drives regular polling. A stale observation always needs a
 * follow-up, even on phones where the header indicator isn't mounted.
 */
export function useGatewayStatus(opts?: { poll?: boolean }): UseQueryResult<GatewayStatusOut> {
  const { has } = useCapabilities()
  const poll = opts?.poll ?? false
  return useQuery({
    queryKey: ['gateway-status'],
    queryFn: api.gatewayStatus,
    enabled: has('messages.broadcast'),
    staleTime: (q) => q.state.data?.stale ? 0 : 30_000,
    refetchOnWindowFocus: poll,
    refetchInterval: ({ state: { data } }) => poll || data?.stale
      ? pollInterval(data?.state as GatewayState | undefined, data?.stale)
      : false,
  })
}
