import type { Department, Designation, OrgLevel } from './adminApi'
import type { LedgerDirectoryPerson } from './directory'

export const LEVELS: OrgLevel[] = ['employee', 'supervisor', 'head', 'project', 'director']

export function personName(person: LedgerDirectoryPerson, ar: boolean): string {
  return ar ? person.name_ar ?? person.name : person.name
}

export function personOption(person: LedgerDirectoryPerson, ar: boolean): string {
  const name = personName(person, ar)
  return person.employee_id ? `${name} · \u2066${person.employee_id}\u2069` : name
}

export function departmentName(department: Department, ar: boolean): string {
  return ar ? department.name_ar ?? department.name_en : department.name_en
}

export function designationName(designation: Designation, ar: boolean): string {
  return ar ? designation.name_ar ?? designation.name : designation.name
}
