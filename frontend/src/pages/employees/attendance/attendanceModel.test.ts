/**
 * attendanceModel — the rules every Attendance view shares.
 *
 * Each test pins a rule that is wrong by default if nobody writes it down: an
 * arrival inside the grace is not late, a start with no punch is an absence only
 * at the end of the shift, a punch after the allowance is a late arrival
 * rather than an absence, one punch mid-duty is not a missing pair, approved
 * leave leaves the denominator, and the attention order is
 * absent → unpaired → late-descending.
 */
import { describe, expect, it } from 'vitest'

import type { AttendanceFilter, AttendanceRow } from './attendanceModel'
import {
  EMPTY_FILTER,
  ON_SITE_BUCKETS,
  STATE_CHIP_ORDER,
  applyAttendanceFilter,
  arrivalOffsetMinutes,
  daySummary,
  durationText,
  workedTime,
  workedTotal,
  groupByUnitAndPost,
  inAt,
  isFilterActive,
  isOnSiteNow,
  isWindowOpen,
  minutesPastGrace,
  needsDecision,
  onSiteSummary,
  orderByAttention,
  outAt,
  personBuckets,
  postSummary,
  rowState,
  shiftCounts,
  shiftIsoDate,
  siteTime,
  stateCounts,
  matchesCompany,
  parseAttendanceFilter,
  parseCompany,
  writeAttendanceFilter,
} from './attendanceModel'

// Shift ends at 09:00Z; pairing waits until 11:00Z.
const SETTLED = { now: new Date('2026-08-19T12:00:00Z') }
const RUNNING = { now: new Date('2026-08-19T06:00:00Z') }
const INSIDE_GRACE_WINDOW = { now: new Date('2026-08-19T01:20:00Z') }
const BEFORE_ABSENCE = { now: new Date('2026-08-19T01:45:00Z') }
const BEFORE_START = { now: new Date('2026-08-19T00:00:00Z') }

function row(overrides: Partial<AttendanceRow> = {}): AttendanceRow {
  return {
    employee_id: 'G-9001',
    name_en: 'Factory Person',
    name_ar: null,
    department: 'الأمن',
    duty_unit: 'السرية الثانية',
    duty_post: 'البوابة الرئيسية',
    crew_code: 'crew_2',
    shift_code: 'morning',
    presence_state: 'completed',
    reason_code: null,
    scheduled_start_at: '2026-08-19T01:00:00',
    scheduled_end_at: '2026-08-19T09:00:00',
    first_punch_at: '2026-08-19T00:52:00',
    last_punch_at: '2026-08-19T09:06:00',
    punch_count: 2,
    late_minutes: 0,
    grace_minutes: 30,
    absence_due_at: '2026-08-19T09:00:00',
    absence_verifiable: true,
    judgment_due_at: '2026-08-19T11:00:00',
    on_leave: false,
    ...overrides,
  } as AttendanceRow
}

