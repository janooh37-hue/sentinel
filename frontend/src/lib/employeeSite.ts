import type { components } from './api.types'

/** Al Wathba 1 or 2, decided by the server from the department (`core/employee_site.py`). */
export type EmployeeSite = components['schemas']['DashboardSiteTotals']['site']

export const EMPLOYEE_SITES: readonly EmployeeSite[] = ['al_wathba_2', 'al_wathba_1']
