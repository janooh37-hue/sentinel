/**
 * AuthProvider — resolves the signed-in user from the `gssg_session` cookie
 * via TanStack Query (`GET /auth/me`), and exposes login/logout/setUser that
 * mutate the cached session. Status is derived from the query, so there's no
 * manual effect-driven state.
 */

import { useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { closeFeedbackForm } from '@/components/feedback/feedbackFormStore'
import { api, ApiError, type SessionUser } from '@/lib/api'
import { AUTH_KEY, AuthContext, type AuthContextValue, type AuthStatus } from '@/lib/authContext'
import { adoptDraftOwner, draftSession, endDraftSession } from '@/lib/formDrafts'
import { purgePdfCaches } from '@/lib/pdfCachePurge'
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
      try {
        const me = await api.authMe()
        if (!signal.aborted) adoptDraftOwner(me.id, askedAt)
        return me
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          if (!signal.aborted) endDraftSession(undefined, askedAt)
          return null
        }
        throw err
      }
    },
    retry: false,
    staleTime: 5 * 60_000,
  })
  const refetchMe = query.refetch

  const status: AuthStatus = query.isPending ? 'loading' : query.data ? 'authed' : 'anon'
  const user = query.data ?? null

  const login = useCallback(
    (email: string, password: string): Promise<SessionUser> => withPushDeviceLock(async () => {
      const me = await api.login(email, password)
      markActivity()
      // An /auth/me request from the previous session must not repaint it.
      await queryClient.cancelQueries({ queryKey: AUTH_KEY })
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth-me' })
      closeFeedbackForm()
      purgePdfCaches()
      adoptDraftOwner(me.id)
      queryClient.setQueryData(AUTH_KEY, me)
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
        queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth-me' })
        closeFeedbackForm()
        purgePdfCaches()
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
