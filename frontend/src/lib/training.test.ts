import i18n from 'i18next'
import { describe, expect, it } from 'vitest'

import { attendanceStatusLabel, leaveSubtypeLabel } from '@/pages/employees/attendance/attendanceStatusLabel'

describe('course labels in attendance', () => {
  it('names the course beside its own type', () => {
    expect(attendanceStatusLabel(i18n.t, 'leave', { leaveLabel: 'Training Course: الإسعافات الأولية' }))
      .toBe('Training course · \u2068الإسعافات الأولية\u2069')
    expect(leaveSubtypeLabel(i18n.t, 'Weapons Course: Range day: part 2')).toBe('Weapons course · \u2068Range day: part 2\u2069')
  })

  it('does not repeat a name that only restates the type, in either language', () => {
    expect(leaveSubtypeLabel(i18n.t, 'Weapons Course: دورة أسلحة')).toBe('Weapons course')
    expect(leaveSubtypeLabel(i18n.t, 'New Guard Course: New guard course')).toBe('New guard course')
  })

  it('leaves other kinds alone', () => {
    expect(attendanceStatusLabel(i18n.t, 'leave', { leaveLabel: 'Sick Leave' })).toBe('On leave · Sick Leave')
  })
})