describe('rowState', () => {
  it('reads a paired, on-time day as verified', () => {
    expect(rowState(row(), SETTLED)).toBe('verified')
  })

  it.each([15, 20, 30])('counts arrival %i minutes after start as Present through the allowance', (minutes) => {
    const inGrace = row({ late_minutes: minutes })
    expect(rowState(inGrace, SETTLED)).toBe('verified')
    expect(needsDecision(rowState(inGrace, SETTLED))).toBe(false)
    expect(minutesPastGrace(inGrace)).toBe(0)
  })

  it('reads late past the grace, and counts the minutes from the grace', () => {
    const late = row({ late_minutes: 44 })
    expect(rowState(late, SETTLED)).toBe('late')
    expect(minutesPastGrace(late)).toBe(14)
  })

  it('waits for shift end and a complete punch feed before calling absence', () => {
    const noPunch = row({ punch_count: 0, first_punch_at: null, last_punch_at: null, presence_state: 'scheduled' })
    expect(rowState(noPunch, BEFORE_START)).toBe('pending')
    expect(rowState(noPunch, INSIDE_GRACE_WINDOW)).toBe('pending')
    expect(rowState(noPunch, BEFORE_ABSENCE)).toBe('pending')
    expect(rowState(noPunch, RUNNING)).toBe('pending')
    expect(rowState(noPunch, { now: new Date('2026-08-19T08:59:59Z') })).toBe('pending')
    expect(rowState(noPunch, { now: new Date('2026-08-19T09:00:00Z') })).toBe('absent')
    expect(rowState({ ...noPunch, absence_verifiable: false }, SETTLED)).toBe('pending')
    expect(rowState(noPunch, SETTLED)).toBe('absent')
  })

  it('reads a punch after the allowance as late, never as absent', () => {
    // Absence is provisional: the person who walks in three hours into the duty
    // is a very late arrival, and calling that "unpaired" or "absent" would hide
    // the hours behind the wrong word.
    const veryLate = row({
      punch_count: 1,
      first_punch_at: '2026-08-19T04:00:00',
      last_punch_at: null,
      late_minutes: 180,
    })
    expect(rowState(veryLate, RUNNING)).toBe('late')
    expect(rowState(veryLate, SETTLED)).toBe('late')
    expect(minutesPastGrace(veryLate)).toBe(150)
  })

  it('holds pairing until the duty is over', () => {
    // One punch mid-duty is an arrival, not a missing checkout: on this site
    // that describes every person who is currently at their post.
    const arrivedOnly = row({ punch_count: 1, last_punch_at: null })
    expect(rowState(arrivedOnly, RUNNING)).toBe('verified')
    expect(needsDecision(rowState(arrivedOnly, RUNNING))).toBe(false)
    expect(rowState(arrivedOnly, SETTLED)).toBe('unpaired')
  })

  it('judges each row against its OWN duty on the double day', () => {
    // The rotation's double day: the same company works morning and night. At
    // 16:00 Dubai the morning start went unanswered but the night duty has not
    // even begun. A whole-day flag would call the night crew absent.
    const nowAt4pmDubai = { now: new Date('2026-08-19T12:00:00Z') }
    const morning = row({ punch_count: 0, first_punch_at: null, last_punch_at: null, presence_state: 'scheduled' })
    const night = row({
      shift_code: 'night',
      scheduled_start_at: '2026-08-19T17:00:00',
      scheduled_end_at: '2026-08-20T01:00:00',
      absence_due_at: '2026-08-19T18:00:00',
      judgment_due_at: '2026-08-20T03:00:00',
      punch_count: 0,
      first_punch_at: null,
      last_punch_at: null,
      presence_state: 'scheduled',
    })

    expect(rowState(morning, nowAt4pmDubai)).toBe('absent')
    expect(rowState(night, nowAt4pmDubai)).toBe('pending')
  })

  it('never judges a row with no policy behind it', () => {
    const noPolicy = row({
      grace_minutes: null,
      absence_due_at: null,
      judgment_due_at: null,
      punch_count: 0,
      first_punch_at: null,
      presence_state: 'scheduled',
    })
    expect(rowState(noPolicy, SETTLED)).toBe('pending')
  })

  it('reads approved leave as leave whichever way the flag arrives', () => {
    expect(rowState(row({ on_leave: true, punch_count: 0 }), SETTLED)).toBe('leave')
    expect(
      rowState(row({ presence_state: 'excused_leave', punch_count: 0 }), SETTLED),
    ).toBe('leave')
  })

  it('gives National Service its own verdict and keeps every other leave kind one blue leave', () => {
    expect(
      rowState(row({ on_leave: true, punch_count: 0, leave_kind: 'national_service' }), SETTLED),
    ).toBe('national_service')
    for (const kind of ['annual', 'sick', 'duty', 'other'] as const) {
      expect(rowState(row({ on_leave: true, punch_count: 0, leave_kind: kind }), SETTLED)).toBe('leave')
    }
    // A leave kind on a day that is not excused never colours it.
    expect(rowState(row({ leave_kind: 'national_service' }), SETTLED)).toBe('verified')
  })
  it('reads a corrected present day as verified even with no punch', () => {
    // The evaluator only rules `completed` from punches, so a completed row
    // with zero punches is a supervisor's correction: the register must show
    // the person present, not keep calling them absent.
    const corrected = row({
      punch_count: 0,
      first_punch_at: null,
      last_punch_at: null,
      presence_state: 'completed',
      late_minutes: 0,
    })
    expect(rowState(corrected, SETTLED)).toBe('verified')
    expect(needsDecision(rowState(corrected, SETTLED))).toBe(false)
    expect(postSummary([corrected], SETTLED).seen).toBe(1)
    expect(postSummary([corrected], SETTLED).exceptions).toBe(0)
    expect(shiftCounts([corrected], SETTLED)['morning']).toEqual({ seen: 1, due: 1 })
  })

  it('reads a corrected absence as absent even beside punches', () => {
    // The reverse correction: the supervisor rules the day absent although the
    // mirror recorded a punch. The correction outranks the hardware.
    const correctedAbsent = row({
      punch_count: 1,
      first_punch_at: '2026-08-19T00:52:00',
      last_punch_at: null,
      presence_state: 'absent',
      corrected: true,
      late_minutes: 0,
    })
    expect(rowState(correctedAbsent, SETTLED)).toBe('absent')
    expect(needsDecision(rowState(correctedAbsent, SETTLED))).toBe(true)
  })

  it('reads a corrected on-duty day as present mid-duty', () => {
    const correctedOnDuty = row({
      punch_count: 0,
      first_punch_at: null,
      last_punch_at: null,
      presence_state: 'on_duty',
    })
    expect(rowState(correctedOnDuty, RUNNING)).toBe('verified')
  })
})

