import type { QueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'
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
