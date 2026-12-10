/**
 * Bell counts for App feedback. Both queries live under the keys that
 * useNotificationStream refetches when `feedback_mine` / `feedback_inbox`
 * change, so the bell moves with the stream. Scoped shells run no stream; the
 * interval keeps a fleet reporter's own count fresh.
 */
import { useQuery } from '@tanstack/react-query'

import { FEEDBACK_MINE_KEY, feedbackApi } from '@/lib/feedback'

import { INBOX_UNREAD_KEY } from './inboxModel'

/** Own submissions with an unread Reply or status change; shares My feedback's list entry. */
export function useFeedbackMineUnread(enabled: boolean): number {
  const { data } = useQuery({
    queryKey: FEEDBACK_MINE_KEY,
    queryFn: () => feedbackApi.listMine(),
    enabled,
    staleTime: 15_000,
    refetchInterval: 5 * 60_000,
  })
  return enabled ? (data?.filter((item) => item.unread).length ?? 0) : 0
}

/** Unread Feedback inbox submissions; only for FEEDBACK_MANAGE_CAP holders. */
export function useFeedbackInboxUnread(enabled: boolean): number {
  const { data } = useQuery({
    queryKey: INBOX_UNREAD_KEY,
    queryFn: () => feedbackApi.listInbox({ unread: true, limit: 1 }),
    enabled,
    staleTime: 15_000,
  })
  return enabled ? (data?.total ?? 0) : 0
}