describe('needsDecision', () => {
  it('flags only the states a human must resolve', () => {
    expect(['absent', 'unpaired', 'late'].map((s) => needsDecision(s as never))).toEqual([
      true,
      true,
      true,
    ])
    // Inside the grace is information, not work: it must never enter the queue.
    expect(['verified', 'national_service', 'leave', 'pending'].map((s) => needsDecision(s as never))).toEqual([
      false,
      false,
      false,
      false,
    ])
  })
})

describe('postSummary', () => {
  it('removes approved leave from the denominator', () => {
    const rows = [
      row({ employee_id: 'A' }),
      row({ employee_id: 'B' }),
      row({ employee_id: 'C' }),
      row({ employee_id: 'D', on_leave: true, punch_count: 0 }),
    ]

    expect(postSummary(rows, SETTLED)).toEqual({ due: 3, seen: 3, leave: 1, exceptions: 0 })
  })

  it('counts each exception once', () => {
    const rows = [
      row({ employee_id: 'A' }),
      row({ employee_id: 'B', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'C', punch_count: 1, last_punch_at: null }),
      row({ employee_id: 'D', late_minutes: 47 }),
    ]

    expect(postSummary(rows, SETTLED)).toMatchObject({ due: 4, exceptions: 3 })
  })

  it('takes National Service out of the denominator like any leave', () => {
    const rows = [
      row({ employee_id: 'A' }),
      row({ employee_id: 'B', on_leave: true, punch_count: 0, leave_kind: 'national_service' }),
    ]
    expect(postSummary(rows, SETTLED)).toEqual({ due: 1, seen: 1, leave: 1, exceptions: 0 })
  })
})

describe('worked hours', () => {
  const night = {
    first_in_at: '2026-08-19T21:15:00+04:00',
    scheduled_end_at: '2026-08-20T05:15:00+04:00',
    last_punch_at: '2026-08-19T22:00:00+04:00',
  }
  it('counts live time from In across midnight without treating a break as Out', () => {
    const now = new Date('2026-08-20T00:30:00+04:00')
    expect(workedTime(night, now)).toEqual({ minutes: 195, live: true })
    expect(workedTime(night, new Date(night.scheduled_end_at))).toEqual({ minutes: null, live: false })
    expect(workedTotal([night])).toBeNull()
    expect(workedTime({ ...night, final_out_at: '2026-08-20T00:15:00+04:00' }, now)).toEqual({ minutes: 180, live: false })
  })
  it('combines completed intervals once, excluding cleared, leave, and out-only punches', () => {
    const first = row({ final_out_at: '2026-08-19T05:00:00Z' })
    const second = row({ first_in_at: '2026-08-19T04:00:00Z', final_out_at: '2026-08-19T09:00:00Z' })
    expect(durationText(workedTotal([second, first, first]))).toBe('08:08')
    expect(workedTotal([{ ...first, corrected: true, first_in_at: null }, { ...second, on_leave: true },
      { ...first, reason_code: 'PUNCH_OUT_ONLY_INFERRED' }])).toBeNull()
    expect(durationText(7500)).toBe('125:00')
  })
})

describe('outAt', () => {
  it('shows only the evaluated departure, never a second raw punch or the scheduled end', () => {
    expect(outAt(row({ final_out_at: '2026-08-19T09:10:00' }))).toBe('2026-08-19T09:10:00')
    expect(outAt(row({ final_out_at: null }))).toBeNull()
    expect(outAt(row())).toBeNull()
    expect(outAt(row({ final_out_at: null, punch_count: 1, last_punch_at: '2026-08-19T00:52:00' }))).toBeNull()
  })

  it('never falls back to punches once a correction cleared the departure', () => {
    expect(outAt(row({ final_out_at: null, corrected: true }))).toBeNull()
  })
})

describe('inAt', () => {
  it('shows the effective first in, else the first punch', () => {
    expect(inAt(row({ first_in_at: '2026-08-19T00:50:00' }))).toBe('2026-08-19T00:50:00')
    expect(inAt(row({ first_in_at: null }))).toBe('2026-08-19T00:52:00')
  })

  it('takes a correction whole, including a cleared arrival', () => {
    expect(inAt(row({ corrected: true, first_in_at: '2026-08-19T00:45:00' }))).toBe('2026-08-19T00:45:00')
    expect(inAt(row({ corrected: true, first_in_at: null }))).toBeNull()
  })
})

