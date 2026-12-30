/**
 * Pure helpers for grouping employees by duty-location (unit → post).
 *
 * The roster page loads the whole roster once (`lib/dutyRoster.ts`) and groups
 * client-side with these. No React, no I/O — unit-tested in
 * `lib/__tests__/dutyUnits.test.ts`.
 */

import type { EmployeeListItem } from './api'
import type { EmployeeSite } from './employeeSite'

/** Female staff. Their section is listed by position, and has an English name. */
export const FEMALE_STAFF_UNIT = 'العنصر النسائي'

/** Whether a unit, as typed, is the female staff. The server stores the English name as Arabic. */
export function isFemaleStaff(unit: string | null | undefined): boolean {
  const name = (unit ?? '').trim().replace(/\s+/g, ' ')
  return name === FEMALE_STAFF_UNIT || name.toLowerCase() === 'female staff'
}

export const OFFICE_UNIT = 'الدوام الرسمي'

/** The units with a schedule of their own, in operator-confirmed Arabic order. */
export const SCHEDULE_UNITS = [
  OFFICE_UNIT,
  'السرية الأولى',
  'السرية الثانية',
  'السرية الثالثة',
  'السرية الرابعة',
  'السرية الخامسة',
] as const
export type ScheduleUnit = (typeof SCHEDULE_UNITS)[number]

/** A unit as shown. Units are stored, and otherwise shown, by their Arabic name. */
export function unitLabel(unit: string | null | undefined, t: (key: string) => string): string {
  return unit?.trim() === FEMALE_STAFF_UNIT ? t('dutyLocations.femaleStaff') : (unit ?? '')
}

/** The seed units, in operator-confirmed Arabic order. Suggestions only —
 *  `duty_unit` is not a hard enum (new units may appear). */
export const SEED_UNITS: readonly string[] = [...SCHEDULE_UNITS, FEMALE_STAFF_UNIT]

/** The parts of the roster that are never listed together: each site, and female staff. */
export const ROSTER_SECTIONS = ['al_wathba_1', 'al_wathba_2', 'female_staff'] as const
export type RosterSection = (typeof ROSTER_SECTIONS)[number]

interface SectionEmployee {
  site: EmployeeSite
  duty_unit?: string | null
  works_with?: string | null
  unit_left?: string | null
}

/** Someone who left stays in the section they left. */
export function rosterSection(emp: SectionEmployee): RosterSection {
  return isFemaleStaff(emp.duty_unit || emp.unit_left) ? 'female_staff' : emp.site
}

/** The unit someone is listed under in their section: for female staff, whose schedule they follow. */
export function sectionUnit(emp: SectionEmployee): string | null | undefined {
  return isFemaleStaff(emp.duty_unit) ? emp.works_with ?? OFFICE_UNIT : emp.duty_unit
}

/** A section as shown. */
export function sectionLabel(section: RosterSection, t: (key: string) => string): string {
  return t(section === 'female_staff' ? 'dutyLocations.femaleStaff' : `employees.site.${section}`)
}

/** Sentinel key for the bucket of employees with no `duty_unit`. */
export const UNASSIGNED = '__unassigned__'

/** Rail key for Resigned and Terminated staff, who have left the unit structure. */
export const ENDED_SERVICE = '__ended_service__'
/** Rail key for Transferred staff, who serve elsewhere until they return. */
export const TRANSFERRED = '__transferred__'
export type DepartedGroup = typeof ENDED_SERVICE | typeof TRANSFERRED

/** Departed statuses, in the order the roster lists them inside their group. */
const DEPARTED_GROUP_OF: ReadonlyMap<string, DepartedGroup> = new Map([
  ['Resigned', ENDED_SERVICE],
  ['Terminated', ENDED_SERVICE],
  ['Transferred', TRANSFERRED],
])

/** The rail group of a departed employee; `null` for working (Active, Loaned) staff. */
export function departedGroup(status: string | null | undefined): DepartedGroup | null {
  return DEPARTED_GROUP_OF.get(status ?? '') ?? null
}

/** True for the Ended service and Transferred rail keys. Neither is a destination. */
export function isDepartedKey(key: string | null | undefined): key is DepartedGroup {
  return key === ENDED_SERVICE || key === TRANSFERRED
}

type DutyEmployee = Pick<EmployeeListItem, 'duty_unit' | 'duty_post'>

function unitKey(unit: string | null | undefined): string {
  return unit?.trim() || UNASSIGNED
}

function postKey(emp: DutyEmployee): string {
  return emp.duty_post?.trim() || ''
}

/**
 * Group employees into `unit → (post → employees[])`.
 *
 * - Units are ordered seed-first (in `SEED_UNITS` order), then any extra units
 *   in first-seen order, then the `UNASSIGNED` bucket last (only if non-empty).
 * - Within a unit, posts are in first-seen order; the empty post (`''`) holds
 *   employees assigned to a unit but no post.
 * - `unitOf` reads the unit to list someone under, their own by default.
 */
