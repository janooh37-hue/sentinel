import type { QueryClient } from '@tanstack/react-query'

import { closeFeedbackForm } from '@/components/feedback/feedbackFormStore'
import { closeDeviceCache } from '@/lib/deviceCache'
import { purgePdfCaches } from '@/lib/pdfCachePurge'

/** Drops what was read for one account, so that the next does not see it. */
export function forgetAccountData(queryClient: QueryClient): void {
  closeDeviceCache()
  queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth-me' })
  closeFeedbackForm()
  purgePdfCaches()
}
