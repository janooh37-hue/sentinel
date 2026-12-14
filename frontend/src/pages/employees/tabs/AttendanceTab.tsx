/**
 * AttendanceTab — one employee's attendance, inside their file.
 *
 * `/employees/:id?tab=attendance`. The month grid shows each shift's recorded
 * In, Out and worked time. Select a day for daily hours, schedule, evidence
 * and corrections.
 *
 * Two sources, deliberately distinct. Judged days come from this database and
 * only exist where a roster does. Sightings combine synced and live device
 * records for the displayed month: they are what lets the months
 * before the schedule existed show when the person was actually at the gate,
 * without pretending anything can be called late or absent there.
 *
 * The register links here, so this is the drill-in for a name.
 */

import { useQuery } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import { Fingerprint, Printer } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { api } from '@/lib/api'
import type { EmployeeAttendanceDay, EmployeeAttendanceHistoryDay } from '@/lib/api'
import { lastDayOfMonth } from '@/lib/monthEnd'
import { useCapabilities } from '@/lib/useCapabilities'
import { canViewAttendanceRoster } from '@/lib/workforceAttendance'
import {
  AttendanceCorrectionProvider,
  CorrectAttendanceButton,
} from '@/pages/employees/attendance/AttendanceCorrectionEntry'
import type { CorrectionTarget } from '@/pages/employees/attendance/attendanceCorrectionContext'
import { AttendanceLegend } from '@/pages/employees/attendance/AttendanceLegend'
import { OfficeHolidayCalendar } from '@/pages/employees/attendance/OfficeHolidayCalendar'
import { AttendanceStatusDot } from '@/pages/employees/attendance/AttendanceStatusDot'
import { attendanceStatusLabel, holidayLabel } from '@/pages/employees/attendance/attendanceStatusLabel'
import {
  durationText,
  graceFor,
  inAt,
  isAttendanceShift,
  isExcused,
  isHolidayRest,
  isOnSiteNow,
  isUnpaired,
  minutesPastGrace,
  outAt,
  parseInstant,
  rowState,
  siteTime,
  workedTime,
  workedTotal,
} from '@/pages/employees/attendance/attendanceModel'
import type { RowState } from '@/pages/employees/attendance/attendanceModel'
import { attendancePrintPath } from '@/pages/employees/statement/statementModel'

interface Props {
  employeeId: string
  employeeName?: string
  /** True when this file belongs to the signed-in user. */
  isSelf?: boolean
  /**
   * Which month to open on, as any ISO date inside it. Defaults to the current
   * month. Injectable so tests (and future deep links) do not depend on the
   * wall clock.
   */
  initialMonth?: string
}

/**
 * What one month cell shows.
 *
 * The judged states come straight from the shared ladder, so a day in this file
 * is coloured by exactly the rule the register applies to the same case.
 * `seen` and `off` are calendar facts this view adds: a day the device saw with
 * no roster behind it, and a day nobody was rostered at all.
 */
type DayOutcome = RowState | 'seen' | 'off'

const CELL: Record<DayOutcome, string> = {
  verified: 'bg-success-soft border-success/25',
  late: 'bg-warning-soft border-warning/25',
  unpaired: 'bg-destructive/10 border-destructive/30',
  absent: 'bg-accent-soft border-accent/40',
  leave: 'bg-info-soft border-info/25',
  national_service: 'bg-smart-soft border-smart/25',
  pending: 'border-dashed border-border-strong bg-transparent',
  seen: 'border-dashed border-info/40 bg-info-soft/40',
  off: 'border-dashed border-border-strong bg-transparent text-faint',
}

/** Worst first: one cell can hold two shifts, and trouble must win the colour. */
const CELL_ORDER: readonly DayOutcome[] = [
  'absent',
  'unpaired',
  'late',
  'verified',
  'pending',
  'leave',
  'national_service',
]

/**
 * The device record is read from the start of the year, not from the roster's
 * install date: the point of the whole-record band is to show the months the
 * roster never covered, so they can be checked against the device itself.
 */
const RECORD_FROM = `${new Date().getUTCFullYear()}-01-01`

/** First and last day of the month containing `iso`, as ISO dates. */
function monthBounds(iso: string): { from: string; to: string; year: number; month: number } {
  const [year, month] = iso.split('-').map(Number)
  const last = lastDayOfMonth(year, month)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return {
    from: `${year}-${pad(month)}-01`,
    to: `${year}-${pad(month)}-${pad(last)}`,
    year,
    month,
  }
}

/** End of the current real month: navigation must never shrink the record. */
const RECORD_TO = monthBounds(new Date().toISOString().slice(0, 10)).to

function earlyDeparture(t: TFunction, day: EmployeeAttendanceDay, departure: string | null): string | undefined {
  const minutes = day.early_exit_minutes ?? 0
  return departure !== null && minutes > 0 ? t('attendance.hours.early', { minutes }) : undefined
}

