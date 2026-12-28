import type { QueryClient } from '@tanstack/react-query'

import { ApiError, type SessionUser } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'

/** Whether the answer says the right to this is gone. The buttons it gave go with it; when
 *  the session itself ended, so does everything read in it. */
export function lostAccess(qc: QueryClient, err: unknown): boolean {
  if (!(err instanceof ApiError) || (err.status !== 401 && err.status !== 403)) return false
  void qc.invalidateQueries({ queryKey: err.status === 401 ? AUTH_KEY : ['my-capabilities'] })
  return true
}

/** The permit was deleted. */
export const isGone = (err: unknown): boolean => err instanceof ApiError && err.code === 'PERMIT_NOT_FOUND'

/** Reads for a query, and gives null once access is lost, so nothing read before stays. */
export async function readWhileAllowed<T>(qc: QueryClient, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (err) {
    if (lostAccess(qc, err) || isGone(err)) return null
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

/** Runs work of several requests for the account that began it. `still` throws once that
 *  account is gone, and whatever came back after that is dropped. */
export async function forThisAccount<T>(qc: QueryClient, work: (still: () => void) => Promise<T>): Promise<T> {
  const account = (): number | undefined => qc.getQueryData<SessionUser | null>(AUTH_KEY)?.id
  const began = account()
  const still = (): void => {
    if (account() !== began) throw new SessionEnded()
  }
  try {
    return await work(still)
  } finally {
    still()
  }
}
