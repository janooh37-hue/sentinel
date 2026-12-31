import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { useState } from 'react'

import { api, type BookSigningClosingRead } from '@/lib/api'

export interface SigningClosing {
  query: UseQueryResult<BookSigningClosingRead>
  /** True once the signer has been shown the name that will print, or when the
   *  paper has none to check: only then may the signature be confirmed. */
  ready: boolean
  confirmed: string | undefined
  setConfirmed: (checked: boolean) => void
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
  const [accepted, setAccepted] = useState<string>()
  const settled = enabled && query.isSuccess && query.fetchStatus === 'idle'
    && (query.data.action === 'keep' || query.data.action === 'replace')
  const review = settled && query.data.requires_confirmation
  const digest = review ? query.data.closing_digest : null
  // Closing, changing papers or losing a successful read discards the check.
  if (accepted && accepted !== digest) setAccepted(undefined)
  const confirmed = accepted && accepted === digest ? accepted : undefined
  return {
    query,
    ready: !wordWritten || (settled && (!review || !!confirmed)),
    confirmed,
    setConfirmed: (checked) => setAccepted(checked && digest ? digest : undefined),
  }
}
