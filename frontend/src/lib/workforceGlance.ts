import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { queryOptions, useQuery } from '@tanstack/react-query'

import { api, ApiError, type SessionUser, type WorkforceAccess } from '@/lib/api'

const SNAPSHOT_REFRESH_MS = 60_000
const WORKFORCE_ACCESS_KEY = ['workforce', 'access'] as const
const WORKFORCE_SNAPSHOT_KEY = ['workforce', 'snapshot'] as const

export function workforceAccessOptions() {
  return queryOptions({
    queryKey: WORKFORCE_ACCESS_KEY,
    queryFn: api.getWorkforceAccess,
    staleTime: SNAPSHOT_REFRESH_MS,
  })
}

export function workforceSnapshotOptions() {
  return queryOptions({
    queryKey: WORKFORCE_SNAPSHOT_KEY,
    queryFn: async ({ client }) => {
      // Capture the scope when the request starts, not when a late result arrives.
      const scope = JSON.stringify(client.getQueryData<WorkforceAccess>(WORKFORCE_ACCESS_KEY))
      return { scope, snapshot: await api.getWorkforceSnapshot() }
    },
    staleTime: SNAPSHOT_REFRESH_MS,
  })
}

export type DutyBadgeState = 'hidden' | 'loading' | 'unavailable' | 'ready'

function useShiftEnd(deadline: number): boolean {
  const subscribe = useCallback((onChange: () => void) => {
    if (!Number.isFinite(deadline)) return () => {}
    const remaining = deadline - Date.now()
    const timer = remaining > 0 ? window.setTimeout(onChange, remaining) : undefined
    document.addEventListener('visibilitychange', onChange)
    window.addEventListener('pageshow', onChange)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onChange)
      window.removeEventListener('pageshow', onChange)
    }
  }, [deadline])
  return useSyncExternalStore(subscribe, () => Date.now() >= deadline)
}

export function useWorkforceGlance(
  user: SessionUser | null,
  has: (capability: string) => boolean,
  poll = true,
) {
  const aggregate = !!user && has('workforce.dashboard.view')
  const linkedEmployeeId = has('workforce.self.view') ? user?.employee_id : null
  const canRead = aggregate || Boolean(linkedEmployeeId)
  const accessQuery = useQuery({ ...workforceAccessOptions(), enabled: canRead, retry: false })
  const access = canRead && accessQuery.isSuccess ? accessQuery.data : undefined
  const hasScope = access != null && access.workforce_access_tier !== 'none'
  const scope = useMemo(() => JSON.stringify(access), [access])
  const snapshotQuery = useQuery({
    ...workforceSnapshotOptions(),
    enabled: hasScope,
    // Only the frontmost glance polls. On focus TanStack also refreshes stale data.
    refetchInterval: poll ? SNAPSHOT_REFRESH_MS : false,
    retry: false,
  })
  const entry = snapshotQuery.data
  const candidate = entry?.snapshot
  // The same query key also serves the pulse widget and both glance surfaces.
  // An old aggregate payload cannot stand in for a new self-only projection.
  const permitted = hasScope && entry?.scope === scope && candidate &&
    (aggregate ? candidate.aggregate != null :
      candidate.aggregate == null && candidate.self?.employee_id === linkedEmployeeId)
    ? candidate
    : undefined
  const snapshot = !snapshotQuery.isError && (!snapshotQuery.isStale || snapshotQuery.isFetching)
    ? permitted
    : undefined
  const end = snapshot?.current_shift.ends_at ?? (!aggregate ? snapshot?.self?.scheduled_end_at : null)
  const endsAt = end ? Date.parse(end) : Infinity
  // An older end returned as the day's fallback case is not a deadline for live crews.
  const currentShiftEnded = useShiftEnd(snapshot && endsAt >= Date.parse(snapshot.as_of) ? endsAt : Infinity)

  let dutyState: DutyBadgeState = 'hidden'
  if (canRead) {
    const error = accessQuery.error ?? (hasScope ? snapshotQuery.error : null)
    if (error) {
      if (!(error instanceof ApiError && (error.status === 401 || error.status === 403))) {
        dutyState = 'unavailable'
      }
    } else if (hasScope) {
      const current = snapshot && (!snapshot.current_shift.crews?.length || !currentShiftEnded)
      dutyState = current ? 'ready' : snapshotQuery.isFetching ? 'loading' : 'unavailable'
    }
  }
  return { access, snapshot, dutyState, currentShiftEnded, operationalDate: permitted?.operational_date }
}
