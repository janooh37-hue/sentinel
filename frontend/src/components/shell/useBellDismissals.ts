import { useEffect } from 'react'

import { todayIso } from '@/lib/leaveDateMath'
import { useLocalStorage } from '@/lib/useLocalStorage'

interface BellSnapshot {
  day: string
  summaries: Record<string, string>
  mailAfterId?: number
  postAfterId?: number
  decisionsAfter?: string
}

export function useBellDismissals(
  userId: number | undefined, summaries: Record<string, string>, ready: boolean, feedbackReady: boolean,
) {
  const [saved, setSaved] = useLocalStorage<BellSnapshot | null>(`bell-cleared:${userId}`, null)
  // Count-only feeds cannot distinguish two different sets of tasks with the same
  // count. Like the scan-back reminder, never silence those beyond the working day.
  const day = todayIso()
  const cleared = saved?.day === day ? saved : null
  const hidden = cleared?.summaries
  const visible = (name: string, count = 0) => hidden?.[name] === summaries[name] ? 0 : count

  // A changed summary is live again even if it later returns to the old count.
  useEffect(() => {
    if (!cleared || !hidden) return
    const changed = Object.keys(hidden).filter(name => {
      const loaded = name === 'mine' || name === 'feedback' || name === 'phones' ? feedbackReady : ready
      return loaded && summaries[name] !== hidden[name]
    })
    if (!changed.length) return
    const remaining = { ...hidden }
    for (const name of changed) delete remaining[name]
    setSaved({ ...cleared, summaries: remaining })
  }, [ready, feedbackReady, cleared, hidden, summaries, setSaved])

  return {
    cleared, visible,
    clear: (latestMailId?: number, latestDecision?: string, latestPostId?: number) => setSaved({
      day, summaries,
      mailAfterId: Math.max(latestMailId ?? 0, cleared?.mailAfterId ?? 0) || undefined,
      decisionsAfter: latestDecision ?? cleared?.decisionsAfter,
      postAfterId: Math.max(latestPostId ?? 0, cleared?.postAfterId ?? 0) || undefined,
    }),
    restore: () => setSaved(null),
  }
}
