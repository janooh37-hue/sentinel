import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'

/** Active signing managers, and whether a choice can receive an approval. */
export function useSigningManagers() {
  const { data } = useQuery({
    queryKey: ['managers-list'],
    queryFn: () => api.listManagers(),
    staleTime: 60_000,
  })
  const managers = data?.filter((manager) => manager.active) ?? []
  return {
    loaded: data !== undefined,
    managers,
    /** The approval chain reaches the manager through the linked login account. */
    canRoute: (id: number | null): boolean => Boolean(managers.find((manager) => manager.id === id)?.user_id),
  }
}
