import { describe, expect, it } from 'vitest'

import type { EmployeePlace, PlaceOfWork } from '../api'
import { chosenEmployees, placeTree, togglePlace } from '../employeePlaces'

const at = (site: EmployeePlace['site'], duty_unit: string | null = null, duty_post: string | null = null): EmployeePlace =>
  ({ site, duty_unit, duty_post })
const OFFICE = 'الدوام الرسمي'
const COMPANY = 'السرية الأولى'
const offered: PlaceOfWork[] = [
  { ...at('al_wathba_1', COMPANY, 'gate'), employee_ids: ['G1'] },
  { ...at('al_wathba_2', COMPANY, 'gate'), employee_ids: ['G2', 'G3'] },
  { ...at('al_wathba_2', COMPANY), employee_ids: ['G4'] },
  { ...at('al_wathba_2', OFFICE, 'messengers'), employee_ids: ['G5'] },
  { ...at('al_wathba_2'), employee_ids: ['G6'] },
]

describe('places of work', () => {
  it('keeps the same unit at two sites apart and counts everyone once', () => {
    const tree = placeTree(offered)
    expect(tree.map((site) => [site.place.site, site.count])).toEqual([['al_wathba_2', 5], ['al_wathba_1', 1]])
    expect(tree[0]!.children.map((unit) => [unit.place.duty_unit, unit.count])).toEqual([[OFFICE, 1], [COMPANY, 3]])
    expect([...chosenEmployees(offered, [at('al_wathba_1', COMPANY)], null)]).toEqual(['G1'])
    expect([...chosenEmployees(offered, [at('al_wathba_2', COMPANY), at('al_wathba_2', COMPANY, 'gate')], 'G2')].sort()).toEqual(['G2', 'G3', 'G4'])
  })

  it('replaces the smaller places a larger one includes', () => {
    const gate = at('al_wathba_2', COMPANY, 'gate')
    const elsewhere = at('al_wathba_1', COMPANY, 'gate')
    const unit = togglePlace([gate, elsewhere], at('al_wathba_2', COMPANY))
    expect(unit).toEqual([elsewhere, at('al_wathba_2', COMPANY)])
    expect(togglePlace(unit, at('al_wathba_2', COMPANY))).toEqual([elsewhere])
  })
})
