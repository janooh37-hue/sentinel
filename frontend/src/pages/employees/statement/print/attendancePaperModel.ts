/**
 * What the attendance statement prints, derived from the employee's judged
 * days. Every verdict comes from the shared ladder (`rowState`), so the paper
 * and the Attendance tab cannot disagree about one day. Only evaluated or corrected punches establish working hours.
 */

import type { EmployeeAttendanceDay, EmployeeAttendanceRange } from '@/lib/api'
import { classifyLeaveType } from '@/pages/leaves/report/kinds'
import {
  isExcused,
  isHolidayRest,
  isUnpaired,
  siteTime,
  workedTime,
  minutesPastGrace,
  parseInstant,
  rowState,
  type RowState,
} from '@/pages/employees/attendance/attendanceModel'

/**
 * A case's printed state. `rest` is a day with no roster case, or one ruled
 * off. `withheld` is a leave or absence verdict this reader may not see: it is
 * neither a rest day nor a worked one.
 */
export type PaperState = RowState | 'holiday' | 'rest' | 'withheld'

/** Worst first: one day can hold two shifts, and trouble wins the cell. */
const WORST_FIRST: readonly PaperState[] = [
  'withheld',
  'absent',
  'unpaired',
  'late',
  'verified',
  'pending',
  'leave',
  'national_service',
  'holiday',
  'rest',
]

export function isPaperException(c: PaperCase): boolean {
  return c.earlyMinutes > 0 || c.missing !== null || c.state === 'late' || c.state === 'absent'
}

export interface PaperCase {
  date: string
  shiftCode: string | null
  state: PaperState
  holidayName: EmployeeAttendanceDay['holiday_name']
  workedLeave: string | null
  excusedLeave: string | null
  /** Null when no lateness policy judged the day, as on a public holiday. */
  grace: number | null
  window: string | null
  missing: 'in' | 'out' | 'unknown' | null
  outDate: string | null
  sickNight: 'covered' | 'check' | null
  /** Effective bounds, not the raw scan list. */
  first_in_at: string | null
  final_out_at: string | null
  minutes: number | null
  live: boolean
  earlyMinutes: number
  /** The last punch fell after midnight of the operational date. */
  lastNextDay: boolean
  punchCount: number
  pastGrace: number
}

export interface PaperDay {
  date: string
  cases: PaperCase[]
  /** The worst state across the day's cases; `rest` when none. */
  state: PaperState
  /** Context only: never creates or reclassifies a duty. */
  leaves: string[]
  permits: (number | null)[]
  exits: PaperCase[]
}

const siteDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dubai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10)
}

function leaveName(label: string): string {
  const kind = classifyLeaveType(label)
  return kind === 'Others' ? label : kind
}

function excusedName(day: EmployeeAttendanceDay): string {
  switch (day.leave_kind) {
    case 'national_service': return 'National Service'
    case 'sick': return 'Sick Leave'
    case 'annual': return 'Annual Leave'
    case 'duty': return 'Duty Leave'
    default: return day.leave_label ? leaveName(day.leave_label) : ''
  }
}

function paperCase(day: EmployeeAttendanceDay, now: Date, canViewLeaveFacts: boolean): PaperCase | null {
  const off = day.presence_state === 'off'
  const holiday = isHolidayRest(day)
  if (off && !holiday && !day.holiday_name) return null
  const state = rowState(day, { now })
  // Same privacy rule as the tab: without leave access, leave and absence
  // verdicts are not this reader's to see. The day stays a day, marked withheld.
  const withheld = !canViewLeaveFacts && (isExcused(state) || state === 'absent')
  const hidden = off || withheld || isExcused(state) || state === 'absent'
  const first = hidden ? null : day.first_in_at ?? null
  const last = hidden ? null : day.final_out_at ?? null
  const end = parseInstant(last)
  const outDate = end === null ? null : siteDate.format(new Date(end))
  const unpaired = !hidden && isUnpaired(day, { now })
  const missingOut = !hidden && !last && day.missing_checkout
  // From the effective times: a correction or two exit scans leave no arrival at any punch count.
  const missingIn = !hidden && !!last && !first
  return {
    date: day.operational_date,
    shiftCode: day.shift_code ?? null,
    state: holiday ? 'holiday' : off ? 'rest' : withheld ? 'withheld' : state,
    holidayName: day.holiday_name,
    workedLeave: canViewLeaveFacts && !hidden && day.reason_code === 'PUNCH_ON_DAY_OFF' && day.leave_label
      ? leaveName(day.leave_label) : null,
    excusedLeave: canViewLeaveFacts && !off && isExcused(state) ? excusedName(day) : null,
    grace: day.grace_minutes ?? null,
    window: day.scheduled_start_at && day.scheduled_end_at
      ? `${siteTime(day.scheduled_start_at)} – ${siteTime(day.scheduled_end_at)}` : null,
    missing: missingOut ? 'out' : missingIn ? 'in' : !unpaired ? null : first ? 'out' : 'unknown',
    outDate,
    sickNight: canViewLeaveFacts && day.sick_night_covered != null
      ? day.sick_night_covered ? 'covered' : 'check' : null,
    first_in_at: first,
    final_out_at: last,
    ...workedTime({ first_in_at: first, final_out_at: last, scheduled_end_at: day.scheduled_end_at, judgment_due_at: day.judgment_due_at }, now),
    earlyMinutes: end === null ? 0 : day.early_exit_minutes ?? 0,
    lastNextDay: outDate !== null && outDate > day.operational_date,
    punchCount: day.punch_count,
    pastGrace: minutesPastGrace(day),
  }
}

