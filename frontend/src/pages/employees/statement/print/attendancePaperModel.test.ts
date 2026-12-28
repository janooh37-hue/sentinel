import { describe, expect, it } from 'vitest'

import type { EmployeeAttendanceDay } from '@/lib/api'

import { attendanceStats, exceptionCases, paperDays } from './attendancePaperModel'

const NOW = new Date('2026-11-18T12:00:00Z')

function day(overrides: Partial<EmployeeAttendanceDay> = {}): EmployeeAttendanceDay {
  return {
    corrected: false,
    absence_verifiable: false,
    operational_date: '2026-11-17',
    shift_code: 'morning',
    presence_state: 'excused_leave',
    leave_kind: 'national_service',
    punch_count: 0,
    punches: [],
    ...overrides,
  }
}

it('prints a public holiday without counting it as a duty, exception or leave', () => {
  const days = paperDays([
    day({ presence_state: 'off', reason_code: 'OFFICE_PUBLIC_HOLIDAY', leave_kind: null, shift_code: 'office_day' }),
  ], '2026-11-17', '2026-11-17', NOW, false)
  expect(days[0].state).toBe('holiday')
  expect(attendanceStats(days)).toMatchObject({ scheduled: 0, absent: 0, leaveDays: new Map() })
  expect(exceptionCases(days)).toEqual([])
})

describe('National Service on attendance paper', () => {
  it('keeps rostered shifts on leave distinct from absence and completed work', () => {
    const days = paperDays([
      day(),
      day({ operational_date: '2026-11-18', leave_kind: 'other', leave_label: 'Hajj Leave' }),
    ], '2026-11-16', '2026-11-18', NOW, true)
    expect(days.map((d) => d.state)).toEqual(['rest', 'national_service', 'leave'])
    expect(attendanceStats(days)).toMatchObject({
      scheduled: 2, completed: 0, absent: 0, leaveDays: new Map([['National Service', 1], ['Hajj Leave', 1]]),
    })
    expect(exceptionCases(days)).toEqual([])
  })

  it('does not credit a completed shift with no effective times', () => {
    const days = paperDays([
      day(),
      day({ shift_code: 'night', presence_state: 'completed', leave_kind: null, punch_count: 2 }),
    ], '2026-11-17', '2026-11-17', NOW, true)
    expect(days[0].state).toBe('verified')
    expect(attendanceStats(days)).toMatchObject({ scheduled: 2, completed: 0, absent: 0 })
  })

  it('counts work during National Service as present, with or without leave access', () => {
    for (const allowed of [true, false]) {
      const days = paperDays([day({
        presence_state: 'completed', leave_kind: null, leave_label: 'National Service',
        reason_code: 'PUNCH_ON_DAY_OFF', punch_count: 2,
        first_in_at: '2026-11-17T08:00:00+04:00', final_out_at: '2026-11-17T16:00:00+04:00',
      })], '2026-11-17', '2026-11-17', NOW, allowed)
      expect(days[0].cases[0].workedLeave).toBe(allowed ? 'National Service' : null)
      expect(attendanceStats(days)).toMatchObject({ completed: 1, scheduled: 1 })
      expect(attendanceStats(days).leaveDays.has('National Service')).toBe(allowed)
    }
  })

  it('lists confirmed early departures without counting them as late arrivals', () => {
    const days = paperDays([day({
      presence_state: 'completed', leave_kind: null, punch_count: 2,
      first_in_at: '2026-11-17T08:15:00+04:00', final_out_at: '2026-11-17T15:30:00+04:00',
      early_exit_minutes: 15, late_minutes: 15, grace_minutes: 15,
    })], '2026-11-17', '2026-11-17', NOW, true)
    expect(exceptionCases(days)).toMatchObject([{ state: 'verified', minutes: 435, earlyMinutes: 15 }])
    expect(attendanceStats(days)).toMatchObject({ completed: 1, late: 0 })
  })

  it('counts corrected overnight hours using effective bounds, never the raw scans', () => {
    const days = paperDays([day({
      presence_state: 'completed', leave_kind: null, corrected: true, punch_count: 2,
      first_in_at: '2026-11-17T21:15:00+04:00', final_out_at: '2026-11-18T05:00:00+04:00',
      punches: [{ occurred_at: '2026-11-17T21:12:00+04:00' }, { occurred_at: '2026-11-18T06:20:00+04:00' }],
    })], '2026-11-17', '2026-11-17', NOW, true)
    expect(days[0].cases[0]).toMatchObject({ minutes: 465, lastNextDay: true, live: false })
    expect(attendanceStats(days).completed).toBe(1)
  })

  it.each([
    ['a correction that clears the arrival', { presence_state: 'completed', corrected: true }],
    ['two exit scans', { presence_state: 'unknown', reason_code: 'PUNCH_SEQUENCE_INVALID' }],
  ] as const)('reports a missing arrival after %s', (_, verdict) => {
    const days = paperDays([day({
      ...verdict, leave_kind: null, punch_count: 2, first_in_at: null, final_out_at: '2026-11-17T16:02:00+04:00',
    })], '2026-11-17', '2026-11-17', NOW, true)
    expect(exceptionCases(days)).toMatchObject([{ missing: 'in' }])
    expect(attendanceStats(days).missing).toEqual({ in: 1, out: 0, unknown: 0 })
  })

  it('counts National Service without leave record access, and other leave without its type', () => {
    const service = paperDays([day()], '2026-11-17', '2026-11-17', NOW, false)
    expect(service[0].state).toBe('national_service')
    expect(attendanceStats(service)).toMatchObject({ completed: 0, absent: 0, leaveDays: new Map([['National Service', 1]]) })

    const sick = paperDays([day({ leave_kind: 'sick', leave_label: 'Sick Leave' })], '2026-11-17', '2026-11-17', NOW, false)
    expect(sick[0].state).toBe('leave')
    expect(attendanceStats(sick).leaveDays).toEqual(new Map([['', 1]]))
  })
})
