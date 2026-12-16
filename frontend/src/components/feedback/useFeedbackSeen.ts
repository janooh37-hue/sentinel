import { useContext, useEffect, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'
import { AppLockContext } from '@/lib/appLockContext'
import { FEEDBACK_MINE_KEY, feedbackApi, type FeedbackMineDetail, type FeedbackInboxDetail } from '@/lib/feedback'
import { INBOX_LIST_KEY, inboxDetailKey } from '@/pages/feedbackInbox/inboxModel'

function watchVisibility(update: () => void) {
  document.addEventListener('visibilitychange', update)
  return () => document.removeEventListener('visibilitychange', update)
}

const isVisible = () => document.visibilityState === 'visible'

type Detail = FeedbackMineDetail | FeedbackInboxDetail

/** A stream refresh or prefetch is not an acknowledgement of the conversation. */
export function useFeedbackSeen(view: 'mine' | 'inbox', detail: Pick<Detail, 'id' | 'version' | 'unread'> | undefined) {
  const qc = useQueryClient()
  const locked = useContext(AppLockContext)
  const visible = useSyncExternalStore(watchVisibility, isVisible)
  const { id, version, unread } = detail ?? {}

  useEffect(() => {
    if (locked || !visible || id === undefined || version === undefined) return
    const queryKey = view === 'mine' ? [...FEEDBACK_MINE_KEY, id] : inboxDetailKey(id)
    const refresh = () => { void qc.invalidateQueries({ queryKey, exact: true }) }
    // A withdrawal or a second message may leave the unread count unchanged.
    const poll = window.setInterval(refresh, 30_000)
    const acknowledge = () => {
      if (!isVisible()) return
      void feedbackApi.seen(view, id, version).then(() => {
        qc.setQueryData<Detail>(queryKey, current => current?.version === version ? { ...current, unread: false } : current)
        if (view === 'mine') {
          void qc.invalidateQueries({ queryKey: FEEDBACK_MINE_KEY, exact: true })
        } else {
          void qc.invalidateQueries({ queryKey: INBOX_LIST_KEY })
        }
        void qc.invalidateQueries({ queryKey: ['notifications', 'counts'] })
      }, (error: unknown) => {
        // Never clear a newer message. Other failures keep the unread marker for the next visit.
        if (error instanceof ApiError && error.status === 409) refresh()
      })
    }
    const frame = unread ? requestAnimationFrame(acknowledge) : undefined
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      window.clearInterval(poll)
    }
  }, [id, locked, qc, unread, version, view, visible])
}
