import type { QueryClient } from '@tanstack/react-query'

import { ApiError, type SessionUser } from '@/lib/api'
import { forgetAccountData } from '@/lib/accountData'
import { AUTH_KEY } from '@/lib/authContext'

/** Who is signed in. */
const accountOf = (qc: QueryClient): number | undefined => qc.getQueryData<SessionUser | null>(AUTH_KEY)?.id

/** Whether the answer says the right to this is gone. The capability it names is taken away
 *  here at once, and the server is asked what is left: if it cannot answer now, nothing stays
 *  open meanwhile. A refusal that names none is about one record, such as a letter's paper,
 *  and takes no capability away. */
export function lostAccess(qc: QueryClient, err: unknown): boolean {
  if (!(err instanceof ApiError) || (err.status !== 401 && err.status !== 403)) return false
  if (err.status === 401) {
    qc.setQueryData(AUTH_KEY, null)
    forgetAccountData(qc)
    void qc.invalidateQueries({ queryKey: AUTH_KEY })
    return true
  }
  const { capability } = err.details
  if (capability !== undefined) qc.setQueryData<string[]>(['my-capabilities'], (now) => (now ?? []).filter((one) => one !== capability))
  void qc.invalidateQueries({ queryKey: ['my-capabilities'] })
  return true
}

/** Whether a scan may still be read or sent, as far as is known here right now. */
export const maySendScans = (qc: QueryClient): boolean =>
  qc.getQueryData(AUTH_KEY) !== null && qc.getQueryData<string[]>(['my-capabilities'])?.includes('permits.edit') !== false

/** For a request about to be sent: judges its refusal, unless another account signed in
 *  meanwhile, whom an old refusal says nothing about. */
export function accessGuard(qc: QueryClient): (err: unknown) => boolean {
  const asked = accountOf(qc)
  return (err) => accountOf(qc) === asked && lostAccess(qc, err)
}

/** The permit was deleted. */
export const isGone = (err: unknown): boolean => err instanceof ApiError && err.code === 'PERMIT_NOT_FOUND'

/** Reads for a query, and gives null once access is lost, so nothing read before stays. */
export async function readWhileAllowed<T>(qc: QueryClient, read: () => Promise<T>): Promise<T | null> {
  const refused = accessGuard(qc)
  try {
    return await read()
  } catch (err) {
    if (refused(err) || isGone(err)) return null
    throw err
  }
}

/** Empties a query for good: an older read still on its way must not bring its data back. */
export async function forget(qc: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  await qc.cancelQueries({ queryKey, exact: true })
  qc.setQueryData(queryKey, null)
}

/** Drops a deleted permit and what was read about it. Whatever shows it closes. */
export async function forgetPermit(qc: QueryClient, id: number): Promise<void> {
  await Promise.all([forget(qc, ['permit', id, 'letter-changes']), forget(qc, ['permit', id])])
  void qc.invalidateQueries({ queryKey: ['permits-list'] })
}

/** The account that began something signed out before it was finished. */
export class SessionEnded extends Error {}

/** What work of several requests has to ask before each of them. */
export interface Run {
  /** Throws once the account that began it is gone. */
  still: () => void
  /** Whether scans may be sent, and could be ever since it began. The right may have come
   *  back meanwhile, but what was chosen before it went is not sent by itself. */
  maySend: () => boolean
}

/** Runs work of several requests for the account that began it. Whatever comes back after
 *  that account is gone is dropped. */
export async function forThisAccount<T>(qc: QueryClient, work: (run: Run) => Promise<T>): Promise<T> {
  const began = accountOf(qc)
  const still = (): void => {
    if (accountOf(qc) !== began) throw new SessionEnded()
  }
  let allowed = maySendScans(qc)
  const stopWatching = qc.getQueryCache().subscribe(() => {
    allowed &&= maySendScans(qc)
  })
  try {
    return await work({ still, maySend: () => allowed })
  } finally {
    stopWatching()
    still()
  }
}
