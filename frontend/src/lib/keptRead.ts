import { useQuery, type DefaultError, type QueryKey, type UseQueryOptions, type UseQueryResult } from '@tanstack/react-query'

import { lostAccess } from '@/pages/employees/useScopedRead'

export interface KeptRead<T> {
  query: UseQueryResult<T>
  data: T | undefined
  /** Nothing to show: the first read failed, or access was refused. */
  failed: boolean
  /** Access ended: unsaved work on this data goes with it. */
  refused: boolean
  /** `data` is the last loaded copy, because the refresh failed. */
  refreshFailed: boolean
}

/** Reads data an editor is built on. A failed refresh keeps the last loaded copy, so the
 *  editor stays open with its unsaved work. It takes the options, not a query, so that
 *  every such read is marked for the query cache to drop once refused (`deviceCache.ts`):
 *  no later failure, here or in another screen, can bring it back. */
export function useKeptRead<TFetched, TData = TFetched, TKey extends QueryKey = QueryKey>(
  options: UseQueryOptions<TFetched, DefaultError, TData, TKey>,
): KeptRead<TData> {
  const query = useQuery({ ...options, meta: { ...options.meta, dropOnRefusal: true } })
  const refused = lostAccess(query.error)
  const data = refused ? undefined : query.data
  return {
    query,
    data,
    refused,
    failed: query.isError && data === undefined,
    refreshFailed: query.isError && data !== undefined,
  }
}
