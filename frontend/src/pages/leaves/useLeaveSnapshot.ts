import { useEffect } from 'react'
import { useQuery, useQueryClient, type QueryFunction, type QueryKey } from '@tanstack/react-query'
import { ApiError } from '@/lib/api'

/** A temporary refresh failure must not unmount an open leave editor. */
export function useLeaveSnapshot<T>(queryKey: QueryKey, queryFn: QueryFunction<T>) {
  const client = useQueryClient()
  const { data, error, isPending, isError, isSuccess, fetchStatus, refetch } = useQuery({ queryKey, queryFn })
  const unavailable = error instanceof ApiError && [401, 403, 404, 410].includes(error.status)
  useEffect(() => {
    // Do not let a later network failure bring a revoked or deleted record back.
    if (unavailable && data !== undefined) client.removeQueries({ queryKey, exact: true })
  }, [client, queryKey, unavailable, data])
  const snapshot = unavailable ? undefined : data
  return {
    data: snapshot, isPending, refetch,
    isError: isError && snapshot === undefined,
    isSettledSuccess: isSuccess && fetchStatus === 'idle',
    refreshFailed: isError && snapshot !== undefined,
  }
}
