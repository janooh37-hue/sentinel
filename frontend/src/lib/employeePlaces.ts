import type { EmployeePlace, PlaceOfWork } from './api'
import { SEED_UNITS } from './dutyUnits'

/** One line of the place list: a site, a unit there, or a duty location in that unit. */
export interface PlaceNode {
  place: EmployeePlace
  count: number
  children: PlaceNode[]
}

export function placeKey(place: EmployeePlace): string {
  return JSON.stringify([place.site, place.duty_unit, place.duty_post])
}

/** Whether two limits are the same, in any order; null is everyone. */
export function samePlaces(a: readonly EmployeePlace[] | null, b: readonly EmployeePlace[] | null): boolean {
  if (a === null || b === null) return a === b
  const keys = (places: readonly EmployeePlace[]): string => places.map(placeKey).sort().join()
  return keys(a) === keys(b)
}

/** Whether choosing `outer` already includes everyone at `inner`. */
export function covers(outer: EmployeePlace, inner: EmployeePlace): boolean {
  return outer.site === inner.site
    && (outer.duty_unit === null
      || (outer.duty_unit === inner.duty_unit && (outer.duty_post === null || outer.duty_post === inner.duty_post)))
}

/** Take a chosen place off, or add it in place of the smaller places it includes. */
export function togglePlace(places: readonly EmployeePlace[], place: EmployeePlace): EmployeePlace[] {
  const key = placeKey(place)
  return places.some((item) => placeKey(item) === key)
    ? places.filter((item) => placeKey(item) !== key)
    : [...places.filter((item) => !covers(place, item)), place]
}

/** Everyone the places include, with the person's own number, which is always included. */
export function chosenEmployees(
  offered: readonly PlaceOfWork[],
  places: readonly EmployeePlace[],
  ownId: string | null,
): Set<string> {
  const ids = new Set(offered.filter((row) => places.some((place) => covers(place, row))).flatMap((row) => row.employee_ids))
  if (ownId !== null) ids.add(ownId)
  return ids
}

/** The duty location (or unit, or site) an employee works at now. */
export function placeOf(offered: readonly PlaceOfWork[], employeeId: string | null): EmployeePlace | null {
  const row = employeeId === null ? undefined : offered.find((item) => item.employee_ids.includes(employeeId))
  return row ? { site: row.site, duty_unit: row.duty_unit, duty_post: row.duty_post } : null
}

function unitRank(unit: string | null): number {
  const index = SEED_UNITS.indexOf(unit ?? '')
  return index === -1 ? SEED_UNITS.length : index
}

/** Site → unit → duty location; the busiest site and locations first, units in the app's order. */
export function placeTree(offered: readonly PlaceOfWork[]): PlaceNode[] {
  const sites = new Map<string, PlaceNode>()
  const units = new Map<string, PlaceNode>()
  for (const { site, duty_unit, duty_post, employee_ids } of offered) {
    const count = employee_ids.length
    const add = (index: Map<string, PlaceNode>, place: EmployeePlace, parent?: PlaceNode): PlaceNode => {
      const key = placeKey(place)
      let node = index.get(key)
      if (!node) {
        node = { place, count: 0, children: [] }
        index.set(key, node)
        parent?.children.push(node)
      }
      node.count += count
      return node
    }
    const siteNode = add(sites, { site, duty_unit: null, duty_post: null })
    if (duty_unit === null) continue
    const unitNode = add(units, { site, duty_unit, duty_post: null }, siteNode)
    if (duty_post !== null) unitNode.children.push({ place: { site, duty_unit, duty_post }, count, children: [] })
  }
  const busiest = (a: PlaceNode, b: PlaceNode): number => b.count - a.count
  const tree = [...sites.values()].sort(busiest)
  for (const node of units.values()) node.children.sort(busiest)
  for (const node of tree) {
    node.children.sort((a, b) => unitRank(a.place.duty_unit) - unitRank(b.place.duty_unit) || busiest(a, b))
  }
  return tree
}
