/**
 * useCapabilities — the signed-in user's effective capabilities.
 *
 * Backed by `GET /auth/me/capabilities` (role defaults ± per-user overrides,
 * resolved on the backend — the authoritative gate). The UI uses this only for
 * soft gating; the backend enforces the same capabilities on every request.
 *
 * Only fetches when authenticated; returns `has = false` while loading so
 * operators never flash capability-gated UI.
 */

import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'

interface UseCapabilitiesResult {
  capabilities: Set<string>
  isLoading: boolean
  isPaused?: boolean
  retry?: () => void
  has: (cap: string) => boolean
}

export function useCapabilities(): UseCapabilitiesResult {
  const { status } = useAuth()
  const query = useQuery({
    queryKey: ['my-capabilities'],
    queryFn: () => api.myCapabilities(),
    enabled: status === 'authed',
    staleTime: 5 * 60_000,
    // The error page reads this too: asking again as it mounts would take it away again.
    retryOnMount: false,
  })

  const capabilities = new Set(query.data ?? [])
  return {
    capabilities,
    isLoading: status === 'authed' && query.isLoading,
    isPaused: query.isPending && query.isPaused,
    retry: query.isError && !query.data ? () => void query.refetch() : undefined,
    has: (cap: string) => capabilities.has(cap),
  }
}
