/**
 * Pure helpers behind every Attendance view.
 *
 * The Register, the Board, the Timeline and one employee's month are
 * projections of the same judged day, so every rule that decides what a row
 * *means* lives here once, with no React and no i18n.
 *
 * Three rules are load-bearing and easy to get wrong:
 *   • arrival through the allowance is present. A no-show requires evidence
 *     through that duty's end, not the end of the arrival allowance;
 *   • pairing a lone punch waits for `judgment_due_at`, so the guard who has
 *     arrived and not yet left is never an exception mid-duty;
 *   • approved leave leaves the denominator, so a post of 4 with one person on
 *     leave is at full strength on 3 (`3/3 +1 leave`), never short-handed on 4.
 */

import type { AttendanceDayRow } from '@/lib/api'
import { ENDED_SERVICE, UNASSIGNED } from '@/lib/dutyUnits'

export type AttendanceRow = AttendanceDayRow

/** Only the automatic day off skips judgment. A holiday name alone is not a verdict. */
export function isHolidayRest(day: Pick<AttendanceRow, 'presence_state' | 'reason_code' | 'corrected'>): boolean {
  return !day.corrected && day.presence_state === 'off' && day.reason_code === 'OFFICE_PUBLIC_HOLIDAY'
}

/** A missing punch is a gap in the record, not an arrival verdict. */
export type RowState =
  | 'verified'
  | 'late'
  | 'unpaired'
  | 'absent'
  | 'leave'
  | 'national_service'
  | 'pending'

export const ROW_STATE_ORDER: readonly RowState[] = [
  'absent',
  'unpaired',
  'late',
  'verified',
  'leave',
  'national_service',
  'pending',
]

/** Leave kinds the API publishes for an excused day. */
export type LeaveKind = NonNullable<AttendanceDayRow['leave_kind']>

/**
 * Grace for a row that carries no policy of its own.
 *
 * Every judged row publishes `grace_minutes`, so this only covers a row whose
 * policy is missing. It matches the seeded default deliberately: a fallback that
 * differed from the installed policy would be a second, invisible rule.
 */
export const DEFAULT_GRACE_MINUTES = 30

/**
 * The judged day the ladder needs.
 *
 * Satisfied by both payloads that carry a verdict — a register row from
 * `GET /workforce/attendance/day` and a day from one employee's month — so the
 * whole product classifies attendance with one function instead of two that
 * drift.
 */
export interface JudgedDay {
  presence_state?: string | null
  punch_count: number
  late_minutes?: number | null
  grace_minutes?: number | null
  absence_due_at?: string | null
  absence_verifiable?: boolean
  corrected?: boolean
  judgment_due_at?: string | null
  on_leave?: boolean
  /** Which excusing record covers the day; only National Service changes the state. */
  leave_kind?: LeaveKind | null
}

export interface StateInput {
  /**
   * The instant to judge against — normally `new Date()`.
   *
   * Judgment is decided PER ROW, never per day: on the rotation's double day a
   * company works the morning and the night window, so a whole-day flag would
   * declare the not-yet-started night shift absent. That is the most damaging
   * mistake this module can make, because it manufactures absences for people
   * whose duty has not begun.
   */
  now: Date
  /** Fallback grace, used only for a row the server sent none for. */
  graceMinutes?: number
}

/** The grace this row was actually judged against. */
export function graceFor(row: JudgedDay, fallback?: number): number {
  return row.grace_minutes ?? fallback ?? DEFAULT_GRACE_MINUTES
}

/**
 * Minutes past the grace, from the raw arrival offset the API publishes.
 *
 * `late_minutes` counts from the scheduled start, so the grace comes off before
 * a number is shown: arriving 08:44 against an 08:00 start with thirty minutes
 * of grace is fourteen minutes late, not forty-four.
 */
export function minutesPastGrace(row: JudgedDay, input?: { graceMinutes?: number }): number {
  return Math.max(0, (row.late_minutes ?? 0) - graceFor(row, input?.graceMinutes))
}

