import { useQuery, useQueryClient } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { confirmSnapshot, lostAccess, withholdAbsences } from '../useScopedRead'
import { ACTIVITY_STATEMENT_QUERY } from './statementModel'

export function activityStatementQueryKey(
  userId: number | null,
  employeeId: string,
  fromDate: string | null,
  toDate: string,
  canReadCover: boolean,
  canViewLeaves: boolean,
) {
  return [ACTIVITY_STATEMENT_QUERY, employeeId, userId, fromDate, toDate, canReadCover, canViewLeaves] as const
}

interface UseScopedActivityStatementOptions {
  employeeId: string
  fromDate: string | null
  toDate: string
  enabled: boolean
  canReadCover: boolean
  canViewLeaves: boolean
}

/** Shows only what the server returned to this mount: the viewer may have lost
 *  access to absences or cover events since the cached copy was read. */
export function useScopedActivityStatement({
  employeeId,
  fromDate,
  toDate,
  enabled,
  canReadCover,
  canViewLeaves,
}: UseScopedActivityStatementOptions) {
  const { user } = useAuth()
  const userId = user?.id ?? null
  const active = enabled && userId !== null
  // Lost access covers the employee, not just the currently selected dates.
  const client = useQueryClient()
  const queryKey = activityStatementQueryKey(userId, employeeId, fromDate, toDate, canReadCover, canViewLeaves)
  const evictOthers = (): void => {
    client.removeQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY, employeeId, userId], type: 'inactive' })
    withholdAbsences(client, employeeId)
  }
  const query = useQuery({
    queryKey,
    gcTime: 0,
    enabled: active,
    refetchOnMount: 'always',
    staleTime: 0, // returning to an earlier period reads it again too
    queryFn: async ({ signal }) => {
      try {
        const statement = await api.getActivityStatement(employeeId, {
          ...(fromDate ? { from_date: fromDate } : {}),
          to_date: toDate,
        }, signal)
        if (!signal.aborted && statement.absences_withheld) evictOthers()
        if (canViewLeaves && canReadCover && !statement.absences_withheld) return statement
        const items = statement.items.filter((item) => {
          if (item.kind === 'absence') return canViewLeaves && !statement.absences_withheld
          if (item.kind === 'leave') return canViewLeaves
          if (item.kind === 'duty_cover') return canReadCover
          return true
        })
        return { ...statement, items }
      } catch (error) {
        // A refetch error normally preserves the last payload. A denial must replace it.
        if (!signal.aborted && lostAccess(error)) {
          evictOthers()
          return null
        }
        throw error
      }
    },
  })

  const read = active && query.isFetchedAfterMount && query.fetchStatus === 'idle'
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
    confirmSnapshot: () => confirmSnapshot(client, queryKey, query),
    absencesWithheld: query.isFetchedAfterMount && query.data?.absences_withheld === true,
    unavailable,
  }
}
