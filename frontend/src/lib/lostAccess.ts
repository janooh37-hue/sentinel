import type { QueryClient } from '@tanstack/react-query'

import { forgetAccountData } from '@/lib/accountData'
import { ApiError, type SessionUser } from '@/lib/api'
import { AUTH_KEY } from '@/lib/authContext'

/** Who is signed in. */
export const accountOf = (qc: QueryClient): number | undefined => qc.getQueryData<SessionUser | null>(AUTH_KEY)?.id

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

/** For a request about to be sent: judges its refusal, unless another account signed in
 *  meanwhile, whom an old refusal says nothing about. */
export function accessGuard(qc: QueryClient): (err: unknown) => boolean {
  const asked = accountOf(qc)
  return (err) => accountOf(qc) === asked && lostAccess(qc, err)
}
