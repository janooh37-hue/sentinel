import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'

import { ApiError, api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { ACTIVITY_STATEMENT_QUERY } from './statementModel'
import type { ActivityStatement } from './statementTypes'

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
  staleTime?: number
}

/** Only a successful scoped read on this mount can expose cover events. */
export function useScopedActivityStatement({
  employeeId,
  fromDate,
  toDate,
  enabled,
  canReadCover,
  staleTime,
}: UseScopedActivityStatementOptions) {
  const { user } = useAuth()
  const userId = user?.id ?? null
  const active = enabled && userId !== null
  const query = useQuery({
    queryKey: activityStatementQueryKey(userId, employeeId, fromDate, toDate, canReadCover),
    enabled: active,
    refetchOnMount: canReadCover ? 'always' : true,
    ...(staleTime !== undefined ? { staleTime } : {}),
    queryFn: async ({ client }) => {
      try {
        return await api.getActivityStatement(employeeId, {
          ...(fromDate ? { from_date: fromDate } : {}),
          to_date: toDate,
        })
      } catch (error) {
        // A refetch error normally preserves the last payload. A denial must replace it.
        if (lostAccess(error)) {
          // The denial covers the employee, not just the currently selected dates.
          client.removeQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY, employeeId, userId], type: 'inactive' })
          return null
        }
        throw error
      }
    },
  })

  const unavailable = active && query.data === null
  const isSuccess = active && query.isSuccess && query.data !== null
  const coverAuthorized = isSuccess && canReadCover && query.isFetchedAfterMount
  const statement = useMemo<ActivityStatement | undefined>(() => {
    const raw = query.data
    if (!isSuccess || !raw) return undefined
    if (coverAuthorized || !raw.items.some((item) => item.kind === 'duty_cover')) return raw
    return { ...raw, items: raw.items.filter((item) => item.kind !== 'duty_cover') }
  }, [coverAuthorized, isSuccess, query.data])

  return {
    data: statement,
    error: query.error,
    isPending: query.isPending,
    isError: unavailable || query.isError,
    isSuccess,
    dataUpdatedAt: query.dataUpdatedAt,
    refetch: query.refetch,
    unavailable,
    coverAuthorized,
  }
}
