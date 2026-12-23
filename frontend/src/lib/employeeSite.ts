import type { components } from './api.types'

/** Where someone is based. Both sites hold the same departments, so it is stored on its own. */
export type EmployeeSite = components['schemas']['EmployeeRead']['site']

/** Al Wathba 2 first: everyone is there until assigned to Al Wathba 1. */
export const EMPLOYEE_SITES = ['al_wathba_2', 'al_wathba_1'] as const satisfies readonly EmployeeSite[]
