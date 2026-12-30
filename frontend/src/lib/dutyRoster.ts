import { queryOptions } from '@tanstack/react-query'

import { api, type EmployeeLookupItem } from './api'

const PAGE = 500

/** Every employee, page by page: the server returns at most 500 at a time. */
export async function loadDutyRoster(): Promise<EmployeeLookupItem[]> {
  const { items, total } = await api.lookupEmployees({ limit: PAGE, offset: 0 })
  const employees = [...items]
  while (employees.length < total) {
    const page = await api.lookupEmployees({ limit: PAGE, offset: employees.length })
    if (page.items.length === 0) break
    employees.push(...page.items)
  }
  return employees
}

/** The duty roster, also the source of unit and post suggestions. */
export const dutyRosterQuery = queryOptions({
  queryKey: ['employees', 'lookup', 'duty-roster'],
  queryFn: loadDutyRoster,
})
