import { useEffect, useMemo, useState } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'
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

export function useDutyCovers(enabled: boolean, employeeId?: string, state?: DutyCoverStateParam) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: [...COVER_ROWS, state ?? 'open', employeeId ?? null],
    queryFn: () => dutyCoverApi.list(employeeId, state),
    enabled,
  })
  const rows = enabled && !lostAccess(query.error) ? query.data ?? NO_COVERS : NO_COVERS
  const isEnded = state === 'ended'
  const now = useCoverClock(isEnded ? NO_COVERS : rows, enabled && !isEnded, queryClient)
  const visible = useMemo(
    () => (isEnded ? rows : rows.filter((row) => parseUtcMs(row.ends_at) > now)),
    [isEnded, rows, now],
  )
  return { query, rows: visible, now }
}

export function useDutyCoverEvents(coverId: number | null) {
  const queryClient = useQueryClient()
  const defaultRetry = queryClient.getDefaultOptions().queries?.retry
  const query = useQuery({
    queryKey: [...COVER_EVENTS, coverId],
    queryFn: () => dutyCoverApi.events(coverId!),
    enabled: coverId !== null,
    retry: defaultRetry === false
      ? false
      : (failureCount, error) => !lostAccess(error) && !isNotFoundError(error) && failureCount < 2,
  })
  const unavailable = lostAccess(query.error) || isNotFoundError(query.error)
  const events = coverId !== null && !unavailable ? query.data ?? NO_EVENTS : NO_EVENTS
  return { query, events, unavailable }
}

export function useDutyCoverCrews(enabled: boolean) {
  return useQuery({ queryKey: ['duty-covers', 'crews'], queryFn: dutyCoverApi.crews, enabled })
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
