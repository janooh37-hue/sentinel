/**
 * AuthProvider — resolves the signed-in user from the `gssg_session` cookie
 * via TanStack Query (`GET /auth/me`), and exposes login/logout/setUser that
 * mutate the cached session. Status is derived from the query, so there's no
 * manual effect-driven state.
 */

import { useCallback, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { forgetAccountData } from '@/lib/accountData'
import { api, ApiError, type SessionUser } from '@/lib/api'
import { AUTH_KEY, AuthContext, type AuthContextValue, type AuthStatus } from '@/lib/authContext'
import { closeDeviceCache, openDeviceCache } from '@/lib/deviceCache'
import { adoptDraftOwner, draftSession, endDraftSession, SESSION_KEY } from '@/lib/formDrafts'
import { logoutWithPush, withPushDeviceLock } from '@/lib/push'
import { markActivity } from '@/lib/useLockState'

export function AuthProvider({ children }: { children: React.ReactNode }): React.JSX.Element {
  const queryClient = useQueryClient()

  const query = useQuery<SessionUser | null>({
    queryKey: AUTH_KEY,
    // A 401 means "not signed in" — resolve it to null so the query stays in a
    // success state and status derivation is a clean data-presence check.
    // A check overtaken by sign-in or sign-out, here (aborted) or in another tab
    // (the session count moved), says nothing about who owns the form drafts
    // now. A network or server error says nothing either.
    queryFn: async ({ signal }) => {
      const askedAt = draftSession()
      // Before the answer is published: nothing of an earlier account's stays.
      const answered = (id?: number): void => {
        const before = queryClient.getQueryData<SessionUser | null>(AUTH_KEY)?.id
        if (before !== undefined && before !== id) forgetAccountData(queryClient)
      }
      try {
        const me = await api.authMe()
        if (!signal.aborted) {
          answered(me.id)
          adoptDraftOwner(me.id, askedAt)
          // Before the answer is published, so the first screen finds its data.
          const first = queryClient.getQueryData(AUTH_KEY) === undefined
          await openDeviceCache(queryClient, me.device_cache_key, { restore: first, signal })
        }
        return me
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          if (!signal.aborted) {
            answered()
            closeDeviceCache()
            endDraftSession(undefined, askedAt)
          }
          return null
        }
        throw err
      }
    },
    retry: false,
    staleTime: 5 * 60_000,
  })
  const refetchMe = query.refetch

  // Tabs share the session cookie: after a sign-in or sign-out elsewhere, ask
  // who is signed in now. What is on screen stays until the answer says otherwise.
  useEffect(() => {
    const askAgain = (event: StorageEvent): void => {
      if (event.key !== SESSION_KEY) return
      // A question still out was asked before the change.
      void queryClient.cancelQueries({ queryKey: AUTH_KEY }).then(() => refetchMe())
    }
    window.addEventListener('storage', askAgain)
    return () => window.removeEventListener('storage', askAgain)
  }, [queryClient, refetchMe])

  const status: AuthStatus = query.isPending ? 'loading' : query.data ? 'authed'
    : query.data === undefined ? 'unknown' : 'anon'
  const user = query.data ?? null

  const login = useCallback(
    (email: string, password: string): Promise<SessionUser> => withPushDeviceLock(async () => {
      const me = await api.login(email, password)
      markActivity()
      // An /auth/me request from the previous session must not repaint it.
      await queryClient.cancelQueries({ queryKey: AUTH_KEY })
      forgetAccountData(queryClient)
      adoptDraftOwner(me.id)
      queryClient.setQueryData(AUTH_KEY, me)
      void openDeviceCache(queryClient, me.device_cache_key, { restore: false })
      return me
    }),
    [queryClient],
  )

  const logout = useCallback((): Promise<void> => {
    const userId = queryClient.getQueryData<SessionUser | null>(AUTH_KEY)?.id
    return withPushDeviceLock(async () => {
      // A queued stale logout must not clear a newly signed-in local user.
      if (queryClient.getQueryData<SessionUser | null>(AUTH_KEY)?.id !== userId) return
      try {
        await logoutWithPush(userId)
      } finally {
        await queryClient.cancelQueries({ queryKey: AUTH_KEY })
        queryClient.setQueryData(AUTH_KEY, null)
        forgetAccountData(queryClient)
        endDraftSession(userId)
      }
    })
  }, [queryClient])

  const refetch = useCallback(async (): Promise<void> => {
    await refetchMe()
  }, [refetchMe])

  const setUser = useCallback(
    (next: SessionUser): void => {
      adoptDraftOwner(next.id)
      queryClient.setQueryData(AUTH_KEY, next)
    },
    [queryClient],
  )

  const value: AuthContextValue = { user, status, login, logout, refetch, setUser }
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
