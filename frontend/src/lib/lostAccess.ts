import type { QueryClient } from '@tanstack/react-query'

import { forgetAccountData } from '@/lib/accountData'
import { ApiError, type SessionUser } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'

/** The capability that owns the employee-requests page and its drafts. */
export const PORTAL_ACCESS = 'portal.manage'

const PORTAL_QUERY_PREFIXES = [
  'employee-requests',
  'employee-page-link',
  'employee-page-readiness',
  'employee-request-decline-draft',
  'employee-page-invite-draft',
  'employee-page-revoke',
] as const

const watched = new WeakSet<object>()

/** Drop every protected employee-requests read and staff draft for this account. */
function purgePortalData(qc: QueryClient): void {
  // Removing a Query destroys it and cancels its fetch, including the AbortSignal.
  qc.removeQueries({
    predicate: ({ queryKey }) => PORTAL_QUERY_PREFIXES.some((prefix) => prefix === queryKey[0]),
  })
}

/** Purge the page's cached reads and drafts whenever a capability refresh loses portal.manage.
 *  Installed once per cache and kept after the page unmounts, so a later refresh still evicts. */
export function watchPortalAccess(qc: QueryClient): void {
  const cache = qc.getQueryCache()
  if (watched.has(cache)) return
  watched.add(cache)
  cache.subscribe((event) => {
    if (event.type !== 'updated') return
    const query = event.query
    if (query.queryKey[0] !== 'my-capabilities' || query.queryKey.length !== 1) return
    const { data, error } = query.state
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      if (Array.isArray(data) && data.includes(PORTAL_ACCESS)) {
        qc.setQueryData(['my-capabilities'], data.filter(cap => cap !== PORTAL_ACCESS))
      } else purgePortalData(qc)
      return
    }
    if (Array.isArray(data) && !data.includes(PORTAL_ACCESS)) purgePortalData(qc)
  })
}

/** Who is signed in. */
export const accountOf = (qc: QueryClient): number | undefined =>
  qc.getQueryData<SessionUser | null>(AUTH_KEY)?.id

/** Whether the answer says the right to this is gone. The capability it names is taken away
 *  here at once, and the server is asked what is left: if it cannot answer now, nothing stays
 *  open meanwhile. A refusal that names none is about one record, such as a letter's paper,
 *  and takes no capability away. A refusal for portal.manage also purges the employee-request
 *  queue and its drafts. */
export function lostAccess(qc: QueryClient, err: unknown, impliedCapability?: string): boolean {
  if (!(err instanceof ApiError) || (err.status !== 401 && err.status !== 403)) return false
  if (err.status === 401) {
    qc.setQueryData(AUTH_KEY, null)
    forgetAccountData(qc)
    void qc.invalidateQueries({ queryKey: AUTH_KEY })
    return true
  }
  const named = err.details.capability
  const capability = typeof named === 'string' ? named : impliedCapability
  if (capability !== undefined) {
    qc.setQueryData<string[]>(['my-capabilities'], (now) => (now ?? []).filter((one) => one !== capability))
  }
  void qc.invalidateQueries({ queryKey: ['my-capabilities'] })
  return true
}

/** For a request about to be sent: judges its refusal, unless another account signed in
 *  meanwhile, whom an old refusal says nothing about. `impliedCapability` covers routes
 *  whose only refusal is that capability when an older server omitted its name. */
export function accessGuard(
  qc: QueryClient,
  impliedCapability?: string,
): (err: unknown) => boolean {
  const asked = accountOf(qc)
  return (err) => accountOf(qc) === asked && lostAccess(qc, err, impliedCapability)
}
