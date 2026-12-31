import { createContext, useCallback, useContext, useEffect, useState } from 'react'

import { PortalError } from './api'
import type { Lang, Strings } from './strings'

export interface PageContext {
  lang: Lang
  s: Strings
  go: (screen: string) => void
  /** The signed-in time ended: show the sign-in screen with the reason. */
  signedOut: () => void
}
export const Page = createContext<PageContext | null>(null)
export function usePage(): PageContext {
  const page = useContext(Page)
  if (!page) throw new Error('Outside the employee page')
  return page
}

export const FIELD =
  'min-h-[3.25rem] w-full rounded-xl border-2 border-border-strong bg-surface px-4 text-[1.15em] text-foreground focus-visible:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

export interface SendState {
  busy: boolean
  problem: string | null
  run: (work: () => Promise<unknown>) => Promise<boolean>
}

/** Run one send at a time and turn a failure into words. */
export function useSend(owner?: string): SendState {
  const { signedOut } = usePage()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<{ owner?: string; code: string } | null>(null)
  const run = useCallback(
    async (work: () => Promise<unknown>): Promise<boolean> => {
      setBusy(true)
      setFailure(null)
      try {
        await work()
        return true
      } catch (error) {
        const code = error instanceof PortalError ? error.code : 'UNKNOWN'
        if (code === 'PORTAL_SIGN_IN') signedOut()
        else setFailure({ owner, code })
        return false
      } finally {
        setBusy(false)
      }
    },
    [signedOut, owner],
  )
  return { busy, problem: failure && failure.owner === owner ? failure.code : null, run }
}

export function useLoad<T>(load: () => Promise<T>, key: string) {
  const { signedOut } = usePage()
  const [state, setState] = useState<{ key: string; data?: T; problem?: string }>({ key: '' })
  const [round, setRound] = useState(0)
  const wanted = `${key}#${round}`
  useEffect(() => {
    let current = true
    load().then(
      (data) => current && setState({ key: wanted, data }),
      (error: unknown) => {
        if (!current) return
        const code = error instanceof PortalError ? error.code : 'UNKNOWN'
        if (error instanceof PortalError && (error.status === 401 || error.status === 403)) signedOut()
        else setState({ key: wanted, problem: code })
      },
    )
    return () => {
      current = false
    }
    // `load` is a new function on every render; `wanted` says when to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted])
  const ready = state.key === wanted
  return {
    data: ready ? state.data : undefined,
    problem: ready ? (state.problem ?? null) : null,
    reload: () => setRound((n) => n + 1),
  }
}
