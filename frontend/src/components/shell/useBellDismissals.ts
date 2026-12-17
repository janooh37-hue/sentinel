import { useEffect } from 'react'

import { todayIso } from '@/lib/leaveDateMath'
import { useLocalStorage } from '@/lib/useLocalStorage'

interface PreviewSnapshot {
  total: number
  keys: string[]
  cutoff: string | null
}

interface BellSnapshot {
  day: string
  summaries: Record<string, string>
  mail: PreviewSnapshot
  decisions: PreviewSnapshot
}

// Each endpoint returns only the newest five. A previously hidden sixth item
// moving into the preview must not be mistaken for a new notification.
export function visiblePreview<T>(
  items: T[], total: number, badge: number, key: (item: T) => string, cleared?: PreviewSnapshot,
) {
  const snapshot = (): PreviewSnapshot => ({
    total: Math.max(total, badge),
    keys: items.map(key),
    cutoff: total > items.length && items.length ? key(items[items.length - 1]) : null,
  })
  if (!cleared || !Array.isArray(cleared.keys)) return { items, total, badge, snapshot }
  const visible = items.filter(item => {
    const id = key(item)
    return (!cleared.cutoff || id > cleared.cutoff) && !cleared.keys.includes(id)
  })
  return {
    items: visible,
    total: Math.max(visible.length, total - cleared.total),
    badge: Math.max(Math.min(visible.length, badge), badge - cleared.total),
    snapshot,
  }
}

export function useBellDismissals(
  userId: number | undefined, summaries: Record<string, string>, ready: boolean,
  feedbackReady: boolean, mailCount: number | undefined, decisionCount: number | undefined,
) {
  const [saved, setSaved] = useLocalStorage<BellSnapshot | null>(`bell-cleared:${userId}`, null)
  // Count-only feeds cannot distinguish two different sets of tasks with the same
  // count. Like the scan-back reminder, never silence those beyond the working day.
  const day = todayIso()
  const cleared = saved?.day === day ? saved : null
  const hidden = cleared?.summaries
  const visible = (name: string, count = 0) => hidden?.[name] === summaries[name] ? 0 : count

  // A drop in the live total retires dismissed items, even with the panel closed.
  // Otherwise reading seven cleared messages would silence the next seven arrivals.
  useEffect(() => {
    if (!cleared || !hidden) return
    const changed = Object.keys(hidden).filter(name => {
      const loaded = name === 'mine' || name === 'feedback' ? feedbackReady : ready
      return loaded && summaries[name] !== hidden[name]
    })
    const mail = Math.min(cleared.mail.total, mailCount ?? cleared.mail.total)
    const decisions = Math.min(cleared.decisions.total, decisionCount ?? cleared.decisions.total)
    if (!changed.length && mail === cleared.mail.total && decisions === cleared.decisions.total) return
    const remaining = { ...hidden }
    for (const name of changed) delete remaining[name]
    setSaved({
      ...cleared, summaries: remaining,
      mail: { ...cleared.mail, total: mail },
      decisions: { ...cleared.decisions, total: decisions },
    })
  }, [ready, feedbackReady, mailCount, decisionCount, cleared, hidden, summaries, setSaved])

  return {
    cleared, visible,
    clear: (mail: PreviewSnapshot, decisions: PreviewSnapshot) => setSaved({ day, summaries, mail, decisions }),
    restore: () => setSaved(null),
  }
}
