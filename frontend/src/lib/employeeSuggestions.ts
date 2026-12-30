import { queryOptions } from '@tanstack/react-query'

import { api } from './api'

/** Every place and position in use, for the Employees page. The duty roster holds
 *  only the staff its reader may choose, so its places can be incomplete. Like it, these
 *  are forgotten once refused (`deviceCache.ts`). */
export const employeeSuggestionsQuery = queryOptions({
  queryKey: ['employees', 'suggestions'],
  queryFn: api.listEmployeeSuggestions,
  meta: { dropOnRefusal: true },
})
