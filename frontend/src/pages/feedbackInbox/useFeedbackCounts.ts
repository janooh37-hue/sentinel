import { useQuery } from '@tanstack/react-query'

import { notificationCountsOptions } from '@/hooks/useNotificationStream'
import type { SessionUser } from '@/lib/api'
import { FEEDBACK_MINE_KEY, feedbackApi } from '@/lib/feedback'
import { scopedRoleOf } from '@/lib/scopedRole'

/** Only scoped shells need a list query: they cannot open the counts stream. */
export function useFeedbackMineUnread(user: SessionUser | null | undefined): number {
  const scoped = scopedRoleOf(user) !== null
  const counts = useQuery({ ...notificationCountsOptions, enabled: false, select: data => data.feedback_mine })
  const mine = useQuery({
    queryKey: FEEDBACK_MINE_KEY,
    queryFn: feedbackApi.listMine,
    enabled: scoped,
    staleTime: 15_000,
    refetchInterval: 5 * 60_000,
    select: items => items.filter(item => item.unread).length,
  })
  return user ? (scoped ? mine.data : counts.data) ?? 0 : 0
}

export function useFeedbackInboxUnread(enabled: boolean): number {
  const counts = useQuery({ ...notificationCountsOptions, enabled: false, select: data => data.feedback_inbox })
  return enabled ? counts.data ?? 0 : 0
}
