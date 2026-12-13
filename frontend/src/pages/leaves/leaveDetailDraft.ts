import { createContext, useContext, useLayoutEffect } from 'react'

export const LeaveDetailDraftContext = createContext<{
  compactViewport: boolean
  retain: () => () => void
} | null>(null)

/** Keep the current detail surface mounted until its active work is done. */
export function useRetainLeaveDetail(active: boolean): boolean {
  const layout = useContext(LeaveDetailDraftContext)
  const retain = layout?.retain
  useLayoutEffect(() => {
    if (active) return retain?.()
  }, [active, retain])
  return layout?.compactViewport ?? false
}
