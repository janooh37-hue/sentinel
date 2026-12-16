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

import { AuthContext } from '@/lib/authContext'
import { useFeedbackMineUnread } from '@/pages/feedbackInbox/useFeedbackCounts'

export function useFeedbackUnread(): boolean {
  const user = useContext(AuthContext)?.user
  return useFeedbackMineUnread(user) > 0
}
