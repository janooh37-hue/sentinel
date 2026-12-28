import type { QueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'

/** Whether the answer says the right to this is gone. The buttons it gave go with it. */
export function lostAccess(qc: QueryClient, err: unknown): boolean {
  if (!(err instanceof ApiError) || (err.status !== 401 && err.status !== 403)) return false
  void qc.invalidateQueries({ queryKey: ['my-capabilities'] })
  return true
}

/** Reads for a query, and gives null once access is lost, so nothing read before stays. */
export async function readWhileAllowed<T>(qc: QueryClient, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (err) {
    if (lostAccess(qc, err)) return null
    throw err
  }
}
