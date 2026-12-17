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
  mailAfterId?: number
  decisions: PreviewSnapshot
}

interface PreviewFeed<T> {
  items: T[]
  total?: number
  badge?: number
  key: (item: T) => string
}

// Each endpoint returns only the newest five. A previously hidden sixth item
// moving into the preview must not be mistaken for a new notification.
function visiblePreview<T>(feed: PreviewFeed<T>, cleared?: PreviewSnapshot) {
  const { items, key, total = 0, badge = total } = feed
  const snapshot = (): PreviewSnapshot => ({
    total: Math.max(total, badge),
    keys: items.map(key),
    cutoff: total > items.length && items.length ? key(items[items.length - 1]) : null,
  })
  if (!cleared || !Array.isArray(cleared.keys)) return { items, total, badge, snapshot, remaining: 0 }
  const visible = items.filter(item => {
    const id = key(item)
    return (!cleared.cutoff || id > cleared.cutoff) && !cleared.keys.includes(id)
  })
  // Only subtract known arrivals from their own response, never a separately
  // refreshed badge. An unloaded preview says nothing about the hidden count.
  const remaining = Math.min(
    cleared.total, feed.badge ?? cleared.total,
    feed.total === undefined ? cleared.total : total - visible.length,
  )
  return {
    items: visible,
    total: Math.max(visible.length, Math.min(total, badge) - remaining),
    badge: Math.max(Math.min(visible.length, badge), badge - remaining),
    snapshot,
    remaining,
  }
}

export function useBellDismissals<D>(
  userId: number | undefined, summaries: Record<string, string>, ready: boolean,
  feedbackReady: boolean, latestMailId: number | undefined, decisionFeed: PreviewFeed<D>,
) {
  const [saved, setSaved] = useLocalStorage<BellSnapshot | null>(`bell-cleared:${userId}`, null)
  // Count-only feeds cannot distinguish two different sets of tasks with the same
  // count. Like the scan-back reminder, never silence those beyond the working day.
  const day = todayIso()
  const cleared = saved?.day === day ? saved : null
  const hidden = cleared?.summaries
  const visible = (name: string, count = 0) => hidden?.[name] === summaries[name] ? 0 : count

  const decisionPreview = visiblePreview(decisionFeed, cleared?.decisions)
  const decisions = decisionPreview.remaining

  // Retire changed summaries and acknowledged decisions, even while closed.
  useEffect(() => {
    if (!cleared || !hidden) return
    const changed = Object.keys(hidden).filter(name => {
      const loaded = name === 'mine' || name === 'feedback' ? feedbackReady : ready
      return loaded && summaries[name] !== hidden[name]
    })
    if (!changed.length && decisions === cleared.decisions.total) return
    const remaining = { ...hidden }
    for (const name of changed) delete remaining[name]
    setSaved({
      ...cleared, summaries: remaining,
      decisions: { ...cleared.decisions, total: decisions },
    })
  }, [ready, feedbackReady, decisions, cleared, hidden, summaries, setSaved])

  return {
    cleared, visible, decisionPreview,
    clear: () => setSaved({
      day, summaries, decisions: decisionPreview.snapshot(),
      mailAfterId: Math.max(latestMailId ?? 0, cleared?.mailAfterId ?? 0) || undefined,
    }),
    restore: () => setSaved(null),
  }
}
