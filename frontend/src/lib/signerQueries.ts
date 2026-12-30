import { queryOptions } from '@tanstack/react-query'

import { api } from '@/lib/api'
import { accessGuard } from '@/lib/lostAccess'

/** Who may sign. Several screens share these lists, so once refused the query cache
 *  (`deviceCache.ts`) forgets them for all, and an ended session closes the app. */
function signerQuery<T>(queryKey: string[], read: () => Promise<T[]>) {
  return queryOptions({
    queryKey,
    queryFn: async ({ client }) => {
      const refused = accessGuard(client)
      try {
        return await read()
      } catch (err) {
        refused(err)
        throw err
      }
    },
    meta: { dropOnRefusal: true },
  })
}

/** The active signing managers. */
export const managersQuery = signerQuery(['managers'], () => api.listManagers())
/** Accounts that may approve. */
export const approversQuery = signerQuery(['books', 'approvers'], () => api.listApprovers())