/** One punch and a duty that is over: the pair never arrived. */
export function isUnpaired(row: JudgedDay, { now }: StateInput): boolean {
  const due = parseInstant(row.judgment_due_at)
  return !row.corrected && row.punch_count === 1 && due !== null && due <= now.getTime()
}

export function rowState(row: JudgedDay, input: StateInput): RowState {
  if (row.on_leave || row.presence_state === 'excused_leave') {
    // National Service is its own verdict (purple), every other excusing leave
    // is one blue `leave` whose subtype travels as text, never as a colour.
    return row.leave_kind === 'national_service' ? 'national_service' : 'leave'
  }
  if (row.corrected && row.presence_state === 'absent') return 'absent'
  const correctedPresent = row.corrected && (row.presence_state === 'completed' || row.presence_state === 'on_duty')
  if (row.punch_count === 0 && !correctedPresent) {
    if (row.presence_state === 'completed' || row.presence_state === 'on_duty') {
      return 'verified'
    }
    // A clock alone cannot prove absence if the device feed is behind.
    if (row.corrected || !row.absence_verifiable) return 'pending'
    const absenceDue = parseInstant(row.absence_due_at)
    const reached = absenceDue !== null && absenceDue <= input.now.getTime()
    return reached ? 'absent' : 'pending'
  }
  // Lateness outranks pairing on purpose: a lone punch hours past the absence
  // boundary is a very late arrival, and labelling it "unpaired" would hide the
  // hours behind a missing-punch note.
  if (minutesPastGrace(row, input) > 0) return 'late'
  if (isUnpaired(row, input)) return 'unpaired'
  return 'verified'
}

/** True when a row needs a human decision. Arriving inside the grace is not one. */
export function needsDecision(state: RowState): boolean {
  return state === 'absent' || state === 'unpaired' || state === 'late'
}

/** Approved excusing leave of any kind, National Service included: out of the denominator. */
export function isExcused(state: RowState): boolean {
  return state === 'leave' || state === 'national_service'
}

/** The day's punch bounds and departure, as far as a row publishes them. */
export interface PunchedDay {
  punch_count?: number
  presence_state?: string | null
  reason_code?: string | null
  on_leave?: boolean
  first_punch_at?: string | null
  last_punch_at?: string | null
  /** Effective arrival: the evaluated first in, or an active correction's. */
  first_in_at?: string | null
  final_out_at?: string | null
  /** An active human correction overlays the day (BioTime punches untouched). */
  corrected?: boolean
  judgment_due_at?: string | null
  scheduled_end_at?: string | null
}

/**
 * The arrival to show as "In".
 *
 * A correction is a full overlay: its first in wins, and a correction that
 * cleared it reads "—" rather than resurrecting the raw punch it overruled.
 * Without one, the evaluated first in, else the first punch.
 */
export function inAt(row: PunchedDay): string | null {
  // A punch on a day off may be an exit only. Its raw timestamp is not an In.
  if (row.corrected || row.reason_code === 'PUNCH_ON_DAY_OFF' || row.reason_code === 'PUNCH_OUT_ONLY_INFERRED' || row.reason_code === 'PUNCH_SEQUENCE_INVALID') {
    return row.first_in_at ?? null
  }
  return row.first_in_at ?? row.first_punch_at ?? null
}

/**
 * The departure to show as "Out".
 *
 * Only the evaluated (or corrected) `final_out_at` establishes a departure.
 * Raw punches usually have no direction and must not be paired into a span.
 * A missing Out stays null and renders "—", never the scheduled end.
 */
export function outAt(row: PunchedDay): string | null {
  return row.final_out_at ?? null
}

function startOfWork(row: PunchedDay): number | null {
  if (row.on_leave || row.presence_state === 'excused_leave' || row.presence_state === 'absent' || row.presence_state === 'off') return null
  return parseInstant(inAt(row))
}

function stillWorking(row: PunchedDay, started: number, now: number): boolean {
  const until = Math.min(
    parseInstant(row.scheduled_end_at) ?? Infinity,
    parseInstant(row.judgment_due_at) ?? Infinity,
  )
  return started <= now && Number.isFinite(until) && now < until
}