export function groupByUnit<T extends DutyEmployee>(
  emps: readonly T[],
  unitOf: (emp: T) => string | null | undefined = (emp) => emp.duty_unit,
): Map<string, Map<string, T[]>> {
  const byUnit = new Map<string, Map<string, T[]>>()

  for (const emp of emps) {
    const u = unitKey(unitOf(emp))
    let posts = byUnit.get(u)
    if (!posts) {
      posts = new Map<string, T[]>()
      byUnit.set(u, posts)
    }
    const p = postKey(emp)
    const list = posts.get(p)
    if (list) list.push(emp)
    else posts.set(p, [emp])
  }

  // Re-order the units: seed-first, then extras (first-seen), Unassigned last.
  const ordered = new Map<string, Map<string, T[]>>()
  for (const seed of SEED_UNITS) {
    const posts = byUnit.get(seed)
    if (posts) ordered.set(seed, posts)
  }
  for (const [u, posts] of byUnit) {
    if (u === UNASSIGNED || SEED_UNITS.includes(u)) continue
    ordered.set(u, posts)
  }
  const unassigned = byUnit.get(UNASSIGNED)
  if (unassigned) ordered.set(UNASSIGNED, unassigned)

  return ordered
}

/** The duty roster split into working staff (by unit) and departed staff. */
export interface RosterGroups<T> {
  /** Active and Loaned staff, `unit → post`, ordered as `groupByUnit` orders them. */
  units: Map<string, Map<string, T[]>>
  /**
   * Departed staff, `group → status`: Ended service before Transferred, and
   * inside a group Resigned before Terminated. A group appears only when it
   * has someone in it.
   */
  departed: Map<DepartedGroup, Map<string, T[]>>
}

/**
 * Group the duty roster. Working staff go into their units exactly as
 * `groupByUnit` puts them; Resigned, Terminated and Transferred staff are kept
 * out of every unit (and out of Unassigned), whatever duty location their
 * record still holds.
 */
export function groupRoster<T extends DutyEmployee & { status: string }>(
  emps: readonly T[],
  unitOf?: (emp: T) => string | null | undefined,
): RosterGroups<T> {
  const working: T[] = []
  const byStatus = new Map<string, T[]>()
  for (const emp of emps) {
    if (departedGroup(emp.status) === null) {
      working.push(emp)
      continue
    }
    const list = byStatus.get(emp.status)
    if (list) list.push(emp)
    else byStatus.set(emp.status, [emp])
  }

  const departed = new Map<DepartedGroup, Map<string, T[]>>()
  for (const [status, group] of DEPARTED_GROUP_OF) {
    const list = byStatus.get(status)
    if (!list) continue
    let statuses = departed.get(group)
    if (!statuses) {
      statuses = new Map<string, T[]>()
      departed.set(group, statuses)
    }
    statuses.set(status, list)
  }
  return { units: groupByUnit(working, unitOf), departed }
}

/** Distinct, first-seen posts already in use for `unit` (empty post excluded). */
export function postsForUnit(emps: readonly DutyEmployee[], unit: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const emp of emps) {
    if (unitKey(emp.duty_unit) !== unit) continue
    const p = postKey(emp)
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

/**
 * Unit suggestions for a combobox: the seed units (in order) followed by any
 * extra units actually present in the data (first-seen), de-duplicated. The
 * Unassigned bucket is never a destination.
 */
export function unitOptions(emps: readonly Pick<DutyEmployee, 'duty_unit'>[]): string[] {
  const out: string[] = [...SEED_UNITS]
  const seen = new Set<string>(SEED_UNITS)
  for (const emp of emps) {
    const u = emp.duty_unit?.trim()
    if (!u || seen.has(u)) continue
    seen.add(u)
    out.push(u)
  }
  return out
}

/** Post suggestions for a combobox, given the chosen destination unit. */
export function postOptions(emps: readonly DutyEmployee[], unit: string): string[] {
  return postsForUnit(emps, unit)
}

/** One unit button in the rail: its key, its display label and its headcount. */
export interface DutyUnitTally {
  key: string
  label: string
  count: number
}

/**
 * The unit rail, in the order every page shows it: all seed units ALWAYS
 * present (count 0 included — they convey the org structure and are valid
 * transfer destinations), then extra units found in the data, then the
 * Unassigned bucket last and only when non-empty.
 *
 * Shared because two pages render this same rail over the same roster (the
 * duty roster and the ORG-tree), and a rail that ordered or counted units
 * differently between them would read as two different organisations. `seeds`
 * are the units always present.
 */
export function unitTallies<T extends DutyEmployee>(
  grouped: Map<string, Map<string, T[]>>,
  unassignedLabel: string,
  seeds: readonly string[] = SEED_UNITS,
): DutyUnitTally[] {
  const countOf = (key: string): number => {
    const posts = grouped.get(key)
    return posts ? [...posts.values()].reduce((total, list) => total + list.length, 0) : 0
  }

  const items: DutyUnitTally[] = seeds.map((unit) => ({
    key: unit,
    label: unit,
    count: countOf(unit),
  }))
  for (const key of grouped.keys()) {
    if (key === UNASSIGNED || seeds.includes(key)) continue
    items.push({ key, label: key, count: countOf(key) })
  }
  const unassigned = countOf(UNASSIGNED)
  if (unassigned > 0) items.push({ key: UNASSIGNED, label: unassignedLabel, count: unassigned })
  return items
}

/**
 * Rail items for the departed groups, to follow `unitTallies` (so after
 * Unassigned). Only non-empty groups appear.
 */
export function departedTallies<T>(
  departed: Map<DepartedGroup, Map<string, T[]>>,
  labels: Readonly<Record<DepartedGroup, string>>,
): DutyUnitTally[] {
  return [...departed].map(([key, statuses]) => ({
    key,
    label: labels[key],
    count: [...statuses.values()].reduce((total, list) => total + list.length, 0),
  }))
}
