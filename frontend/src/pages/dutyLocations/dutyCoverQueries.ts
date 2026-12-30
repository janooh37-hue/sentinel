import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { dutyCoverApi, type DutyCover, type DutyCoverEvent, type DutyCoverStateParam } from '@/lib/dutyCover'
import { parseUtcMs } from '@/lib/time'
import { ACTIVITY_STATEMENT_QUERY } from '@/pages/employees/statement/statementModel'
import { nextDubaiMidnightMs } from './dutyCoverDates'

const COVER_ROWS = ['duty-covers', 'rows'] as const
const COVER_EVENTS = ['duty-covers', 'events'] as const
const NO_COVERS: DutyCover[] = []
const NO_EVENTS: DutyCoverEvent[] = []

function lostAccess(error: unknown): boolean {
  return error != null && error instanceof ApiError && (error.status === 401 || error.status === 403)
}

export function isNotFoundError(error: unknown): boolean {
  return error != null && error instanceof ApiError && error.status === 404
}

/**
 * Re-render at natural cover transitions (starts_at / ends_at) and Dubai midnight
 * so relative labels tick and ended covers refresh into the Ended list and history.
 */
function useCoverClock(rows: readonly DutyCover[], enabled: boolean, queryClient: QueryClient): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!enabled) return
    const current = Date.now()
    let nearestCoverBoundary = Number.POSITIVE_INFINITY
    for (const row of rows) {
      const start = parseUtcMs(row.starts_at)
      const end = parseUtcMs(row.ends_at)
      if (start > current) nearestCoverBoundary = Math.min(nearestCoverBoundary, start)
      if (end > current) nearestCoverBoundary = Math.min(nearestCoverBoundary, end)
    }
    const nextMidnight = nextDubaiMidnightMs(current)
    const next = Math.min(nearestCoverBoundary, nextMidnight)
    if (!Number.isFinite(next)) return
    const hitsCoverBoundary = nearestCoverBoundary <= nextMidnight
    const timer = window.setTimeout(() => {
      if (hitsCoverBoundary) void refreshDutyCoverRows(queryClient)
      setNow(Date.now())
    }, Math.min(2_147_483_647, Math.max(1, next - current)))
    return () => window.clearTimeout(timer)
  }, [enabled, now, queryClient, rows])
  return now
}

function useScopedCoverRead<T>(
  key: readonly unknown[],
  enabled: boolean,
  read: (signal: AbortSignal) => Promise<T[]>,
) {
  const { user } = useAuth()
  const active = enabled && user !== null
  const result = useQuery({
    queryKey: [...key, user?.id],
    enabled: active,
    refetchOnMount: 'always',
    gcTime: 0,
    queryFn: async ({ signal }) => {
      try {
        return await read(signal)
      } catch (error) {
        // A refetch error normally preserves the last payload. A denial must replace it.
        if (lostAccess(error) || isNotFoundError(error)) return null
        throw error
      }
    },
  })
  // A failed first refetch also sets isFetchedAfterMount. Only retain a result
  // we already showed for this mounted observer, never a pre-mount cache hit.
  const [authorized, setAuthorized] = useState(false)
  const verified = active && result.isFetchedAfterMount && result.data != null
    && (result.isSuccess || authorized)
  if (verified !== authorized) setAuthorized(verified)
  const unavailable = active && result.isFetchedAfterMount && result.data === null
  const query = {
    isLoading: active && !result.isFetchedAfterMount && !result.isError,
    isFetching: result.isFetching,
    isError: unavailable || result.isError || (verified && result.failureCount > 0),
    // Join a pending automatic retry instead of resetting its failure state.
    refetch: () => result.refetch({ cancelRefetch: false }),
  }
  return { query, data: verified ? result.data : undefined, unavailable }
}

export function useDutyCovers(enabled: boolean, employeeId?: string, state?: DutyCoverStateParam) {
  const queryClient = useQueryClient()
  const { query, data, unavailable } = useScopedCoverRead(
    [...COVER_ROWS, state ?? 'open', employeeId ?? null], enabled,
    (signal) => dutyCoverApi.list(employeeId, state, signal),
  )
  const rows = data ?? NO_COVERS
  const isEnded = state === 'ended'
  const now = useCoverClock(isEnded ? NO_COVERS : rows, enabled && !isEnded, queryClient)
  const visible = useMemo(
    () => (isEnded ? rows : rows.filter((row) => parseUtcMs(row.ends_at) > now)),
    [isEnded, rows, now],
  )
  return { query, rows: visible, now, unavailable }
}

export function useDutyCoverEvents(coverId: number | null) {
  const { query, data, unavailable } = useScopedCoverRead(
    [...COVER_EVENTS, coverId], coverId !== null, (signal) => dutyCoverApi.events(coverId!, signal),
  )
  return { query, events: data ?? NO_EVENTS, unavailable }
}

export function useDutyCoverCrews(enabled: boolean) {
  const { user } = useAuth()
  return useQuery({ queryKey: ['duty-covers', 'crews', user?.id], queryFn: dutyCoverApi.crews, enabled: enabled && user !== null })
}

export function refreshDutyCoverRows(queryClient: QueryClient): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: COVER_ROWS }),
    queryClient.invalidateQueries({ queryKey: COVER_EVENTS }),
  ]).then(() => undefined)
}

export function refreshAfterDutyCoverChange(queryClient: QueryClient, ...employeeIds: string[]): void {
  void refreshDutyCoverRows(queryClient)
  for (const queryKey of [
    ['duty-cover-employee-search'],
    ['duty-cover-employee-selection'],
    ['employee-activity'],
    ['attendance-day'],
    ['attendance-period'],
    ['attendance-exceptions'],
    ['attendance-punches'],
    ['workforce', 'snapshot'],
    ['workforce', 'coverage'],
    ['company-stats'],
    ['timesheet'],
    ...employeeIds.flatMap((employeeId) => [
      ['employee-detail', employeeId],
      [ACTIVITY_STATEMENT_QUERY, employeeId],
      ['employee-attendance', employeeId],
    ]),
  ]) void queryClient.invalidateQueries({ queryKey })
}
