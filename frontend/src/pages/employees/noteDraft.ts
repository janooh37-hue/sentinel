import { useState, useSyncExternalStore } from 'react'
import { skipToken, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'

import { lostAccess } from './useScopedRead'

const empty = { body: '', pinned: false }

/** As in DirectDraftWriter, only unsaved work lives in the session cache. No note
 * goes to disk. Its lifetime includes a trip to the directory and back. */
function retain(client: QueryClient, key: QueryKey, employeeId: string) {
  const cache = client.getQueryCache()
  const pending = cache.build(client, { queryKey: key, queryFn: skipToken, gcTime: Infinity })
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault()
    event.returnValue = true
  }
  window.addEventListener('beforeunload', warn)
  const unsubscribe = cache.subscribe(({ type, query }) => {
    if (type === 'removed' && query === pending) {
      unsubscribe()
      window.removeEventListener('beforeunload', warn)
    }
    if (type !== 'updated') return
    const [resource, id] = query.queryKey
    if (resource === 'my-capabilities') {
      const caps = query.state.data
      if (lostAccess(query.state.error) || (Array.isArray(caps) && (!caps.includes('employees.view') || !caps.includes('employees.edit')))) {
        cache.remove(pending)
      }
    } else if ((resource === 'employee-notes' || resource === 'employee-detail') && id === employeeId && lostAccess(query.state.error)) {
      cache.remove(pending)
    }
  })
}

/** The editor remounts for a new viewer or employee. Reading the same snapshot
 * on return also lets a pending save clear exactly the draft it submitted. */
export function useNoteDraft(employeeId: string, viewer: number | undefined) {
  const client = useQueryClient()
  const [key] = useState(() => ['employee-note-draft', viewer, employeeId] as const)
  const snapshot = () => client.getQueryData<typeof empty>(key) ?? empty
  const draft = useSyncExternalStore(client.getQueryCache().subscribe, snapshot)
  function discard() {
    if (snapshot() === draft) client.removeQueries({ queryKey: key, exact: true })
  }
  function edit(next: typeof empty) {
    if (!next.body && !next.pinned) return discard()
    if (draft === empty) retain(client, key, employeeId)
    client.setQueryData(key, next)
  }
  return { draft, edit, discard, dirty: draft !== empty }
}
