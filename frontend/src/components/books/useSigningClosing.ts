import { useQuery, type UseQueryResult } from '@tanstack/react-query'

import { api, type BookSigningClosingRead } from '@/lib/api'

export interface SigningClosing {
  query: UseQueryResult<BookSigningClosingRead>
  /** True once the signer has been shown the name that will print, or when the
   *  paper has none to check: only then may the signature be confirmed. */
  ready: boolean
}

/** The closing of a Word-written paper, read afresh each time the sign
 *  confirmation opens. It asks only for papers without form fields. */
export function useSigningClosing(bookId: number | undefined, versionId: number | undefined, wordWritten: boolean, open: boolean): SigningClosing {
  const enabled = open && wordWritten && bookId !== undefined && versionId !== undefined
  const query = useQuery({
    queryKey: ['books', 'signing-closing', bookId, versionId],
    queryFn: () => api.getSigningClosing(bookId!, versionId!),
    enabled,
    meta: { dropOnRefusal: true },
    staleTime: 0,
    gcTime: 0,
  })
  const settled = query.isSuccess && !query.isFetching && (query.data?.action === 'keep' || query.data?.action === 'replace')
  return { query, ready: !wordWritten || settled }
}
