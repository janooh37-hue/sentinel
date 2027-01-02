import { useQuery, type DefaultError, type QueryClient, type QueryKey, type UseQueryOptions, type UseQueryResult } from '@tanstack/react-query'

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

/** When a whole page gives way to `PageError`: the first load failed, or access or the
 *  record is gone. Any other failed refresh keeps the page, with its unsaved work. */
export function nothingToShow(query: Pick<UseQueryResult, 'isError' | 'data' | 'error'>): boolean {
  return query.isError && (query.data === undefined || lostAccess(query.error))
}

/** A refused write says the same as a refused read of what it changes: forget the value,
 *  then ask again. Only a new answer shows it; an outage does not bring it back. */
export async function refuse(client: QueryClient, queryKey: QueryKey, error: Error): Promise<void> {
  // First, or a read already under way could put back what it began with.
  await client.cancelQueries({ queryKey, exact: true })
  client.getQueryCache().find({ queryKey, exact: true })
    ?.setState({ data: undefined, dataUpdatedAt: 0, status: 'error', error })
  await client.invalidateQueries({ queryKey, exact: true })
}
