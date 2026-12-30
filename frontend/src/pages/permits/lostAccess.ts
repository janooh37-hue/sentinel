import type { QueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'
import { accessGuard, accountOf } from '@/lib/lostAccess'

/** Whether a scan may still be read or sent, as far as is known here right now. */
export const maySendScans = (qc: QueryClient): boolean =>
  qc.getQueryData(AUTH_KEY) !== null && qc.getQueryData<string[]>(['my-capabilities'])?.includes('permits.edit') !== false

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
