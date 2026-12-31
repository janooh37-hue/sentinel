import { hashKey, skipToken, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { useCallback, useSyncExternalStore } from 'react'

/** Memory only. Removing a draft on sign-out or refusal must also reset a
 * mounted editor. Bind each writer to its own key, never the next account's. */
export function useSessionDraft<T>(key: QueryKey, fallback: T) {
  const qc = useQueryClient()
  const cache = qc.getQueryCache()
  const hash = hashKey(key)
  const subscribe = useCallback((notify: () => void) => cache.subscribe(({ query }) => {
    if (query.queryHash === hash) notify()
  }), [cache, hash])
  const read = () => qc.getQueryData<T>(key) ?? fallback
  const value = useSyncExternalStore(subscribe, read)
  const set = (next: T | ((now: T) => T)) => {
    // A normal read is collected after five minutes away; an unsent draft isn't.
    if (!cache.get(hash)) cache.build(qc, { queryKey: key, queryFn: skipToken, gcTime: Infinity })
    qc.setQueryData(key, typeof next === 'function' ? (next as (now: T) => T)(read()) : next)
  }
  return { value, set, clear: () => qc.removeQueries({ queryKey: key, exact: true }) }
}