/** Do not infer an exit from an intermediate scan, or let an old open shift accrue hours. */
export function workedTime(row: PunchedDay, now: Date): { minutes: number | null; live: boolean } {
  const start = startOfWork(row)
  const end = parseInstant(outAt(row))
  if (start !== null) {
    if (end !== null && end > start) {
      return { minutes: Math.round((end - start) / 60_000), live: false }
    }
    if (outAt(row) === null && stillWorking(row, start, now.getTime())) {
      return { minutes: Math.floor((now.getTime() - start) / 60_000), live: true }
    }
  }
  return { minutes: null, live: false }
}

/** Completed time for one employee. Overlapping assignments share the same minutes. */
export function workedTotal(rows: readonly PunchedDay[]): number | null {
  const intervals: [number, number][] = []
  for (const row of rows) {
    const start = startOfWork(row)
    const end = parseInstant(outAt(row))
    if (start !== null && end !== null && end > start) intervals.push([start, end])
  }
  if (!intervals.length) return null
  intervals.sort(([a], [b]) => a - b)
  let [start, end] = intervals[0]
  let minutes = 0
  for (let i = 1; i < intervals.length; i++) {
    const [nextStart, nextEnd] = intervals[i]
    if (nextStart > end) {
      minutes += Math.round((end - start) / 60_000)
      start = nextStart
    }
    end = Math.max(end, nextEnd)
  }
  return minutes + Math.round((end - start) / 60_000)
}

