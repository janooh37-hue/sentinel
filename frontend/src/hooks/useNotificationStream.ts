/**
 * useNotificationStream — shell-level SSE consumer. Mounted ONCE in App's Shell.
 *
 * Opens EventSource('/api/v1/notifications/stream') and writes each `counts`
 * frame into the ['notifications','counts'] cache. Whenever those counts
 * change — from the stream or the 5-minute safety poll — only the queries
 * behind the changed counts are refetched, and a browser Notification fires
 * for any count that ROSE. The first counts seen are a baseline.
 *
 * Counts and streaming are active only when `enabled` is true. Push can be
 * enabled independently for scoped roles whose ceiling does not open counts.
 *
 * Mirrors the invalidation half of pages/ledger/outlook/useSyncStatus.ts, but
 * shell-level and event-driven instead of polled.
 */

import { useContext, useEffect, useRef } from 'react'
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { api, type NotificationCounts } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import { FEEDBACK_INBOX_KEY, FEEDBACK_MINE_KEY } from '@/lib/feedback'
import { subscribeToPush } from '@/lib/push'

const STREAM_URL = '/api/v1/notifications/stream'
const SAFETY_POLL_MS = 5 * 60_000 // fallback only; stream is the live path

export const notificationCountsOptions = queryOptions({
  queryKey: ['notifications', 'counts'],
  queryFn: () => api.getNotificationCounts(),
  staleTime: SAFETY_POLL_MS,
})

type Key = keyof NotificationCounts

/** The cached queries each count stands for; only these refetch when it changes. */
const QUERIES_BY_COUNT: Record<Key, readonly (readonly string[])[]> = {
  approvals: [['books', 'approval-summary'], ['books', 'awaiting']],
  decisions: [['notifications', 'decisions'], ['books', 'approval-log']],
  leaves: [['leaves-list', 'awaiting-return-count']],
  scans: [['scan-inbox', 'count']],
  emails: [['ledger', 'unread-recent'], ['ledger-unread-count']],
  monthly_reviews: [['inmate-register', 'awaiting-close']],
  monthly_approvals: [['inmate-register', 'awaiting-close']],
  inbox: [['books', 'inbox-summary']],
  feedback_mine: [FEEDBACK_MINE_KEY],
  feedback_inbox: [FEEDBACK_INBOX_KEY],
}

export function useNotificationStream(enabled = true, { pushEnabled = enabled }: { pushEnabled?: boolean } = {}): void {
  const qc = useQueryClient()
  const { t } = useTranslation()
  const prevRef = useRef<NotificationCounts | null>(null)
  const userId = useContext(AuthContext)?.user?.id

  // One-time permission request (never re-prompt on 'denied').
  // After the browser grants permission, also make sure this device's Web Push
  // subscription is registered to the signed-in user, so the backend can push
  // when the tab is closed. subscribeToPush only hits the network when the
  // user, locale or endpoint changed. Only active under HTTPS
  // (window.isSecureContext). Errors are logged and never propagated.
  useEffect(() => {
    if (!pushEnabled || userId === undefined) return
    if (typeof Notification === 'undefined') return
    const swAvailable = 'serviceWorker' in navigator && navigator.serviceWorker != null
    const subscribe = (): void => {
      void subscribeToPush(userId).catch((err: unknown) => {
        console.warn('[push] subscribe failed:', err)
      })
    }
    if (Notification.permission !== 'default') {
      if (Notification.permission === 'granted' && window.isSecureContext && swAvailable) subscribe()
      return
    }
    void Notification.requestPermission().then((perm) => {
      if (perm === 'granted' && window.isSecureContext && swAvailable) subscribe()
    })
  }, [pushEnabled, userId])

  // Safety poll — low frequency; stream does the real-time work.
  const { data: counts } = useQuery({
    ...notificationCountsOptions,
    refetchInterval: SAFETY_POLL_MS,
    enabled,
  })

  // Diff every new counts value (stream frame or poll) against the last one.
  useEffect(() => {
    if (!enabled) {
      // Next enable starts from a fresh baseline: no stale Notification.
      prevRef.current = null
      return
    }
    if (!counts) return
    const prev = prevRef.current
    prevRef.current = counts
    if (prev === null) return

    const changed = (Object.keys(QUERIES_BY_COUNT) as Key[]).filter((k) => counts[k] !== prev[k])
    const queryKeys = new Map(
      changed.flatMap((k) => QUERIES_BY_COUNT[k]).map((key) => [key.join('\u0000'), key]),
    )
    queryKeys.forEach((queryKey) => void qc.invalidateQueries({ queryKey }))

    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    // App feedback has no title here: its events already arrive by Web Push.
    const titles: Partial<Record<Key, string>> = {
      approvals: t('nav.bell.notify.approval', {
        defaultValue: 'A document needs your approval',
      }),
      decisions: t('nav.bell.notify.decision'),
      leaves: t('nav.bell.notify.leave', {
        defaultValue: 'A leave request needs action',
      }),
      scans: t('nav.bell.notify.scan', {
        defaultValue: 'A scan was attached to a record',
      }),
      emails: t('nav.bell.notify.email', {
        defaultValue: 'New email in your inbox',
      }),
      monthly_reviews: t('nav.bell.notify.monthlyReview'),
      monthly_approvals: t('nav.bell.notify.monthlyApproval'),
      // Neutral on purpose: a lock-screen toast must not leak a record's subject.
      inbox: t('books.inbox.notify'),
    }
    changed.forEach((k) => {
      const title = titles[k]
      if (title === undefined || counts[k] <= prev[k]) return
      try {
        new Notification(title, { tag: `gssg-${k}` })
      } catch {
        // Ignore — Notification constructor can throw in restricted contexts.
      }
    })
  }, [counts, enabled, qc, t])

  useEffect(() => {
    if (!enabled) return

    let es: EventSource | null = null
    try {
      // same-origin → session cookie carried automatically
      es = new EventSource(STREAM_URL)
      es.addEventListener('counts', (e: MessageEvent) => {
        try {
          const next = JSON.parse(e.data as string) as NotificationCounts
          // Structural sharing keeps the old reference for an identical
          // frame, so the diff effect above only runs on a real change.
          qc.setQueryData(notificationCountsOptions.queryKey, next)
        } catch {
          // Malformed SSE frame — ignore and wait for the next.
        }
      })
      // EventSource auto-reconnects on transient drops; the safety poll covers
      // a hard failure where it can't reconnect.
    } catch {
      es = null
    }

    return () => {
      es?.close()
    }
  }, [enabled, qc])
}
