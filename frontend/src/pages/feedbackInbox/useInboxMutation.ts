import { useMutation, useQueryClient } from '@tanstack/react-query'

import { ApiError } from '@/lib/api'
import type { FeedbackInboxDetail } from '@/lib/feedback'
import { toast } from '@/lib/toast'

import { INBOX_LIST_KEY, inboxDetailKey, inboxErrorMessage } from './inboxModel'

export function useInboxMutation<V>(
  id: number,
  mutationFn: (variables: V) => Promise<FeedbackInboxDetail>,
  onDone: (variables: V) => void,
) {
  const client = useQueryClient()
  const detailKey = inboxDetailKey(id)
  return useMutation({
    mutationFn,
    onSuccess: async (next, variables) => {
      await client.cancelQueries({ queryKey: detailKey, exact: true })
      client.setQueryData<FeedbackInboxDetail>(detailKey, (current) =>
        current && current.version > next.version ? current : next,
      )
      void client.invalidateQueries({ queryKey: INBOX_LIST_KEY })
      void client.invalidateQueries({ queryKey: ['notifications', 'counts'] })
      onDone(variables)
    },
    onError: async (error) => {
      toast.error(inboxErrorMessage(error))
      if (error instanceof ApiError && error.status === 409) {
        void client.invalidateQueries({ queryKey: INBOX_LIST_KEY })
        await client.invalidateQueries({ queryKey: detailKey, exact: true })
      }
    },
  })
}