export function durationText(minutes: number | null): string {
  if (minutes === null) return '—'
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/**
 * On site right now: the effective arrival has occurred, no Out is known, and
 * neither the scheduled end nor judgment boundary has passed. Past dates never
 * qualify. Drives the halo and the "On site now" count.
 */
export function isOnSiteNow(row: JudgedDay & PunchedDay, input: StateInput): boolean {
  const state = rowState(row, input)
  if (state !== 'verified' && state !== 'late') return false
  const arrivedAt = parseInstant(inAt(row))
  return arrivedAt !== null && outAt(row) === null && stillWorking(row, arrivedAt, input.now.getTime())
}

export type OnSiteBucket = 'onSite' | 'left' | 'notArrived' | 'leave' | 'nationalService'

/** Where one row puts its person in the "On site now" summary; null when it says nothing. */
export function onSiteBucket(row: AttendanceRow, input: StateInput): OnSiteBucket | null {
  const state = rowState(row, input)
  if (state === 'national_service') return 'nationalService'
  if (state === 'leave') return 'leave'
  const noArrival = row.corrected ? inAt(row) === null : row.punch_count === 0
  if (state === 'absent' || (noArrival && state !== 'verified')) {
    const start = parseInstant(row.scheduled_start_at)
    return start !== null && start <= input.now.getTime() ? 'notArrived' : null
  }
  if (isOnSiteNow(row, input)) return 'onSite'
  if (inAt(row) !== null && outAt(row) !== null) return 'left'
  return null
}

// One person, one bucket: on a double day the shift that puts them on site wins.
const BUCKET_RANK: readonly OnSiteBucket[] = ['onSite', 'left', 'nationalService', 'leave', 'notArrived']

export type OnSiteSummary = Record<OnSiteBucket, number> & { people: number }

/** Best bucket per person; an on-site shift wins over their other duties. */
export function personBuckets(rows: readonly AttendanceRow[], input: StateInput): Map<string, OnSiteBucket | null> {
  const best = new Map<string, OnSiteBucket | null>()
  for (const row of rows) {
    const bucket = onSiteBucket(row, input)
    const previous = best.get(row.employee_id)
    if (previous === undefined || (bucket !== null && (previous === null || BUCKET_RANK.indexOf(bucket) < BUCKET_RANK.indexOf(previous)))) {
      best.set(row.employee_id, bucket)
    }
  }
  return best
}

/** Counts PEOPLE, not rows or punches: the "On site now" strip above every view. */
export function onSiteSummary(rows: readonly AttendanceRow[], input: StateInput): OnSiteSummary {
  return summarizeBuckets(personBuckets(rows, input))
}

function summarizeBuckets(best: ReadonlyMap<string, OnSiteBucket | null>): OnSiteSummary {
  const summary: OnSiteSummary = { onSite: 0, left: 0, notArrived: 0, leave: 0, nationalService: 0, people: best.size }
  for (const bucket of best.values()) if (bucket !== null) summary[bucket] += 1
  return summary
}

export interface DaySummary extends OnSiteSummary {
  absent: number
  awaited: number
  residual: number
}

/** Day totals stay at scope level, independent of the attendance filter. */
export function daySummary(rows: readonly AttendanceRow[], input: StateInput): DaySummary {
  const best = personBuckets(rows, input)
  const summary = summarizeBuckets(best)
  const absentPeople = new Set<string>()
  for (const row of rows) {
    if (best.get(row.employee_id) === 'notArrived' && rowState(row, input) === 'absent') {
      absentPeople.add(row.employee_id)
    }
  }
  return {
    ...summary,
    absent: absentPeople.size,
    awaited: summary.notArrived - absentPeople.size,
    residual: summary.people - summary.onSite - summary.left - summary.notArrived - summary.leave - summary.nationalService,
  }
}

export interface AttendanceFilter {
  who: OnSiteBucket | null
  states: RowState[]
  corrected: boolean
}

/** Display order of the people buckets and the row-state chips. */
export const ON_SITE_BUCKETS: readonly OnSiteBucket[] = ['onSite', 'left', 'notArrived', 'leave', 'nationalService']
export const STATE_CHIP_ORDER: readonly RowState[] = [
  'verified', 'late', 'unpaired', 'absent', 'pending', 'leave', 'national_service',
]

export const EMPTY_FILTER: AttendanceFilter = { who: null, states: [], corrected: false }

export function isFilterActive(filter: AttendanceFilter): boolean {
  return filter.who !== null || filter.states.length > 0 || filter.corrected
}

/** Tier 1 selects people; tier 2 ORs row states; corrected intersects both. */
export function applyAttendanceFilter(
  rows: readonly AttendanceRow[],
  filter: AttendanceFilter,
  input: StateInput,
): AttendanceRow[] {
  const best = filter.who === null ? null : personBuckets(rows, input)
  return rows.filter((row) =>
    (best === null || best.get(row.employee_id) === filter.who)
    && (filter.states.length === 0 || filter.states.includes(rowState(row, input)))
    && (!filter.corrected || row.corrected === true),
  )
}

export type StateCounts = Record<RowState, number> & { corrected: number }

/** Chips count rows in the who-scope; only the corrected count follows states. */
export function stateCounts(
  rows: readonly AttendanceRow[],
  filter: AttendanceFilter,
  input: StateInput,
): StateCounts {
  const counts: StateCounts = {
    verified: 0, late: 0, unpaired: 0, absent: 0, pending: 0,
    leave: 0, national_service: 0, corrected: 0,
  }
  const best = filter.who === null ? null : personBuckets(rows, input)
  for (const row of rows) {
    if (best !== null && best.get(row.employee_id) !== filter.who) continue
    const state = rowState(row, input)
    counts[state] += 1
    if (row.corrected === true && (filter.states.length === 0 || filter.states.includes(state))) {
      counts.corrected += 1
    }
  }
  return counts
}

const NON_DUTY_CATEGORIES = new Set([UNASSIGNED, ENDED_SERVICE, 'غير محدد', 'منتهي الخدمة'])

export function isAttendanceShift(code: string | null | undefined): boolean {
  return !NON_DUTY_CATEGORIES.has(code?.trim() ?? '')
}

export function isAttendanceAssignment(row: Pick<AttendanceRow, 'duty_unit' | 'shift_code'>): boolean {
  return !!row.duty_unit?.trim() && isAttendanceShift(row.duty_unit) && isAttendanceShift(row.shift_code)
}

/** Company is a scope filter, applied before people totals and attendance filters. */
export function matchesCompany(row: AttendanceRow, company: string | null): boolean {
  if (company === null) return true
  return row.duty_unit?.trim() === company
}

/** Restore only supported filters, keeping chip order stable and states unique. */
export function parseAttendanceFilter(params: URLSearchParams, opts: { isToday: boolean }): AttendanceFilter {
  const who = ON_SITE_BUCKETS.find((bucket) => bucket === params.get('who')) ?? null
  const states = (params.get('state') ?? '').split(',')
  return {
    who: who === 'onSite' && !opts.isToday ? null : who,
    states: STATE_CHIP_ORDER.filter((state) => states.includes(state)),
    corrected: params.get('corrected') === '1',
  }
}

export function parseCompany(params: URLSearchParams): string | null {
  const company = params.get('company')?.trim()
  return company && isAttendanceShift(company) ? company : null
}

/** Preserve scope and view parameters; default attendance filters have no URL keys. */
export function writeAttendanceFilter(params: URLSearchParams, filter: AttendanceFilter): URLSearchParams {
  const next = new URLSearchParams(params)
  if (filter.who === null) next.delete('who')
  else next.set('who', filter.who)
  if (filter.states.length === 0) next.delete('state')
  else next.set('state', filter.states.join(','))
  if (filter.corrected) next.set('corrected', '1')
  else next.delete('corrected')
  return next
}

/** Worst first: absent, then unpaired, then late by descending minutes. */
export function orderByAttention(rows: readonly AttendanceRow[], input: StateInput): AttendanceRow[] {
  return [...rows].sort((a, b) => {
    const rank = ROW_STATE_ORDER.indexOf(rowState(a, input)) - ROW_STATE_ORDER.indexOf(rowState(b, input))
    if (rank !== 0) return rank
    const late = (b.late_minutes ?? 0) - (a.late_minutes ?? 0)
    if (late !== 0) return late
    return a.employee_id.localeCompare(b.employee_id)
  })
}

const UNASSIGNED_LABEL = '—'

/** `unit → post → rows`, insertion-ordered by first appearance. */
export function groupByUnitAndPost(
  rows: readonly AttendanceRow[],
): Map<string, Map<string, AttendanceRow[]>> {
  const units = new Map<string, Map<string, AttendanceRow[]>>()
  for (const row of rows) {
    const unit = row.duty_unit?.trim() || UNASSIGNED_LABEL
    const post = row.duty_post?.trim() || UNASSIGNED_LABEL
    const posts = units.get(unit) ?? new Map<string, AttendanceRow[]>()
    units.set(unit, posts)
    posts.set(post, [...(posts.get(post) ?? []), row])
  }
  return units
}

/**
 * Split a day into its shifts, earliest scheduled start first.
 *
 * Grouping by unit alone is not enough: on the rotation's double day one company
 * works BOTH the morning and the night window, so a single unit section would
 * mix two windows under the same post headings and print one of them with the
 * wrong times.
 */
export function splitByShift(rows: readonly AttendanceRow[]): Array<[string, AttendanceRow[]]> {
  const shifts = new Map<string, AttendanceRow[]>()
  for (const row of rows) {
    const code = row.shift_code ?? UNASSIGNED_LABEL
    shifts.set(code, [...(shifts.get(code) ?? []), row])
  }
  return [...shifts.entries()].sort(([, a], [, b]) => {
    const first = parseInstant(a[0]?.scheduled_start_at) ?? 0
    const second = parseInstant(b[0]?.scheduled_start_at) ?? 0
    return first - second
  })
}

const SHIFT_ORDER: readonly string[] = ['morning', 'noon', 'night', 'office_day', 'friday_duty']

export function orderedShifts(codes: Iterable<string>): string[] {
  const present = new Set(codes)
  const ordered = SHIFT_ORDER.filter((code) => present.delete(code))
  return ordered.concat([...present].sort())
}

export interface PostSummary {
  /** People expected to appear: headcount minus approved leave. */
  due: number
  seen: number
  leave: number
  exceptions: number
}

export function postSummary(rows: readonly AttendanceRow[], input: StateInput): PostSummary {
  let leave = 0
  let seen = 0
  let exceptions = 0
  for (const row of rows) {
    const state = rowState(row, input)
    if (isExcused(state)) {
      leave += 1
      continue
    }
    if (row.punch_count > 0 || state === 'verified') seen += 1
    if (needsDecision(state)) exceptions += 1
  }
  return { due: rows.length - leave, seen, leave, exceptions }
}

export interface ShiftCount {
  seen: number
  due: number
}

/** Per-shift `seen/due`, so the toolbar can show the cost of switching. */
export function shiftCounts(rows: readonly AttendanceRow[], input: StateInput): Record<string, ShiftCount> {
  const counts: Record<string, ShiftCount> = {}
  for (const row of rows) {
    const code = row.shift_code ?? UNASSIGNED_LABEL
    const entry = counts[code] ?? { seen: 0, due: 0 }
    if (isExcused(rowState(row, input))) {
      counts[code] = entry
      continue
    }
    entry.due += 1
    if (row.punch_count > 0 || rowState(row, input) === 'verified') entry.seen += 1
    counts[code] = entry
  }
  return counts
}

/**
 * Parse an instant from the API.
 *
 * The backend stores and returns UTC-naive timestamps (`2026-08-19T01:00:00`,
 * no offset). `Date.parse` reads a bare date-time as LOCAL time, which on this
 * site's UTC+4 machines shifts every window four hours earlier and makes a
 * not-yet-open shift look open. Always append the `Z` the payload omits.
 */
export function parseInstant(iso: string | null | undefined): number | null {
  if (!iso) return null
  const at = Date.parse(iso.endsWith('Z') || /[+-]\d\d:\d\d$/.test(iso) ? iso : `${iso}Z`)
  return Number.isNaN(at) ? null : at
}

/** Signed minutes between the scheduled start and the first punch; null with no punch. */
export function arrivalOffsetMinutes(row: AttendanceRow): number | null {
  const first = parseInstant(row.first_punch_at)
  const start = parseInstant(row.scheduled_start_at)
  if (first === null || start === null) return null
  return Math.round((first - start) / 60_000)
}

/**
 * Whether ANY row's window has started.
 *
 * Only for page-level copy ("this window has not opened yet"). Never feed this
 * into `rowState`: whether a row may be judged is a per-row fact, and it turns
 * on the end of the duty rather than its start.
 */
export function isWindowOpen(rows: readonly AttendanceRow[], now: Date): boolean {
  return rows.some((row) => {
    const start = parseInstant(row.scheduled_start_at)
    return start !== null && start <= now.getTime()
  })
}

/** ISO date (`YYYY-MM-DD`) shifted by whole days, in local time. */
export function shiftIsoDate(iso: string, days: number): string {
  const [year, month, day] = iso.split('-').map(Number)
  const at = new Date(year, (month ?? 1) - 1, day ?? 1)
  at.setDate(at.getDate() + days)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
}

/** `siteTime`, led by the day when that is not `today`: an old time must not read as today's. */
export function siteTimeWithDay(iso: string, today: string, language: string): string {
  const at = parseInstant(iso)
  if (at === null) return '—'
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(at)
  if (day === today) return siteTime(iso)
  const label = new Intl.DateTimeFormat(language.startsWith('ar') ? 'ar' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'Asia/Dubai',
    numberingSystem: 'latn',
  }).format(at)
  // One unit on a narrow screen: the day never wraps away from its time.
  return `${label} ${siteTime(iso)}`.replaceAll(' ', '\u00a0')
}

/** `HH:MM` in the site's timezone, from an ISO instant. */
export function siteTime(iso: string | null | undefined): string {
  const at = parseInstant(iso)
  if (at === null) return '—'
  return new Date(at).toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Dubai',
    hour12: false,
  })
}