describe('isOnSiteNow', () => {
  const arrived = { punch_count: 1, last_punch_at: '2026-08-19T00:52:00', final_out_at: null, presence_state: 'on_duty' as const }

  it('is true for an arrival with no Out while the duty runs', () => {
    expect(isOnSiteNow(row(arrived), RUNNING)).toBe(true)
    expect(isOnSiteNow(row({ ...arrived, late_minutes: 47 }), RUNNING)).toBe(true)
  })

  it('keeps two directionless punches on site until the evaluator publishes a departure', () => {
    const midDuty = row({
      presence_state: 'on_duty',
      last_punch_at: '2026-08-19T05:00:00',
      final_out_at: null,
    })
    expect(outAt(midDuty)).toBeNull()
    expect(isOnSiteNow(midDuty, RUNNING)).toBe(true)
    expect(onSiteSummary([midDuty], RUNNING)).toMatchObject({ onSite: 1, left: 0 })

    const evaluated = { ...midDuty, presence_state: 'completed' as const, final_out_at: '2026-08-19T05:00:00' }
    expect(outAt(evaluated)).toBe('2026-08-19T05:00:00')
    expect(isOnSiteNow(evaluated, RUNNING)).toBe(false)
    expect(onSiteSummary([evaluated], RUNNING)).toMatchObject({ onSite: 0, left: 1 })
  })

  it.each([
    ['2026-08-19T09:00:00Z', '2026-08-19T11:00:00'],
    ['2026-08-19T10:00:00Z', '2026-08-19T11:00:00'],
    ['2026-08-19T06:00:00Z', '2026-08-19T05:00:00'],
  ])('ends the on-site claim at the earlier duty or judgment boundary at %s', (now, judgment_due_at) => {
    expect(isOnSiteNow(row({ ...arrived, judgment_due_at }), { now: new Date(now) })).toBe(false)
  })

  it.each([false, true])('does not put a future effective arrival on site (corrected: %s)', (corrected) => {
    const futureArrival = row({
      ...arrived,
      corrected,
      first_in_at: '2026-08-19T07:00:00',
    })
    expect(isOnSiteNow(futureArrival, RUNNING)).toBe(false)
    expect(onSiteSummary([futureArrival], RUNNING).onSite).toBe(0)
  })

  it('is false once they left, for past days, and for leave or absence', () => {
    expect(isOnSiteNow(row({ final_out_at: '2026-08-19T05:00:00' }), RUNNING)).toBe(false)
    expect(isOnSiteNow(row(arrived), SETTLED)).toBe(false)
    expect(isOnSiteNow(row({ ...arrived, on_leave: true }), RUNNING)).toBe(false)
    expect(isOnSiteNow(row({ punch_count: 0, first_punch_at: null, last_punch_at: null }), RUNNING)).toBe(false)
  })
})

describe('onSiteSummary', () => {
  it('counts a corrected absence as not arrived despite two raw punches', () => {
    const correctedAbsent = row({
      corrected: true,
      presence_state: 'absent',
      first_in_at: null,
      final_out_at: null,
    })
    expect(onSiteSummary([correctedAbsent], RUNNING)).toEqual({
      onSite: 0, left: 0, notArrived: 1, leave: 0, nationalService: 0, people: 1,
    })
    expect(onSiteSummary([correctedAbsent], BEFORE_START)).toMatchObject({
      onSite: 0, left: 0, notArrived: 0,
    })
  })

  it('counts corrected arrivals and departures even without raw punches', () => {
    const correctedPresent = row({
      corrected: true,
      presence_state: 'on_duty',
      punch_count: 0,
      first_punch_at: null,
      last_punch_at: null,
      first_in_at: '2026-08-19T01:00:00',
      final_out_at: null,
    })
    expect(onSiteSummary([correctedPresent], RUNNING)).toMatchObject({
      onSite: 1, left: 0, notArrived: 0,
    })
    expect(onSiteSummary([
      { ...correctedPresent, final_out_at: '2026-08-19T05:00:00' },
    ], RUNNING)).toMatchObject({ onSite: 0, left: 1, notArrived: 0 })
  })

  it('counts people once, preferring the shift that puts them on site', () => {
    const arrived = { punch_count: 1, last_punch_at: '2026-08-19T00:52:00', final_out_at: null }
    const rows = [
      row({ employee_id: 'A', ...arrived }),
      row({ employee_id: 'A', shift_code: 'night', punch_count: 0, first_punch_at: null, last_punch_at: null }),
      row({ employee_id: 'B', final_out_at: '2026-08-19T05:00:00' }),
      row({ employee_id: 'C', punch_count: 0, first_punch_at: null, last_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'D', on_leave: true, punch_count: 0, leave_kind: 'annual' }),
      row({ employee_id: 'E', on_leave: true, punch_count: 0, leave_kind: 'national_service' }),
    ]
    expect(onSiteSummary(rows, RUNNING)).toEqual({
      onSite: 1,
      left: 1,
      notArrived: 1,
      leave: 1,
      nationalService: 1,
      people: 5,
    })
  })
})

