import { useQuery, type QueryClient } from '@tanstack/react-query'

import { ApiError, api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { ACTIVITY_STATEMENT_QUERY } from './statementModel'

function lostAccess(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404].includes(error.status)
}

export function activityStatementQueryKey(
  userId: number | null,
  employeeId: string,
  fromDate: string | null,
  toDate: string,
  canReadCover: boolean,
) {
  return [ACTIVITY_STATEMENT_QUERY, employeeId, userId, fromDate, toDate, canReadCover] as const
}

interface UseScopedActivityStatementOptions {
  employeeId: string
  fromDate: string | null
  toDate: string
  enabled: boolean
  canReadCover: boolean
}

/** Shows only what the server returned to this mount: the viewer may have lost
 *  access to absences or cover events since the cached copy was read. */
export function useScopedActivityStatement({
  employeeId,
  fromDate,
  toDate,
  enabled,
  canReadCover,
}: UseScopedActivityStatementOptions) {
  const { user } = useAuth()
  const userId = user?.id ?? null
  const active = enabled && userId !== null
  // Lost access covers the employee, not just the currently selected dates.
  const evictOthers = (client: QueryClient): void =>
    client.removeQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY, employeeId, userId], type: 'inactive' })
  const query = useQuery({
    queryKey: activityStatementQueryKey(userId, employeeId, fromDate, toDate, canReadCover),
    enabled: active,
    refetchOnMount: 'always',
    staleTime: 0, // returning to an earlier period reads it again too
    queryFn: async ({ client }) => {
      try {
        const statement = await api.getActivityStatement(employeeId, {
          ...(fromDate ? { from_date: fromDate } : {}),
          to_date: toDate,
        })
        if (statement.absences_withheld) evictOthers(client)
        return statement
      } catch (error) {
        // A refetch error normally preserves the last payload. A denial must replace it.
        if (lostAccess(error)) {
          evictOthers(client)
          return null
        }
        throw error
      }
    },
  })

  const read = active && query.isFetchedAfterMount
  const unavailable = read && query.data === null
  const isSuccess = read && query.isSuccess && query.data !== null

  return {
    data: isSuccess ? query.data ?? undefined : undefined,
    error: query.error,
    isPending: !read || query.isPending,
    isError: unavailable || (read && query.isError),
    isSuccess,
    dataUpdatedAt: query.dataUpdatedAt,
    refetch: query.refetch,
    unavailable,
  }
}
