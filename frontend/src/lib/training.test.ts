import i18n from 'i18next'
import { describe, expect, it } from 'vitest'

import { ApiError } from '@/lib/api'
import { certificateItem, trainingErrorMessage } from '@/lib/training'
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

describe('training messages and files', () => {
  it.each(['TRAINING_OVERLAP', 'LEAVE_DUPLICATE'])('names who blocks the save for %s', (code) => {
    expect(trainingErrorMessage(new ApiError(409, code, 'raw', { employees: 'G100, G200' }))).toContain('G100, G200')
  })

  it('changes the address of a replaced certificate', () => {
    const at = (version: string) => certificateItem({ id: 1, certificate_name: 'c.png', certificate_version: version }).imageUrl
    expect(at('a')).not.toBe(at('b'))
  })
})
