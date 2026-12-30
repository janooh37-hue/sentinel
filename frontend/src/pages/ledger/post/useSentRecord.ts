import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { usePassiveRestore } from '../usePassiveRestore'
import { postApi, type PostDetail } from './postApi'

/** The Record a correspondence delivers, when this reader may open it. */
export function useSentRecord(post: PostDetail) {
  const { user } = useAuth()
  const restored = usePassiveRestore()
  const bookId = post.revoked ? null : post.record?.book_id ?? null
  // The paper appears only once its opening is on the tracking history, and
  // no later refresh of the Record adds another one.
  const receipt = useQuery({
    queryKey: ['ledger-record-receipt', user?.id, post.id],
    queryFn: async () => {
      if (!restored && post.sender.id !== user?.id) await postApi.source(bookId!)
      return true
    },
    enabled: bookId !== null,
    staleTime: Infinity, gcTime: 0, retry: false,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  const book = useQuery({
    queryKey: ['books', 'detail', bookId, null],
    queryFn: () => api.getBook(bookId!, undefined, { markRead: false }),
    enabled: bookId !== null && receipt.isSuccess,
    meta: { dropOnRefusal: true },
  })
  const failed = receipt.isError ? receipt : book.isError && !book.data ? book : null
  return {
    bookId,
    book: receipt.isSuccess ? book.data : undefined,
    pending: bookId !== null && !failed && !(receipt.isSuccess && book.data),
    error: failed?.error ?? null,
    retry: () => { void failed?.refetch() },
  }
}