describe('personBuckets', () => {
  it('keeps one best bucket per person regardless of double-shift row order', () => {
    const rows = [
      row({ employee_id: 'A', shift_code: 'night', scheduled_end_at: '2026-08-19T01:00:00Z', absence_due_at: '2026-08-19T01:00:00Z', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'A', final_out_at: null }),
      row({ employee_id: 'B', final_out_at: '2026-08-19T05:00:00Z' }),
      row({ employee_id: 'B', on_leave: true, leave_kind: 'national_service' }),
      row({ employee_id: 'C', scheduled_start_at: '2026-08-19T18:00:00Z', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
    ]

    expect([...personBuckets(rows, RUNNING)]).toEqual([
      ['A', 'onSite'], ['B', 'left'], ['C', null],
    ])
    expect(personBuckets([...rows].reverse(), RUNNING).get('A')).toBe('onSite')
    expect(onSiteSummary(rows, RUNNING)).toEqual({
      onSite: 1, left: 1, notArrived: 0, leave: 0, nationalService: 0, people: 3,
    })
  })
})

describe('daySummary', () => {
  it('splits not-arrived people into absent and awaited and preserves unplaced people', () => {
    const noPunch = { punch_count: 0, first_punch_at: null, last_punch_at: null, presence_state: 'scheduled' as const }
    const rows = [
      row({ employee_id: 'absent', ...noPunch, absence_due_at: '2026-08-19T01:30:00Z' }),
      row({ employee_id: 'absent', ...noPunch, shift_code: 'night' }),
      row({ employee_id: 'awaited', ...noPunch }),
      row({ employee_id: 'future', ...noPunch, scheduled_start_at: '2026-08-19T18:00:00Z' }),
      row({ employee_id: 'unpaired', punch_count: 1, judgment_due_at: '2026-08-19T01:30:00Z' }),
      row({ employee_id: 'left', final_out_at: '2026-08-19T01:40:00Z' }),
      row({ employee_id: 'left', ...noPunch, presence_state: 'absent' }),
      row({ employee_id: 'leave', on_leave: true, leave_kind: 'annual' }),
      row({ employee_id: 'service', on_leave: true, leave_kind: 'national_service' }),
    ]

    expect(daySummary(rows, BEFORE_ABSENCE)).toEqual({
      onSite: 0, left: 1, notArrived: 2, leave: 1, nationalService: 1, people: 7,
      absent: 1, awaited: 1, residual: 2,
    })
    expect(daySummary([], RUNNING)).toEqual({
      onSite: 0, left: 0, notArrived: 0, leave: 0, nationalService: 0, people: 0,
      absent: 0, awaited: 0, residual: 0,
    })
  })
})

describe('applyAttendanceFilter', () => {
  it('keeps every row of selected people, ORs row states, and ANDs corrected', () => {
    const rows = [
      row({ employee_id: 'A', first_in_at: '2026-08-19T01:40:00Z', final_out_at: null, late_minutes: 40, corrected: true }),
      row({ employee_id: 'A', shift_code: 'night', scheduled_end_at: '2026-08-19T01:00:00Z', absence_due_at: '2026-08-19T01:00:00Z', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'B', first_in_at: '2026-08-19T01:00:00Z', final_out_at: null, corrected: true }),
      row({ employee_id: 'C', first_in_at: '2026-08-19T01:40:00Z', final_out_at: '2026-08-19T05:00:00Z', late_minutes: 40, corrected: true }),
      row({ employee_id: 'D', final_out_at: null, late_minutes: 40, corrected: false }),
    ]
    const filter: AttendanceFilter = { who: 'onSite', states: [], corrected: false }
    const selected = applyAttendanceFilter(rows, filter, RUNNING)
    expect(selected.map((r) => [r.employee_id, r.shift_code])).toEqual([
      ['A', 'morning'], ['A', 'night'], ['B', 'morning'], ['D', 'morning'],
    ])
    expect(selected[0]).toBe(rows[0])
    expect(onSiteSummary(rows, RUNNING)).toEqual({
      onSite: 3, left: 1, notArrived: 0, leave: 0, nationalService: 0, people: 4,
    })
    expect(applyAttendanceFilter(rows, { ...filter, states: ['late', 'absent'] }, RUNNING)
      .map((r) => [r.employee_id, r.shift_code])).toEqual([
      ['A', 'morning'], ['A', 'night'], ['D', 'morning'],
    ])
    expect(applyAttendanceFilter(rows, { ...filter, states: ['late', 'absent'], corrected: true }, RUNNING)
      .map((r) => [r.employee_id, r.shift_code])).toEqual([['A', 'morning']])
    expect(applyAttendanceFilter(rows, { who: null, states: ['late'], corrected: true }, RUNNING)
      .map((r) => r.employee_id)).toEqual(['A', 'C'])
  })

  it('leaves every row visible by default and exposes the approved filter orders', () => {
    const rows = [
      row({ employee_id: 'A' }),
      row({ employee_id: 'B', on_leave: true }),
    ]
    expect(EMPTY_FILTER).toEqual({ who: null, states: [], corrected: false })
    expect(applyAttendanceFilter(rows, EMPTY_FILTER, RUNNING).map((r) => r.employee_id)).toEqual(['A', 'B'])
    expect(isFilterActive(EMPTY_FILTER)).toBe(false)
    expect(isFilterActive({ who: 'left', states: [], corrected: false })).toBe(true)
    expect(isFilterActive({ who: null, states: ['late'], corrected: false })).toBe(true)
    expect(isFilterActive({ who: null, states: [], corrected: true })).toBe(true)
    expect(ON_SITE_BUCKETS).toEqual(['onSite', 'left', 'notArrived', 'leave', 'nationalService'])
    expect(STATE_CHIP_ORDER).toEqual([
      'verified', 'late', 'unpaired', 'absent', 'pending', 'leave', 'national_service',
    ])
  })
})

describe('stateCounts', () => {
  it('counts rows in the people scope without narrowing chips by states or corrected', () => {
    const rows = [
      row({ employee_id: 'A', corrected: true, first_in_at: '2026-08-19T01:40:00Z', late_minutes: 40 }),
      row({ employee_id: 'A', shift_code: 'night', scheduled_end_at: '2026-08-19T01:00:00Z', absence_due_at: '2026-08-19T01:00:00Z', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'B', late_minutes: 10 }),
      row({ employee_id: 'C', corrected: true, first_in_at: '2026-08-19T01:40:00Z', final_out_at: '2026-08-19T05:00:00Z', late_minutes: 40 }),
      row({ employee_id: 'D', punch_count: 0, first_punch_at: null, presence_state: 'scheduled', scheduled_start_at: '2026-08-19T18:00:00Z', absence_due_at: '2026-08-19T19:00:00Z' }),
      row({ employee_id: 'E', corrected: true, first_in_at: '2026-08-19T01:00:00Z' }),
    ]
    expect(stateCounts(rows, EMPTY_FILTER, RUNNING)).toEqual({
      verified: 2, late: 2, unpaired: 0, absent: 1, pending: 1,
      leave: 0, national_service: 0, corrected: 3,
    })
    expect(stateCounts(rows, { who: 'onSite', states: [], corrected: false }, RUNNING)).toEqual({
      verified: 2, late: 1, unpaired: 0, absent: 1, pending: 0,
      leave: 0, national_service: 0, corrected: 2,
    })
    expect(stateCounts(rows, { who: 'onSite', states: ['late', 'absent'], corrected: true }, RUNNING)).toEqual({
      verified: 2, late: 1, unpaired: 0, absent: 1, pending: 0,
      leave: 0, national_service: 0, corrected: 1,
    })
    expect(stateCounts(rows, { who: 'onSite', states: ['absent'], corrected: false }, RUNNING).corrected).toBe(0)
    expect(stateCounts([], EMPTY_FILTER, RUNNING)).toEqual({
      verified: 0, late: 0, unpaired: 0, absent: 0, pending: 0,
      leave: 0, national_service: 0, corrected: 0,
    })
  })
})

describe('company scope', () => {
  it('recounts the day for company scope while attendance filters only change results and chip scope', () => {
    const rows = [
      row({ employee_id: 'A', duty_unit: 'First', final_out_at: null, late_minutes: 40 }),
      row({ employee_id: 'A', duty_unit: 'First', shift_code: 'night', scheduled_end_at: '2026-08-19T01:00:00Z', absence_due_at: '2026-08-19T01:00:00Z', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'B', duty_unit: 'First', final_out_at: '2026-08-19T05:00:00Z' }),
      row({ employee_id: 'C', duty_unit: 'Second', on_leave: true, leave_kind: 'annual' }),
      row({ employee_id: 'D', duty_unit: null, punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
    ]
    const scoped = rows.filter((r) => matchesCompany(r, 'First'))
    expect(scoped.map((r) => r.employee_id)).toEqual(['A', 'A', 'B'])
    expect(daySummary(rows, RUNNING)).toEqual({
      onSite: 1, left: 1, notArrived: 1, leave: 1, nationalService: 0, people: 4,
      absent: 0, awaited: 1, residual: 0,
    })
    for (const filter of [
      EMPTY_FILTER,
      { who: 'onSite', states: [], corrected: false },
      { who: 'onSite', states: ['late'], corrected: false },
      { who: 'left', states: ['absent'], corrected: true },
    ] satisfies AttendanceFilter[]) {
      applyAttendanceFilter(scoped, filter, RUNNING)
      expect(daySummary(scoped, RUNNING)).toEqual({
        onSite: 1, left: 1, notArrived: 0, leave: 0, nationalService: 0, people: 2,
        absent: 0, awaited: 0, residual: 0,
      })
    }
    expect(applyAttendanceFilter(scoped, { who: 'onSite', states: ['late'], corrected: false }, RUNNING)
      .map((r) => [r.employee_id, r.shift_code])).toEqual([['A', 'morning']])
    expect(stateCounts(scoped, EMPTY_FILTER, RUNNING)).toEqual({
      verified: 1, late: 1, unpaired: 0, absent: 1, pending: 0,
      leave: 0, national_service: 0, corrected: 0,
    })
    for (const states of [[], ['late'], ['absent']] satisfies AttendanceFilter['states'][]) {
      expect(stateCounts(scoped, { who: 'onSite', states, corrected: false }, RUNNING)).toEqual({
        verified: 0, late: 1, unpaired: 0, absent: 1, pending: 0,
        leave: 0, national_service: 0, corrected: 0,
      })
    }
    expect(rows.filter((r) => matchesCompany(r, null)).map((r) => r.employee_id)).toEqual(['A', 'A', 'B', 'C', 'D'])
    expect(parseCompany(new URLSearchParams('company=__unassigned__'))).toBeNull()
  })

  it('matches a company when the row has surrounding whitespace', () => {
    expect(matchesCompany(row({ duty_unit: ' Alpha ' }), 'Alpha')).toBe(true)
  })
})

describe('attendance filter URL', () => {
  it('drops invalid values, canonicalizes states, and rejects on-site scope on past days', () => {
    const params = new URLSearchParams('who=unknown&state=unpaired,unknown,late,late,verified,pending&corrected=yes&company=%20First%20')
    expect(parseAttendanceFilter(params, { isToday: true })).toEqual({
      who: null, states: ['verified', 'late', 'unpaired', 'pending'], corrected: false,
    })
    expect(parseCompany(params)).toBe('First')
    expect(parseAttendanceFilter(new URLSearchParams('who=onSite&corrected=1'), { isToday: false })).toEqual({
      who: null, states: [], corrected: true,
    })
    expect(parseAttendanceFilter(new URLSearchParams('who=onSite'), { isToday: true })).toEqual({
      who: 'onSite', states: [], corrected: false,
    })
    expect(parseAttendanceFilter(new URLSearchParams('state=unknown,,&corrected=true'), { isToday: false })).toEqual({
      who: null, states: [], corrected: false,
    })
    expect(parseAttendanceFilter(new URLSearchParams(), { isToday: true })).toEqual({
      who: null, states: [], corrected: false,
    })
    expect(parseCompany(new URLSearchParams('company=%20%20'))).toBeNull()
    expect(parseCompany(new URLSearchParams())).toBeNull()
  })

  it('round-trips filters without mutating URL scope and removes only default filter parameters', () => {
    const params = new URLSearchParams('date=2026-08-19&company=First&shift=night&q=Ali&view=register&tag=a&tag=b')
    const filter: AttendanceFilter = { who: 'left', states: ['late', 'unpaired'], corrected: true }
    const written = writeAttendanceFilter(params, filter)

    expect(written).not.toBe(params)
    expect(params.toString()).toBe('date=2026-08-19&company=First&shift=night&q=Ali&view=register&tag=a&tag=b')
    expect(written.get('who')).toBe('left')
    expect(written.get('state')).toBe('late,unpaired')
    expect(written.get('corrected')).toBe('1')
    expect(written.get('company')).toBe('First')
    expect(written.getAll('tag')).toEqual(['a', 'b'])
    expect(parseAttendanceFilter(written, { isToday: false })).toEqual({
      who: 'left', states: ['late', 'unpaired'], corrected: true,
    })
    expect(parseAttendanceFilter(written, { isToday: true })).toEqual(filter)
    expect(writeAttendanceFilter(written, EMPTY_FILTER).toString()).toBe(
      'date=2026-08-19&company=First&shift=night&q=Ali&view=register&tag=a&tag=b',
    )
    expect(writeAttendanceFilter(new URLSearchParams(), EMPTY_FILTER).toString()).toBe('')
    expect(written.get('who')).toBe('left')
  })
})

describe('orderByAttention', () => {
  it('sorts absent, then unpaired, then late by descending minutes', () => {
    const rows = [
      row({ employee_id: 'ok' }),
      row({ employee_id: 'late-small', late_minutes: 35 }),
      row({ employee_id: 'absent', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'late-big', late_minutes: 62 }),
      row({ employee_id: 'unpaired', punch_count: 1, last_punch_at: null }),
      row({ employee_id: 'leave', on_leave: true, punch_count: 0 }),
    ]

    expect(orderByAttention(rows, SETTLED).map((r) => r.employee_id)).toEqual([
      'absent',
      'unpaired',
      'late-big',
      'late-small',
      'ok',
      'leave',
    ])
  })
})

describe('groupByUnitAndPost', () => {
  it('nests posts inside their unit', () => {
    const grouped = groupByUnitAndPost([
      row({ employee_id: 'A', duty_post: 'البوابة الرئيسية' }),
      row({ employee_id: 'B', duty_post: 'التفتيش' }),
      row({ employee_id: 'C', duty_post: 'البوابة الرئيسية' }),
    ])

    const posts = grouped.get('السرية الثانية')
    expect([...(posts?.keys() ?? [])]).toEqual(['البوابة الرئيسية', 'التفتيش'])
    expect(posts?.get('البوابة الرئيسية')).toHaveLength(2)
  })
})

describe('arrivalOffsetMinutes', () => {
  it('is negative for an early arrival and null with no punch', () => {
    expect(arrivalOffsetMinutes(row())).toBe(-8)
    expect(arrivalOffsetMinutes(row({ first_punch_at: '2026-08-19T01:47:00' }))).toBe(47)
    expect(arrivalOffsetMinutes(row({ first_punch_at: null }))).toBeNull()
  })
})

describe('shiftCounts', () => {
  it('reports seen over due per shift, excluding leave', () => {
    const rows = [
      row({ employee_id: 'A', shift_code: 'morning' }),
      row({ employee_id: 'B', shift_code: 'morning', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'C', shift_code: 'night', scheduled_end_at: '2026-08-19T01:00:00Z', absence_due_at: '2026-08-19T01:00:00Z', punch_count: 0, first_punch_at: null, presence_state: 'scheduled' }),
      row({ employee_id: 'D', shift_code: 'night', on_leave: true, punch_count: 0 }),
    ]

    expect(shiftCounts(rows, SETTLED)).toEqual({
      morning: { seen: 1, due: 2 },
      night: { seen: 0, due: 1 },
    })
  })
})

describe('isWindowOpen', () => {
  it('is true once any scheduled start has passed', () => {
    const rows = [row({ scheduled_start_at: '2026-08-19T01:00:00' })]
    expect(isWindowOpen(rows, new Date('2026-08-19T02:00:00Z'))).toBe(true)
    expect(isWindowOpen(rows, new Date('2026-08-19T00:00:00Z'))).toBe(false)
  })

  it('reads naive API timestamps as UTC, not local time', () => {
    // Without the appended Z this is parsed as local time, which on a UTC+4
    // machine makes a not-yet-open window look four hours open.
    const rows = [row({ scheduled_start_at: '2026-08-19T01:00:00' })]
    expect(isWindowOpen(rows, new Date('2026-08-19T00:30:00Z'))).toBe(false)
  })
})

describe('date and time helpers', () => {
  it('steps ISO dates across month boundaries', () => {
    expect(shiftIsoDate('2026-08-19', -1)).toBe('2026-08-18')
    expect(shiftIsoDate('2026-08-31', 1)).toBe('2026-09-01')
    expect(shiftIsoDate('2026-09-01', -1)).toBe('2026-08-31')
  })

  it('renders punch instants in the site timezone', () => {
    // 00:52Z is 04:52 in Asia/Dubai — the register must print site wall time.
    expect(siteTime('2026-08-19T00:52:00')).toBe('04:52')
    expect(siteTime(null)).toBe('—')
  })
})
