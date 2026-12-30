import type { components } from './api.types'

/** Where someone is based. Both sites hold the same departments, so it is stored on its own. */
export type EmployeeSite = components['schemas']['EmployeeRead']['site']

/** Al Wathba 2 first: everyone is there until assigned to Al Wathba 1. */
export const EMPLOYEE_SITES = ['al_wathba_2', 'al_wathba_1'] as const satisfies readonly EmployeeSite[]

/** Female staff are one section for both sites; what is saved for the section is kept here. */
export const DEFAULT_SITE: EmployeeSite = 'al_wathba_2'

/** What a new list can choose. Loaned people work outside both sites; it is saved as their status. */
export const LIST_SITES = [...EMPLOYEE_SITES, 'loaned'] as const
