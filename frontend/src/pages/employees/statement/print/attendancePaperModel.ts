/**
 * What the attendance statement prints, derived from the employee's judged
 * days. Every verdict comes from the shared ladder (`rowState`), so the paper
 * and the Attendance tab cannot disagree about one day. Only evaluated or corrected punches establish working hours.
 */

import type { EmployeeAttendanceDay } from '@/lib/api'
import {
  isExcused,
  isHolidayRest,
  workedTime,
  workedTotal,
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
  return c.earlyMinutes > 0 || c.state === 'late' || c.state === 'absent' || c.state === 'unpaired'
}

/** Every glyph the paper can print, in legend order (`withheld` only for readers without leave access). */
export const LEGEND_STATES: readonly PaperState[] = ['verified', 'late', 'absent', 'unpaired', 'leave', 'national_service', 'pending', 'rest']

export interface PaperCase {
  date: string
  shiftCode: string | null
  state: PaperState
  holidayName: EmployeeAttendanceDay['holiday_name']
  workedLeave: string | null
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
}

export interface AttendanceStats {
  scheduled: number
  onTime: number
  workedMinutes: number | null
  late: number
  lateMinutes: number
  absent: number
  single: number
  pending: number
  /** Cases whose leave/absence verdict this reader may not see. */
  withheld: number
  restDays: number
  leaveDays: number
  /** Share of judged shifts on time or inside grace; null with none judged. */
  punctuality: number | null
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
  return {
    date: day.operational_date,
    shiftCode: day.shift_code ?? null,
    state: holiday ? 'holiday' : off ? 'rest' : withheld ? 'withheld' : state,
    holidayName: day.holiday_name,
    workedLeave: canViewLeaveFacts && !hidden && day.reason_code === 'PUNCH_ON_DAY_OFF'
      ? day.leave_label ?? null : null,
    first_in_at: first,
    final_out_at: last,
    ...workedTime({ first_in_at: first, final_out_at: last, scheduled_end_at: day.scheduled_end_at }, now),
    earlyMinutes: end === null ? 0 : day.early_exit_minutes ?? 0,
    lastNextDay: end !== null && siteDate.format(new Date(end)) > day.operational_date,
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
): PaperDay[] {
  const byDate = new Map<string, PaperCase[]>()
  for (const day of days) {
    if (day.operational_date < from || day.operational_date > to) continue
    const one = paperCase(day, now, canViewLeaveFacts)
    if (one) byDate.set(one.date, [...(byDate.get(one.date) ?? []), one])
  }
  const out: PaperDay[] = []
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const cases = byDate.get(date) ?? []
    const state = cases.reduce<PaperState>(
      (worst, c) => (WORST_FIRST.indexOf(c.state) < WORST_FIRST.indexOf(worst) ? c.state : worst),
      'rest',
    )
    out.push({ date, cases, state })
  }
  return out
}

export function attendanceStats(days: readonly PaperDay[]): AttendanceStats {
  const stats: AttendanceStats = {
    scheduled: 0,
    onTime: 0,
    workedMinutes: workedTotal(days.flatMap((day) => day.cases)),
    late: 0,
    lateMinutes: 0,
    absent: 0,
    single: 0,
    pending: 0,
    withheld: 0,
    restDays: 0,
    leaveDays: 0,
    punctuality: null,
  }
  for (const day of days) {
    if (day.state === 'rest' || day.state === 'holiday') stats.restDays += 1
    if (day.state === 'leave' || day.state === 'national_service') stats.leaveDays += 1
    for (const c of day.cases) {
      if (c.state === 'rest' || c.state === 'holiday' || c.state === 'leave' || c.state === 'national_service') continue
      if (c.state === 'withheld') {
        stats.withheld += 1
        continue
      }
      stats.scheduled += 1
      if (c.state === 'verified') stats.onTime += 1
      else if (c.state === 'late') {
        stats.late += 1
        stats.lateMinutes += c.pastGrace
      } else if (c.state === 'absent') stats.absent += 1
      else if (c.state === 'unpaired') stats.single += 1
      else if (c.state === 'pending') stats.pending += 1
    }
  }
  const judged = stats.scheduled - stats.pending
  stats.punctuality = judged === 0 ? null : Math.round((stats.onTime / judged) * 100)
  return stats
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
