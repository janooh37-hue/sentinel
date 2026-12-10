/**
 * Whether the signed-in user has a Feedback submission with an unread Reply or
 * status change: the dot on "Help & feedback" and "My feedback".
 *
 * A normal shell reads `feedback_mine` from the bell counts the shell's
 * notification stream keeps fresh (this reader never fetches on its own).
 * Scoped roles have no counts route or stream, so they read their own list,
 * polled at the stream's safety-poll pace; for the inmate reporter, who has
 * no bell, this dot is the only unread signal.
 */
import { useContext } from 'react'
import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import { FEEDBACK_MINE_KEY, feedbackApi } from '@/lib/feedback'
import { scopedRoleOf } from '@/lib/scopedRole'

const COUNTS_KEY = ['notifications', 'counts'] as const
const SCOPED_POLL_MS = 5 * 60_000

export function useFeedbackUnread(): boolean {
  const user = useContext(AuthContext)?.user ?? null
  const scoped = scopedRoleOf(user) !== null
  const counts = useQuery({
    queryKey: COUNTS_KEY,
    queryFn: () => api.getNotificationCounts(),
    enabled: false,
  })
  const mine = useQuery({
    queryKey: FEEDBACK_MINE_KEY,
    queryFn: () => feedbackApi.listMine(),
    enabled: user !== null && scoped,
    refetchInterval: SCOPED_POLL_MS,
  })
  if (scoped) return mine.data?.some((item) => item.unread) ?? false
  return (counts.data?.feedback_mine ?? 0) > 0
}
