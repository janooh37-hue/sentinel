import { useQuery, useQueryClient, type QueryClient, type QueryKey, type UseQueryResult } from '@tanstack/react-query'
import { useContext, useId } from 'react'

import { ApiError, type EmployeeDetailRead } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'

export function lostAccess(error: unknown): error is ApiError {
  return error instanceof ApiError && [401, 403, 404].includes(error.status)
}

/** The employee file stays mounted when a tab discovers a scope change.
 * Remove the badge and both copies of the activity, not the rest of the file. */
export function withholdAbsences(client: QueryClient, employeeId: string): void {
  const detail = { queryKey: ['employee-detail', employeeId, 'profile'] }
  client.setQueriesData<EmployeeDetailRead | ApiError>(detail, (data) => {
    if (!data || data instanceof ApiError || data.stats.absence_days == null) return undefined
    return {
      ...data,
      stats: { ...data.stats, absence_days: null },
      recent_absences: [],
      recent_activity: data.recent_activity.filter((item) => item.kind !== 'absence'),
    }
  })
  // A detail request started before the denial must not restore the badge.
  if (client.isFetching(detail)) void client.invalidateQueries(detail)
}

/** A cancelled refetch can resolve with the reverted data. Require a new
 * response and the same structurally shared snapshot before exporting it. */
export async function confirmSnapshot(client: QueryClient, key: QueryKey, query: UseQueryResult): Promise<boolean> {
  const before = client.getQueryState(key)?.dataUpdateCount
  const fresh = await query.refetch()
  const after = client.getQueryState(key)?.dataUpdateCount
  return before !== undefined && after !== undefined && after > before
    && fresh.isSuccess && fresh.fetchStatus === 'idle' && !!fresh.data && fresh.data === query.data
}

/** Scope can change without a change to the viewer's capabilities. Give each
 * open its own observer lifetime, including when two surfaces overlap. Keep
 * the resource prefix so mutations still invalidate all active consumers. */
export function useScopedRead<T extends object>(
  key: QueryKey,
  read: (signal: AbortSignal) => Promise<T>,
  poll?: (data: T | undefined, error: unknown) => number | false,
) {
  const viewer = useContext(AuthContext)?.user?.id
  const visit = useId()
  const client = useQueryClient()
  const queryKey = [...key, viewer, visit]
  const query = useQuery({
    queryKey,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      try {
        return await read(signal)
      } catch (error) {
        // Throwing on a denied refresh leaves the previous payload in cache.
        if (lostAccess(error)) return error
        throw error
      }
    },
    refetchInterval: poll && (({ state }) => state.data instanceof ApiError ? false : poll(state.data, state.error)),
  })
  const error = query.data instanceof ApiError ? query.data : query.error
  const settled = query.isFetchedAfterMount && query.fetchStatus === 'idle'
  // Only an already mounted editor may retain its state during a refresh.
  const snapshot = query.isFetchedAfterMount && !(query.data instanceof ApiError) ? query.data : undefined
  return {
    snapshot,
    data: settled && query.isSuccess ? snapshot : undefined,
    error,
    isError: settled && !!error,
    isPending: !settled || query.isPending,
    isSuccess: settled && query.isSuccess && !!snapshot,
    refetch: query.refetch,
    // A refused write invalidates the snapshot even if the recovery read fails.
    discardAndReload: () => client.resetQueries({ queryKey, exact: true }),
    confirmSnapshot: () => confirmSnapshot(client, queryKey, query),
  }
}