/** The worst outcome among the shifts a single calendar day holds. */
function worstOutcome(days: readonly EmployeeAttendanceDay[], now: Date): RowState | null {
  let worst: RowState | null = null
  for (const day of days) {
    const outcome = rowState(day, { now })
    if (worst === null || CELL_ORDER.indexOf(outcome) < CELL_ORDER.indexOf(worst)) worst = outcome
  }
  return worst
}

export function AttendanceTab(props: Props): React.JSX.Element {
  return (
    <AttendanceCorrectionProvider>
      <AttendanceTabContent {...props} />
    </AttendanceCorrectionProvider>
  )
}

function needsAttendanceRefresh(day: EmployeeAttendanceDay, now: number): boolean {
  const due = parseInstant(day.judgment_due_at ?? day.scheduled_end_at)
  if (due === null) return false
  if (due > now) return true
  if (day.corrected || day.presence_state === 'excused_leave') return false
  // The matching window can close before BioTime catches up. Give unresolved
  // shifts another day, including an overnight shift in the previous month.
  if (now - due >= 24 * 60 * 60_000) return false
  return day.punch_count > 0 ? outAt(day) === null : !day.absence_verifiable
}

function AttendanceTabContent({
  employeeId,
  employeeName,
  isSelf = false,
  initialMonth,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const language = i18n.language
  const { has } = useCapabilities()
  const [month, setMonth] = useState(() => initialMonth ?? new Date().toISOString().slice(0, 10))
  const [selected, setSelected] = useState<string | null>(null)
  const [clock, setClock] = useState(Date.now)

  const bounds = useMemo(() => monthBounds(month), [month])
  const allowed = (isSelf && has('workforce.self.view')) || canViewAttendanceRoster(has)

  const query = useQuery({
    queryKey: ['employee-attendance', employeeId, bounds.from, bounds.to] as const,
    queryFn: () => api.getEmployeeAttendance(employeeId, { from_date: bounds.from, to_date: bounds.to }),
    refetchInterval: (query) => {
      const now = Date.now()
      return query.state.data?.days.some((day) => needsAttendanceRefresh(day, now)) ? 60_000 : false
    },
    enabled: allowed,
    staleTime: 60_000,
  })

  // Only the selected month needs individual transactions. The year band
  // requests summaries, and neither read can blank the shift verdicts.
  const history = useQuery({
    queryKey: ['employee-attendance-history', employeeId, bounds.from, bounds.to] as const,
    queryFn: () =>
      api.getEmployeeAttendanceHistory(employeeId, {
        from_date: bounds.from,
        to_date: bounds.to,
        detail: true,
      }),
    enabled: allowed,
    staleTime: 60_000,
    retry: false,
  })

  // The history API limits one request to 400 days. Prior years get their
  // own band rather than a rejected multi-year read.
  const previousYear = bounds.from < RECORD_FROM
  const recordFrom = previousYear ? `${bounds.year}-01-01` : RECORD_FROM
  const recordTo = previousYear ? `${bounds.year}-12-31` : RECORD_TO
  const record = useQuery({
    queryKey: ['employee-attendance-record', employeeId, recordFrom, recordTo] as const,
    queryFn: () =>
      api.getEmployeeAttendanceHistory(employeeId, { from_date: recordFrom, to_date: recordTo }),
    enabled: allowed,
    staleTime: 300_000,
    retry: false,
  })

  const days = useMemo(
    () => query.data?.days.filter((day) => isAttendanceShift(day.shift_code)) ?? [],
    [query.data],
  )
  const byDate = useMemo(() => {
    const map = new Map<string, EmployeeAttendanceDay[]>()
    for (const day of days) {
      const entries = map.get(day.operational_date)
      if (entries) entries.push(day)
      else map.set(day.operational_date, [day])
    }
    return map
  }, [days])
  const monthTotal = useMemo(() => workedTotal(days), [days])

  // One entry per month the device saw this person: the band that can be read
  // beside the provider's own dashboard without opening it.
  const recordMonths = useMemo(() => {
    const counts = new Map<string, number>()
    for (const day of record.data?.days ?? []) {
      const iso = day.operational_date.slice(0, 7)
      counts.set(iso, (counts.get(iso) ?? 0) + 1)
    }
    return [...counts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([iso, days]) => ({
        iso,
        days,
        label: new Date(`${iso}-01T00:00:00Z`).toLocaleDateString(language, {
          month: 'short',
          timeZone: 'UTC',
        }),
      }))
  }, [record.data, language])

  const habits = useMemo(
    () => query.data?.habits?.filter((habit) => isAttendanceShift(habit.shift_code)) ?? [],
    [query.data],
  )
  const rosterMismatch = habits.find((habit) =>
    habit.suggested_shift_code && isAttendanceShift(habit.suggested_shift_code),
  )?.suggested_shift_code

  /** A signed offset as words, because a bare sign reads badly right-to-left. */
  const edgePhrase = (offset: number, edge: 'start' | 'end'): string => {
    const minutes = Math.abs(offset)
    if (edge === 'start') {
      return offset <= 0
        ? t('attendance.tab.beforeStart', { minutes })
        : t('attendance.tab.afterStart', { minutes })
    }
    return offset <= 0
      ? t('attendance.tab.beforeEnd', { minutes })
      : t('attendance.tab.afterEnd', { minutes })
  }

  const sightings = useMemo(() => {
    const map = new Map<string, EmployeeAttendanceHistoryDay>()
    for (const day of history.data?.days ?? []) map.set(day.operational_date, day)
    return map
  }, [history.data])

  // A single clock keeps the calendar and detail consistent. There is nothing
  // to tick on historical months once the last judgment window has closed.
  const nowMs = Math.max(clock, query.dataUpdatedAt)
  const judgedAt = useMemo(() => new Date(nowMs), [nowMs])
  const hasUpcomingBoundary = days.some((day) =>
    (parseInstant(day.scheduled_end_at) ?? 0) > nowMs ||
    (parseInstant(day.judgment_due_at) ?? 0) > nowMs,
  )
  useEffect(() => {
    if (!allowed || !hasUpcomingBoundary) return
    const timer = window.setInterval(() => setClock(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [allowed, hasUpcomingBoundary])

  const selectedDays = selected ? byDate.get(selected) : undefined
  const selectedSighting = selected ? sightings.get(selected) : undefined
  const dayTotal = useMemo(() => selectedDays ? workedTotal(selectedDays) : null, [selectedDays])

  // Every number here is judged by the shared ladder, so the tiles, the month
  // grid and the register can never disagree about one day. Leave and duties
  // still running leave the denominator: punctuality is a share of the shifts
  // this person has actually been judged on.
  const kpis = useMemo(() => {
    const now = judgedAt
    let judged = 0
    let onTime = 0
    let late = 0
    let absent = 0
    let unpaired = 0
    let lateMinutes = 0
    let worked = 0
    for (const day of days) {
      if (isHolidayRest(day)) continue
      const outcome = rowState(day, { now })
      if (isExcused(outcome) || outcome === 'pending') continue
      judged += 1
      if (isUnpaired(day, { now })) unpaired += 1
      if (outcome === 'absent') {
        absent += 1
        continue
      }
      // An Out-only record can't establish that the employee arrived on time.
      if (inAt(day) === null) continue
      worked += 1
      // The allowance is not counted as late.
      lateMinutes += minutesPastGrace(day)
      if (outcome === 'late') late += 1
      else onTime += 1
    }
    return {
      judged,
      onTime,
      late,
      absent,
      unpaired,
      lateMinutes,
      worked,
      punctuality: judged === 0 ? null : Math.round((onTime / judged) * 100),
    }
  }, [days, judgedAt])

  if (!allowed) return <></>

  const lastDay = new Date(bounds.year, bounds.month, 0).getDate()

  // Shift windows may overlap or cross midnight. Compare the two counts,
  // never add them together or infer a missing event from their difference.
  const unattributed = (() => {
    if (!selectedDays || !selectedSighting) return null
    const judged = selectedDays.reduce((total, day) => total + day.punch_count, 0)
    return selectedSighting.punch_count > judged ? { device: selectedSighting.punch_count, judged } : null
  })()
  const firstWeekday = new Date(bounds.year, bounds.month - 1, 1).getDay()
  // 4 Jan 1970 was a Sunday, so index 0 lines up with `getDay()` and with the
  // padding cells that push the 1st into its column.
  const weekdays = Array.from({ length: 7 }, (_, index) =>
    new Date(Date.UTC(1970, 0, 4 + index)).toLocaleDateString(language, {
      weekday: 'short',
      timeZone: 'UTC',
    }),
  )

  return (
    <div className="grid gap-3.5 max-md:grid-cols-1">
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-5">
        <Kpi
          id="punctuality"
          label={t('attendance.tab.punctuality')}
          value={kpis.punctuality === null ? '—' : `${kpis.punctuality}%`}
          detail={`${kpis.onTime}/${kpis.judged}`}
          tone="text-success"
        />
        <Kpi
          id="late-minutes"
          label={t('attendance.tab.lateMinutes')}
          value={String(kpis.lateMinutes)}
          detail={String(kpis.late)}
          tone="text-warning"
        />
        <Kpi
          id="absent"
          label={t('attendance.tab.absentDays')}
          value={String(kpis.absent)}
          tone="text-accent"
        />
        <Kpi
          id="missing-punches"
          label={t('attendance.tab.missingPunches')}
          value={String(kpis.unpaired)}
          tone="text-destructive"
        />
        <Kpi
          id="shifts-worked"
          label={t('attendance.tab.shiftsWorked')}
          value={String(kpis.worked)}
        />
      </div>

      {(record.isError || record.data?.truncated || record.data?.provider_unavailable) && (
        <p role="status" className="text-sm text-muted-foreground">{t('attendance.tab.recordIncomplete')}</p>
      )}
      {recordMonths.length > 0 && (
        <section className="rounded-2xl border border-hairline bg-surface px-4 py-3">
          <header className="flex flex-wrap items-baseline gap-2">
            <h3 className="text-[0.85em] font-bold">{t('attendance.tab.wholeRecord')}</h3>
            <p className="text-[0.72em] text-muted-foreground">
              {t('attendance.tab.wholeRecordHint')}
            </p>
          </header>
          <ul className="mt-2 flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5 [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:flex-wrap md:overflow-visible md:pb-0" data-testid="attendance-record-band">
            {recordMonths.map((entry) => (
              <li key={entry.iso} className="shrink-0">
                <button
                  type="button"
                  onClick={() => { setMonth(`${entry.iso}-01`); setSelected(null) }}
                  aria-current={entry.iso === month.slice(0, 7) ? 'true' : undefined}
                  className={`rounded-lg border px-2.5 py-1 text-[0.72em] pointer-coarse:min-h-[44px] ${
                    entry.iso === month.slice(0, 7)
                      ? 'border-primary bg-primary-soft text-primary'
                      : 'border-border text-muted-foreground hover:bg-surface-muted'
                  }`}
                >
                  <span className="font-bold">{entry.label}</span>
                  <span className="ms-1.5 font-mono">{entry.days}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {habits.length > 0 && (
        <section className="rounded-2xl border border-hairline bg-surface px-4 py-3">
          <h3 className="text-[0.85em] font-bold">{t('attendance.tab.habit')}</h3>
          <ul className="mt-1.5 grid gap-1" data-testid="attendance-habits">
            {habits.map((habit) => (
              <li key={habit.shift_code} className="text-[0.78em] text-muted-foreground">
                <span className="font-bold text-primary">
                  {t(`attendance.shift.${habit.shift_code}`, habit.shift_code)}
                </span>{' '}
                {edgePhrase(habit.arrival_typical_offset, 'start')}
                {' · '}
                {edgePhrase(habit.departure_typical_offset ?? 0, 'end')}
                {' · '}
                {t('attendance.tab.sampleDays', { count: habit.sample_days })}
              </li>
            ))}
          </ul>
          {rosterMismatch && (
            <p
              role="status"
              className="mt-2 rounded-lg bg-warning-soft px-2.5 py-1.5 text-[0.75em] text-warning"
            >
              {t('attendance.tab.rosterMismatch', {
                shift: t(`attendance.shift.${rosterMismatch}`, rosterMismatch),
              })}
            </p>
          )}
        </section>
      )}

      <AttendanceLegend showOff />
      <section className="rounded-2xl border border-hairline bg-surface">
        <header className="flex flex-wrap items-center gap-2.5 border-b border-hairline px-4 py-3">
          <h3 className="text-[0.85em] font-bold">
            {new Date(bounds.year, bounds.month - 1, 1).toLocaleDateString(language, {
              month: 'long',
              year: 'numeric',
            })}
          </h3>
          {!query.isPending && (
            <dl className="min-w-0">
              <TimeReading label={t('attendance.hours.month')} value={durationText(monthTotal)} />
            </dl>
          )}
          <div className="ms-auto flex flex-wrap items-center gap-1.5 max-md:min-w-0">
            <Link
              to={attendancePrintPath(employeeId, `mode=month&y=${bounds.year}&m=${bounds.month}`)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-[0.78em] text-primary hover:bg-primary-soft pointer-coarse:min-h-[44px] max-md:min-h-11 max-md:max-w-full max-md:wrap-anywhere"
            >
              <Printer className="size-3.5 max-md:shrink-0" aria-hidden="true" />
              {t('statementPrint.attendanceAction')}
            </Link>
            <button
              type="button"
              onClick={() => { setMonth(shiftMonth(month, -1)); setSelected(null) }}
              aria-label={t('attendance.tab.previousMonth')}
              className="min-h-11 min-w-11 rounded-lg border border-border px-2 py-1 text-[0.78em] text-primary hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-8"
            >
              <span aria-hidden="true" className="inline-block rtl:rotate-180">‹</span>
            </button>
            <button
              type="button"
              onClick={() => { setMonth(shiftMonth(month, 1)); setSelected(null) }}
              aria-label={t('attendance.tab.nextMonth')}
              className="min-h-11 min-w-11 rounded-lg border border-border px-2 py-1 text-[0.78em] text-primary hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:min-w-8"
            >
              <span aria-hidden="true" className="inline-block rtl:rotate-180">›</span>
            </button>
          </div>
          {query.data && <OfficeHolidayCalendar month={query.data} />}
        </header>

        {(history.isError || history.data?.provider_unavailable || history.data?.truncated) && (
          <p role="status" className="border-b border-hairline px-4 py-2 text-sm text-foreground">
            {history.isError || history.data?.provider_unavailable
              ? t('attendance.tab.deviceUnavailable') : t('attendance.tab.deviceTruncated')}
          </p>
        )}
        {query.isError && <p role="alert" className="px-4 py-2 text-sm">{t('attendance.tab.scheduleUnavailable')}</p>}
        {(query.isPending && !sightings.size) || (history.isPending && !days.length) ? (
          <p role="status" className="px-4 py-6 text-center text-[0.82em] text-muted-foreground">
            {t('common.loading', 'Loading…')}
          </p>
        ) : days.length === 0 && sightings.size === 0 ? query.isError ? null : (
          <p className="px-4 py-6 text-center text-[0.82em] text-muted-foreground">
            {history.data?.linked === false
              ? t('attendance.tab.unenrolled')
              : t('attendance.tab.noSchedule')}
          </p>
        ) : (
          <>
            {/* Weekday header. In RTL the grid itself flows right-to-left, so
              * these labels sit over the same columns the day cells land in
              * without a single directional override. */}
            <div
              className="grid grid-cols-7 gap-1 px-2 pt-3 md:gap-1.5 md:px-3"
              data-testid="attendance-month-weekdays"
            >
              {weekdays.map((name) => (
                <div
                  key={name}
                  // `uppercase` does nothing to Arabic and letter-spacing breaks
                  // its cursive joining, so both are LTR-only.
                  className="truncate text-center text-[0.64em] font-bold text-faint ltr:uppercase ltr:tracking-[.08em]"
                >
                  {name}
                </div>
              ))}
            </div>

            <div
              className="grid grid-cols-7 gap-1 px-2 pb-3 pt-1.5 md:gap-1.5 md:px-3"
              data-testid="attendance-month-grid"
            >
              {Array.from({ length: firstWeekday }, (_, index) => (
                <div key={`pad-${index}`} />
              ))}
              {Array.from({ length: lastDay }, (_, index) => {
                const dayNumber = index + 1
                const iso = `${bounds.from.slice(0, 8)}${String(dayNumber).padStart(2, '0')}`
                const entries = byDate.get(iso) ?? []
                const seen = sightings.get(iso)
                const rest = entries.some(isHolidayRest)
                const holiday = holidayLabel(t, language, entries.find((day) => day.holiday_name)?.holiday_name)
                  ?? (rest ? t('attendance.review.reasons.office_public_holiday') : null)
                const duties = rest ? entries.filter((day) => !isHolidayRest(day)) : entries
                const judged = worstOutcome(duties, judgedAt)
                const outcome: DayOutcome = judged ?? (seen ? 'seen' : 'off')
                const details = duties.map((day) => {
                  const state = rowState(day, { now: judgedAt })
                  const departure = outAt(day)
                  const onSite = isOnSiteNow(day, { now: judgedAt })
                  const { minutes, live } = workedTime(day, judgedAt)
                  return {
                    day, state, onSite, live,
                    firstIn: siteTime(inAt(day)),
                    finalOut: siteTime(departure),
                    early: earlyDeparture(t, day, departure),
                    total: durationText(minutes),
                    label: attendanceStatusLabel(t, state, { onSite, hasOut: departure !== null, leaveLabel: day.leave_label, reasonCode: day.reason_code, corrected: day.corrected }),
                  }
                })
                const description = details.length > 0
                  ? details.map(({ day, label, firstIn, finalOut, early, total, live }) =>
                    `${t(`attendance.shift.${day.shift_code}`, day.shift_code ?? '')} · ${label} · ${t('attendance.tab.in')} ${firstIn} · ${t('attendance.tab.out')} ${finalOut}${early ? ` · ${early}` : ''} · ${t('attendance.hours.total')} ${total}${live ? ` · ${t('attendance.hours.live')}` : ''}`,
                  ).join(' · ')
                  : seen
                    ? `${t(holiday || query.isError || query.isPending ? 'attendance.tab.fromDevice' : 'attendance.tab.seenOnly')} · ${t('attendance.tab.firstSeen')} ${siteTime(seen.first_seen_at)} · ${t('attendance.tab.lastSeen')} ${siteTime(seen.last_seen_at)} · ${t('attendance.hours.total')} —`
                    : holiday ? '' : t('attendance.state.off')
                return (
                  <button
                    key={iso}
                    type="button"
                    data-testid="attendance-month-cell"
                    data-outcome={outcome}
                    aria-pressed={selected === iso}
                    aria-label={[iso, holiday, description, seen && t('attendance.tab.seenCount', { count: seen.punch_count })].filter(Boolean).join(' · ')}
                    disabled={entries.length === 0 && seen === undefined}
                    onClick={() => setSelected(iso)}
                    className={`flex min-h-[48px] min-w-0 flex-col items-center justify-center rounded-xl border p-1 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:block md:min-h-[90px] md:p-2 ${CELL[outcome]} ${
                      selected === iso ? 'outline outline-2 outline-primary ring-2 ring-primary/30' : ''
                    }`}
                  >
                    <span className="flex flex-col items-center gap-1 md:flex-row md:justify-between">
                      <bdi dir="ltr" className="font-mono text-[0.78em] font-semibold text-foreground md:text-[0.72em] md:font-normal md:text-muted-foreground">{dayNumber}</bdi>
                      {outcome !== 'seen' ? (
                        <AttendanceStatusDot state={outcome} onSite={details.some((detail) => detail.state === outcome && detail.onSite)} corrected={entries.some((day) => day.corrected)} />
                      ) : (
                        <span aria-hidden className="inline-block h-2 w-2 rounded-full bg-info md:hidden" />
                      )}
                    </span>
                    {seen && (
                      <span className="mt-1 flex items-center justify-center gap-0.5 text-[0.68em] font-semibold tabular-nums md:justify-start">
                        <Fingerprint aria-hidden className="size-3 shrink-0" />
                        <bdi dir="ltr">{seen.punch_count}</bdi>
                      </span>
                    )}
                    {holiday && (
                      <span className="mt-1 block w-[calc(100%+0.5rem)] text-center text-[0.625em] leading-tight font-semibold text-balance text-primary wrap-anywhere md:w-full md:text-start md:text-[0.65em]">
                        {holiday}
                      </span>
                    )}
                    <span className="hidden md:block">
                      {details.map(({ day, label, firstIn, finalOut, early, total, live }) => (
                        <span key={day.case_id ?? day.shift_code} className="mt-1 block text-[0.68em]">
                          {details.length > 1 && <span className="block text-muted-foreground">{t(`attendance.shift.${day.shift_code}`, day.shift_code ?? '')}</span>}
                          <span className="block break-words font-semibold">{label}</span>
                          <span className="mt-1 flex flex-wrap gap-x-2">
                            <span>{t('attendance.tab.in')} <bdi dir="ltr" className="whitespace-nowrap font-semibold tabular-nums">{firstIn}</bdi></span>
                            <span>
                              {t('attendance.tab.out')} <bdi dir="ltr" className="whitespace-nowrap font-semibold tabular-nums">{finalOut}</bdi>
                              {early && <span className="block font-semibold text-warning">{early}</span>}
                            </span>
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-baseline gap-x-1">
                            <span>{t('attendance.hours.total')} <bdi dir="ltr" className="whitespace-nowrap font-bold tabular-nums">{total}</bdi></span>
                            {live && <span className="font-semibold text-success">{t('attendance.hours.live')}</span>}
                          </span>
                        </span>
                      ))}
                      {details.length === 0 && (!holiday || seen) && (
                        <span className="mt-1 block text-[0.68em] font-semibold">
                          {seen ? (
                            <>
                              <bdi dir="ltr" className="mt-1 block font-mono">{siteTime(seen.first_seen_at)}</bdi>
                              <bdi dir="ltr" className="block font-mono">{siteTime(seen.last_seen_at)}</bdi>
                              <span>{t('attendance.hours.total')} —</span>
                            </>
                          ) : t('attendance.state.off')}
                        </span>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          </>
        )}
      </section>

      {(selectedDays || selectedSighting) && (
        <dl className="px-1">
          <TimeReading label={t('attendance.hours.day')} value={durationText(dayTotal)} />
        </dl>
      )}

      {selectedSighting && (
        <DeviceDay day={selectedSighting} unrostered={!selectedDays && !query.isError && !query.isPending} />
      )}
      {selectedDays?.map((day) => (
        <DayTimeline
          key={day.case_id ?? `${day.operational_date}-${day.shift_code}`}
          day={day}
          now={judgedAt}
          correctionTarget={day.case_id == null ? null : {
            caseId: day.case_id,
            employeeId,
            employeeName: employeeName ?? employeeId,
            operationalDate: day.operational_date,
            shiftCode: day.shift_code,
          }}
        />
      ))}

      {unattributed !== null && (
        <p
          role="status"
          data-testid="attendance-unattributed"
          className="rounded-2xl border border-info/25 bg-info-soft px-4 py-2.5 text-[0.78em] text-info"
        >
          {t('attendance.tab.deviceSawMore', {
            device: unattributed.device,
            judged: unattributed.judged,
          })}
        </p>
      )}

    </div>
  )
}

function Kpi({
  id,
  label,
  value,
  detail,
  tone,
}: {
  id: string
  label: string
  value: string
  detail?: string
  tone?: string
}): React.JSX.Element {
  return (
    <div
      data-testid={`attendance-kpi-${id}`}
      className="rounded-2xl border border-hairline bg-surface px-3.5 py-3"
    >
      <div className="text-[0.66em] font-bold uppercase tracking-[.1em] text-faint">{label}</div>
      <div className={`mt-1 font-mono text-[1.6em] font-extrabold tabular-nums ${tone ?? ''}`}>
        {value}
      </div>
      {detail && <div className="mt-0.5 text-[0.7em] text-faint">{detail}</div>}
    </div>
  )
}

function TimeReading({ label, value, live, early }: {
  label: string
  value: string
  live?: string
  early?: string
}): React.JSX.Element {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="flex flex-wrap items-baseline gap-x-2">
        <bdi dir="ltr" className={`text-lg font-bold tabular-nums ${value === '—' ? 'text-muted-foreground' : ''}`}>{value}</bdi>
        {live && <span className="text-xs font-semibold text-success">{live}</span>}
        {early && <span className="text-xs font-semibold text-warning">{early}</span>}
      </dd>
    </div>
  )
}

const scanTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

/** Calendar-day evidence, including scans no shift claimed. Never pair these into hours. */
function DeviceDay({ day, unrostered }: { day: EmployeeAttendanceHistoryDay; unrostered: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <section
      className="rounded-2xl border border-hairline bg-surface"
      data-testid={unrostered ? 'attendance-seen-only-day' : 'attendance-device-day'}
    >
      <header className="flex flex-wrap items-center gap-2.5 border-b border-hairline px-4 py-3">
        <h3 className="text-[0.85em] font-bold"><bdi dir="ltr">{day.operational_date}</bdi></h3>
        <strong className="text-sm">{t('attendance.tab.fromDevice')}</strong>
        {unrostered && <span className="text-xs text-muted-foreground">{t('attendance.tab.seenOnly')}</span>}
        <span className="ms-auto text-sm">{t('attendance.tab.punchCount')}: <bdi dir="ltr" className="tabular-nums">{day.punch_count}</bdi></span>
      </header>
      <p className="px-4 pt-2 text-xs text-muted-foreground">{t('attendance.tab.deviceHint')}</p>
      <ol className="divide-y divide-hairline px-4 py-1 text-sm" aria-label={t('attendance.tab.fromDevice')}>
        {day.punches?.map((punch, index) => (
          <li key={index} className="grid grid-cols-[auto_auto_minmax(0,1fr)] items-baseline gap-x-3 py-2">
            <bdi dir="ltr" className="font-semibold tabular-nums">{scanTime.format(parseInstant(punch.occurred_at)!)}</bdi>
            <span>{t(`attendance.tab.${punch.direction === 'unknown' ? 'scan' : punch.direction}`)}</span>
            <span className="wrap-anywhere text-end text-muted-foreground"><bdi>{punch.device_name ?? '—'}</bdi></span>
          </li>
        ))}
      </ol>
    </section>
  )
}

/** The selected day's punch timeline: window, grace band, one marker per punch. */
function DayTimeline({ day, now, correctionTarget }: {
  day: EmployeeAttendanceDay
  now: Date
  correctionTarget: CorrectionTarget | null
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const holiday = holidayLabel(t, i18n.language, day.holiday_name)
  if (isHolidayRest(day)) {
    return (
      <section className="flex flex-wrap items-center gap-3 rounded-2xl border border-hairline bg-surface px-4 py-3 text-sm">
        <bdi dir="ltr">{day.operational_date}</bdi>
        <strong className="wrap-anywhere">{holiday ?? t('attendance.review.reasons.office_public_holiday')}</strong>
        {correctionTarget && <CorrectAttendanceButton target={correctionTarget} variant="text" />}
      </section>
    )
  }
  const state = rowState(day, { now })
  // Evaluated and corrected times are authoritative. Raw evidence can include
  // an out-only punch (or a punch belonging to another shift).
  const departure = outAt(day)
  const onSite = isOnSiteNow(day, { now })
  const label = attendanceStatusLabel(t, state, { onSite, hasOut: departure !== null, leaveLabel: day.leave_label, reasonCode: day.reason_code, corrected: day.corrected, holiday })
  const { minutes, live } = workedTime(day, now)
  const start = parseInstant(day.scheduled_start_at)
  const end = parseInstant(day.scheduled_end_at)
  const optional = holiday !== null || day.reason_code === 'PUNCH_ON_DAY_OFF' || isExcused(state)
  const grace = optional ? null : graceFor(day)
  const graceEnd = start === null || grace === null ? null : start + grace * 60_000
  // No arrival deadline on a day the employee was not required to work.
  const absenceAt = optional ? null : parseInstant(day.absence_due_at)
  const pastGrace = minutesPastGrace(day)
  // Axis: 45 minutes before the start to 45 after the end, so an early arrival
  // and a late exit both land on it.
  const axisFrom = (start ?? 0) - 45 * 60_000
  const axisTo = (end ?? 0) + 45 * 60_000
  const span = Math.max(1, axisTo - axisFrom)
  const pct = (instant: number): number => ((instant - axisFrom) / span) * 100

  return (
    <section className="rounded-2xl border border-hairline bg-surface" data-testid="attendance-day-timeline">
      <header className="flex flex-wrap items-center gap-2.5 border-b border-hairline px-4 py-3">
        <h3 className="text-[0.85em] font-bold">
          <bdi dir="ltr">{day.operational_date}</bdi> · {t(`attendance.shift.${day.shift_code}`, day.shift_code ?? '')}
        </h3>
        <span className="font-mono text-[0.75em] text-muted-foreground">
          {t('attendance.tab.schedule')} <bdi dir="ltr">{siteTime(day.scheduled_start_at)} – {siteTime(day.scheduled_end_at)}</bdi>
        </span>
        {grace !== null && (
          <span className="ms-auto text-[0.72em] text-muted-foreground">
            {t('attendance.tab.grace', { minutes: grace })}
          </span>
        )}
        {correctionTarget && <CorrectAttendanceButton target={correctionTarget} variant="text" />}
      </header>

      <div className="flex items-center gap-2 px-4 pt-3 text-[0.8em] font-semibold">
        <AttendanceStatusDot state={state} onSite={onSite} corrected={day.corrected} />
        <span className="wrap-anywhere">{label}</span>
      </div>
      <dl className="grid grid-cols-3 gap-3 px-4 py-3">
        <TimeReading label={t('attendance.tab.in')} value={siteTime(inAt(day))} />
        <TimeReading label={t('attendance.tab.out')} value={siteTime(departure)} early={earlyDeparture(t, day, departure)} />
        <TimeReading label={t('attendance.hours.total')} value={durationText(minutes)} live={live ? t('attendance.hours.live') : undefined} />
      </dl>
      {start !== null && end !== null && (
        <div aria-hidden="true" className="relative mx-4 mb-3 h-6">
          <i className="absolute inset-x-0 top-1.5 h-3 rounded-full bg-surface-tinted" />
          <i
            className="absolute top-1.5 h-3 rounded-full bg-primary-soft"
            style={{ insetInlineStart: `${pct(start)}%`, width: `${pct(end) - pct(start)}%` }}
          />
          {graceEnd !== null && (
            <i
              data-testid="attendance-day-grace"
              className="absolute top-1.5 h-3"
              style={{
                insetInlineStart: `${pct(start)}%`,
                width: `${pct(graceEnd) - pct(start)}%`,
                background: 'repeating-linear-gradient(45deg, var(--success-soft) 0 4px, transparent 4px 8px)',
              }}
            />
          )}
          {absenceAt !== null && (
            <i
              data-testid="attendance-day-absence"
              className="absolute top-0 h-6 w-0.5 bg-accent/70"
              style={{ insetInlineStart: `${pct(absenceAt)}%` }}
            />
          )}
          {day.punches?.map((punch, index) => {
            const at = parseInstant(punch.occurred_at)
            if (at === null) return null
            return (
              <i
                key={`${punch.occurred_at}-${index}`}
                className="absolute top-0.5 h-5 w-0.5 bg-primary"
                style={{ insetInlineStart: `${Math.min(100, Math.max(0, pct(at)))}%` }}
              />
            )
          })}
        </div>
      )}

      <div className="border-t border-hairline px-4 py-2.5 text-xs text-muted-foreground">
        <p className="flex flex-wrap gap-2.5">
          <span>{t('attendance.tab.punchCount')}: <bdi dir="ltr">{day.punch_count}</bdi></span>
          {pastGrace > 0 && (
            <span className="font-bold tabular-nums text-warning">
              {t('attendance.pastGrace', { minutes: pastGrace })}
            </span>
          )}
        </p>
        {!!day.punches?.length && (
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1" role="list">
            {day.punches.map((punch, index) => (
              <li key={`${punch.occurred_at}-${index}`} data-testid="attendance-day-punch" className="flex min-w-0 items-baseline gap-1.5">
                <bdi dir="ltr" className="font-semibold tabular-nums text-foreground">{siteTime(punch.occurred_at)}</bdi>
                <span className="break-words">{punch.device_name ?? '—'}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

/** Step the month of an ISO date, clamping the day to 1. */
function shiftMonth(iso: string, months: number): string {
  const [year, month] = iso.split('-').map(Number)
  const at = new Date(year, (month ?? 1) - 1 + months, 1)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-01`
}