/** One entry per calendar day in `[from, to]`, rest days included. */
export function paperDays(
  days: readonly EmployeeAttendanceDay[],
  from: string,
  to: string,
  now: Date,
  canViewLeaveFacts: boolean,
  ranges: readonly Pick<EmployeeAttendanceRange, 'calendar_leaves' | 'print_permits'>[] = [],
): PaperDay[] {
  const byDate = new Map<string, PaperDay>()
  for (let date = from; date <= to; date = addDays(date, 1)) {
    byDate.set(date, { date, cases: [], state: 'rest', leaves: [], permits: [], exits: [] })
  }
  if (canViewLeaveFacts) {
    for (const range of ranges) {
      for (const [date, names] of Object.entries(range.calendar_leaves ?? {})) {
        const day = byDate.get(date)
        if (day) day.leaves = [...new Set(names.map(leaveName))]
      }
      for (const [date, hours] of Object.entries(range.print_permits ?? {})) {
        const day = byDate.get(date)
        if (day) day.permits = hours
      }
    }
  }
  for (const raw of days) {
    const c = paperCase(raw, now, canViewLeaveFacts)
    if (!c) continue
    // Only an effective departure can cross the range boundary. The previous
    // day's duty, duration and leave never enter this month's totals.
    if (c.lastNextDay && c.outDate) byDate.get(c.outDate)?.exits.push(c)
    const day = byDate.get(c.date)
    if (!day) continue
    day.cases.push(c)
    if (WORST_FIRST.indexOf(c.state) < WORST_FIRST.indexOf(day.state)) day.state = c.state
  }
  return [...byDate.values()]
}

/** Count duties by operational date and registered leave by distinct calendar date. */
export function attendanceStats(days: readonly PaperDay[]) {
  let scheduled = 0, completed = 0, late = 0, absent = 0, pending = 0, review = 0
  const missing = { in: 0, out: 0, unknown: 0 }
  const leaveDays = new Map<string, number>()
  const permits: (number | null)[] = []
  const officeWindows = new Set<string>()
  for (const day of days) {
    const labels = new Set(day.leaves)
    permits.push(...day.permits)
    for (const c of day.cases) {
      if (c.shiftCode === 'office_day' && c.window) officeWindows.add(c.window)
      if (c.excusedLeave !== null && (c.excusedLeave || !day.leaves.length)) labels.add(c.excusedLeave)
      if (c.workedLeave) labels.add(c.workedLeave)
      if (c.state === 'holiday' || c.state === 'rest') continue
      scheduled++
      if (c.minutes !== null && !c.live) completed++
      if (c.state === 'late') late++
      if (c.state === 'absent') absent++
      if (c.state === 'pending') pending++
      if (c.missing) missing[c.missing]++
      if (c.sickNight === 'check') review++
    }
    for (const name of labels) leaveDays.set(name, (leaveDays.get(name) ?? 0) + 1)
  }
  return { scheduled, completed, late, absent, pending, review, missing, leaveDays, permits, officeWindows }
}

export function exceptionCases(days: readonly PaperDay[]): PaperCase[] {
  return days.flatMap((day) => day.cases.filter(isPaperException))
}

/**
 * One month's grid: Saturday first in Arabic, Sunday first in English. Leading
 * and trailing cells are null so every week row closes with seven cells.
 */
export function calendarCells(yearMonth: string, language: 'ar' | 'en'): (string | null)[] {
  const [year, month] = yearMonth.split('-').map(Number)
  const firstWeekday = language === 'ar' ? 6 : 0
  const lead = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() - firstWeekday + 7) % 7
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const cells: (string | null)[] = Array.from({ length: lead }, () => null)
  for (let d = 1; d <= daysInMonth; d += 1) cells.push(`${yearMonth}-${String(d).padStart(2, '0')}`)
  while (cells.length % 7 !== 0) cells.push(null)
  return cells
}

/** Weekday indexes (0 = Sunday) in the order the grid prints them. */
export function weekdayOrder(language: 'ar' | 'en'): number[] {
  const first = language === 'ar' ? 6 : 0
  return Array.from({ length: 7 }, (_, i) => (first + i) % 7)
}

/** The `YYYY-MM` months a range touches, oldest first. */
export function monthsIn(from: string, to: string): string[] {
  const months: string[] = []
  let [y, m] = from.split('-').map(Number)
  const end = to.slice(0, 7)
  for (;;) {
    const ym = `${y}-${String(m).padStart(2, '0')}`
    if (ym > end) break
    months.push(ym)
    m += 1
    if (m > 12) {
      m = 1
      y += 1
    }
  }
  return months
}
