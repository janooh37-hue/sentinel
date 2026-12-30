/**
 * AttendanceTab — one employee's attendance, inside their file.
 *
 * `/employees/:id?tab=attendance`. The month grid summarizes one day per cell.
 * Select a day for each shift's In, Out, worked time, evidence and corrections.
 *
 * Two sources, deliberately distinct. Judged days come from this database and
 * only exist where a roster does. Sightings combine synced and live device
 * records for the displayed month: they are what lets the months
 * before the schedule existed show when the person was actually at the gate,
 * without pretending anything can be called late or absent there.
 *
 * The register links here, so this is the drill-in for a name.
 */

import { Portal as TooltipPortal } from '@radix-ui/react-tooltip'
import { useQuery } from '@tanstack/react-query'
import type { TFunction } from 'i18next'
import {
  CalendarOff, ChevronLeft, ChevronRight, FileText, Fingerprint, LogOut, Printer,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'
import { Link } from 'react-router-dom'

import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { api } from '@/lib/api'
import type { EmployeeAttendanceDay, EmployeeAttendanceHistoryDay } from '@/lib/api'
import type { components } from '@/lib/api.types'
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
import { attendanceStatusLabel, holidayLabel, leaveSubtypeLabel } from '@/pages/employees/attendance/attendanceStatusLabel'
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
  shiftIsoDate,
  siteTime,
  workedTime,
  workedTotal,
} from '@/pages/employees/attendance/attendanceModel'
import type { RowState } from '@/pages/employees/attendance/attendanceModel'
import { LeaveDayPapers } from '@/pages/leaves/LeaveDayPapers'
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
  off: 'bg-surface text-muted-foreground',
}

type FridayDuty = components['schemas']['EmployeeFridayRead']

/** An issued Friday with no attendance case: off rotation, upcoming, or older than the register. */
function fridayOutcome({ status, attendance }: FridayDuty): DayOutcome | null {
  if (status === 'off' || status === 'rest') return 'off'
  if (status !== 'work') return null
  if (attendance?.state === 'missing') return 'absent'
  if (attendance?.state === 'leave') return 'leave'
  if (attendance?.state !== 'present') return 'pending'
  // As on other days, an early exit changes the label and not the colour.
  return attendance.late_minutes ? 'late' : 'verified'
}

function fridayLabel(t: TFunction, { status, attendance }: FridayDuty): string {
  if (status === 'work' && attendance?.state === 'missing') return t('attendance.state.absent')
  if (status === 'work' && attendance?.state === 'leave') return t('attendance.state.leave')
  if (status !== 'work' || attendance?.state !== 'present') return t(`fridayContext.status.${status}`)
  if (attendance.late_minutes) return t('attendance.state.late')
  return t(attendance.early_exit_minutes ? 'attendance.review.reasons.early_exit' : 'attendance.state.verified')
}

interface OvernightExit {
  at: number
  time: string
  label: string
  worked: boolean
}

/** Match the effective Out, never a scheduled end or a nearby device timestamp. */
function overnightExit(
  seen: EmployeeAttendanceHistoryDay,
  previous: readonly EmployeeAttendanceDay[],
  format: Intl.DateTimeFormat,
  t: TFunction,
): OvernightExit | undefined {
  for (const day of previous) {
    const out = outAt(day)
    const at = parseInstant(out)
    if (at === null || !isAttendanceShift(day.shift_code) || isHolidayRest(day)) continue
    const match = seen.punch_count === 1
      ? parseInstant(seen.first_seen_at) === at
      : seen.punches?.some((punch) => parseInstant(punch.occurred_at) === at)
    if (!match) continue
    return {
      at,
      time: siteTime(out),
      label: t('attendance.tab.previousShift', {
        shift: t(`attendance.shift.${day.shift_code}`, day.shift_code ?? ''),
        date: format.format(new Date(day.operational_date)).replace(' ', '\u00a0'),
      }),
      worked: workedTotal([day]) !== null,
    }
  }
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

function calendarLeaveLabel(t: TFunction, label: string): string {
  return label.trim() === 'Others'
    ? t('attendance.state.leaveOther')
    : leaveSubtypeLabel(t, label) ?? t('attendance.state.leave')
}

function earlyDeparture(t: TFunction, day: EmployeeAttendanceDay, departure: string | null): string | undefined {
  const minutes = day.early_exit_minutes ?? 0
  return departure !== null && minutes > 0 ? t('attendance.hours.early', { minutes }) : undefined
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
  const canViewLeaveFacts = has('employees.view') && has('leaves.view')

  const query = useQuery({
    queryKey: ['employee-attendance', employeeId, bounds.from, bounds.to, canViewLeaveFacts] as const,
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

  // The register also covers days without a case. Leave never creates a shift.
  const calendarLeaves = useMemo(() => {
    const result = new Map<string, { labels: string[]; nationalService: boolean }>()
    if (!canViewLeaveFacts || !query.isSuccess) return result
    function add(iso: string, label: string) {
      const name = calendarLeaveLabel(t, label)
      const nationalService = label.toLowerCase() === 'national service'
      const existing = result.get(iso)
      if (!existing) result.set(iso, { labels: [name], nationalService })
      else if (!existing.labels.includes(name)) {
        if (nationalService) existing.labels.unshift(name)
        else existing.labels.push(name)
        existing.nationalService ||= nationalService
      }
    }
    for (const [iso, labels] of Object.entries(query.data.calendar_leaves ?? {})) {
      for (const label of labels) add(iso, label)
    }
    for (const day of days) {
      if (day.reason_code === 'PUNCH_ON_DAY_OFF' && day.leave_label) {
        add(day.operational_date, day.leave_label)
      }
    }
    return result
  }, [canViewLeaveFacts, days, query.data, query.isSuccess, t])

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
  const selectedLeaves = selected ? calendarLeaves.get(selected)?.labels : undefined
  const leavePapers = canViewLeaveFacts && query.isSuccess ? query.data.leave_papers : undefined
  const selectedPapers = selected ? leavePapers?.[selected] : undefined
  const selectedFriday = selected && !selectedLeaves ? query.data?.friday_duty?.[selected] : undefined
  // Keep the month query (including its holidays, access checks and totals)
  // unchanged. Only a scan on the 1st can need the previous month's last day.
  const priorDate = shiftIsoDate(bounds.from, -1)
  const prior = useQuery({
    queryKey: ['employee-attendance', employeeId, priorDate, priorDate, canViewLeaveFacts] as const,
    queryFn: () => api.getEmployeeAttendance(employeeId, { from_date: priorDate, to_date: priorDate }),
    enabled: allowed && query.isSuccess && sightings.has(bounds.from),
    staleTime: 60_000,
    retry: false,
    refetchInterval: (query) =>
      query.state.data?.days.some((day) => needsAttendanceRefresh(day, Date.now())) ? 60_000 : false,
  })
  const exits = useMemo(() => {
    const result = new Map<string, OvernightExit>()
    if (!query.isSuccess || !sightings.size) return result
    const format = new Intl.DateTimeFormat(language, {
      day: 'numeric', month: 'short', timeZone: 'UTC', numberingSystem: 'latn',
    })
    for (const [iso, seen] of sightings) {
      const previous = iso === bounds.from
        ? prior.isSuccess && prior.data.days
        : byDate.get(shiftIsoDate(iso, -1))
      if (!previous) continue
      const exit = overnightExit(seen, previous, format, t)
      if (exit) result.set(iso, exit)
    }
    return result
  }, [bounds.from, byDate, language, prior.data, prior.isSuccess, query.isSuccess, sightings, t])
  const selectedExit = selected ? exits.get(selected) : undefined
  const checkingBoundary = !prior.isSuccess ? bounds.from : null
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
  const weekdays = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(Date.UTC(1970, 0, 4 + index))
    return date.toLocaleDateString(language, { weekday: 'short', timeZone: 'UTC' })
  })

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
      <section className="@container min-w-0 rounded-2xl border border-hairline bg-surface">
        <header className="flex flex-wrap items-center gap-2.5 border-b border-hairline px-4 py-3">
          <h3 className="text-[0.85em] font-bold">
            {new Date(bounds.year, bounds.month - 1, 1).toLocaleDateString(language, {
              month: 'long',
              year: 'numeric',
              numberingSystem: 'latn',
            })}
          </h3>
          {!query.isPending && (
            <dl className="min-w-0">
              <TimeReading label={t('attendance.hours.month')} value={durationText(monthTotal)} />
            </dl>
          )}
          <div className="ms-auto flex min-w-0 items-center gap-1.5">
            <Link
              to={attendancePrintPath(employeeId, `mode=month&y=${bounds.year}&m=${bounds.month}`)}
              className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-[0.78em] text-primary hover:bg-primary-soft @min-[24rem]:pointer-fine:min-h-8"
            >
              <Printer className="size-4 shrink-0" aria-hidden="true" />
              <span className="sr-only @min-[24rem]:not-sr-only">{t('statementPrint.attendanceAction')}</span>
            </Link>
            <button
              type="button"
              onClick={() => { setMonth(shiftMonth(month, -1)); setSelected(null) }}
              aria-label={t('attendance.tab.previousMonth')}
              className="grid size-11 shrink-0 place-items-center rounded-lg border border-border text-primary hover:bg-primary-soft pointer-fine:size-8"
            >
              <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
            </button>
            <button
              type="button"
              onClick={() => { setMonth(shiftMonth(month, 1)); setSelected(null) }}
              aria-label={t('attendance.tab.nextMonth')}
              className="grid size-11 shrink-0 place-items-center rounded-lg border border-border text-primary hover:bg-primary-soft pointer-fine:size-8"
            >
              <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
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
        {(query.isPending && !sightings.size) || (history.isPending && !days.length && !calendarLeaves.size) ? (
          <p role="status" className="px-4 py-6 text-center text-[0.82em] text-muted-foreground">
            {t('common.loading', 'Loading…')}
          </p>
        ) : days.length === 0 && sightings.size === 0 && !calendarLeaves.size && !Object.keys(query.data?.friday_duty ?? {}).length ? query.isError ? null : (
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
              className="hidden grid-cols-7 gap-1.5 px-3 pt-2.5 @min-[40rem]:grid"
              data-testid="attendance-month-weekdays"
            >
              {weekdays.map((weekday) => (
                <div key={weekday} className="text-center text-xs font-semibold text-muted-foreground">{weekday}</div>
              ))}
            </div>

            <div
              className="grid auto-rows-fr grid-cols-2 gap-2 px-2 py-2 @min-[22rem]:grid-cols-3 @min-[30rem]:grid-cols-4 @min-[40rem]:grid-cols-7 @min-[40rem]:gap-1.5 @min-[40rem]:px-3"
              data-testid="attendance-month-grid"
            >
              {Array.from({ length: firstWeekday }, (_, index) => (
                <div key={`pad-${index}`} className="hidden @min-[40rem]:block" />
              ))}
              {Array.from({ length: lastDay }, (_, index) => {
                const dayNumber = index + 1
                const iso = `${bounds.from.slice(0, 8)}${String(dayNumber).padStart(2, '0')}`
                const entries = byDate.get(iso) ?? []
                const seen = sightings.get(iso)
                const exit = exits.get(iso)
                const coverage = calendarLeaves.get(iso)
                const leaves = coverage?.labels
                const rest = entries.some(isHolidayRest)
                const papers = leavePapers?.[iso]
                const issuedFriday = entries.length || leaves ? undefined : query.data?.friday_duty?.[iso]
                const fridayState = issuedFriday && fridayOutcome(issuedFriday)
                const friday = fridayState ? issuedFriday : undefined
                const fridayScan = friday?.status === 'work' && friday.attendance?.state === 'present' ? friday.attendance : undefined
                const holiday = holidayLabel(t, language, entries.find((day) => day.holiday_name)?.holiday_name)
                  ?? (rest ? t('attendance.review.reasons.office_public_holiday') : null)
                const duties = rest ? entries.filter((day) => !isHolidayRest(day)) : entries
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
                const worst = details.reduce<typeof details[number] | null>((current, detail) =>
                  !current || CELL_ORDER.indexOf(detail.state) < CELL_ORDER.indexOf(current.state) ? detail : current,
                  null,
                )
                // The checkout is evidence of yesterday's work, not a new duty.
                // A real duty today still owns its verdict, including a missed shift.
                const leaveState = coverage?.nationalService ? 'national_service' : 'leave'
                const checkoutPresent = exit?.worked && (!worst || isExcused(worst.state))
                const outcome: DayOutcome = checkoutPresent ? 'verified'
                  : worst?.state ?? (leaves ? leaveState : fridayState && !(fridayState === 'off' && seen) ? fridayState : seen ? 'seen' : 'off')
                const onSite = details.some((detail) => detail.state === outcome && detail.onSite)
                const corrected = entries.some((day) => day.corrected)
                const single = details.length === 1 ? details[0] : null
                // A split day has one completed total, never a span between unrelated punches.
                const total = single ? single.total : duties.length > 1 ? durationText(workedTotal(duties)) : '—'
                const mixed = details.some((detail) => detail.state !== worst?.state)
                const deviceLabel = outcome === 'seen'
                  ? t(holiday || exit || !query.isSuccess || iso === checkingBoundary ? 'attendance.tab.fromDevice' : 'attendance.tab.seenOnly')
                  : null
                let status: string
                if (checkoutPresent) status = t('attendance.state.verified')
                else if (!worst) status = leaves?.[0] ?? holiday ?? (friday && fridayLabel(t, friday)) ?? deviceLabel ?? t('attendance.state.off')
                else if (isExcused(worst.state)) status = worst.label
                else if (worst.state === 'verified' && onSite) status = t('attendance.state.onSite')
                else if (worst.state === 'verified' && details.some((detail) => detail.early)) status = t('attendance.review.reasons.early_exit')
                else status = t(`attendance.state.${worst.state}`)
                const extraLeaves = leaves?.filter((label) => {
                  if (!worst) return checkoutPresent || label !== status
                  return !details.some(({ day, state }) =>
                    (mixed || isExcused(state)) && (state === 'national_service'
                      ? label === t('attendance.state.national_service')
                      : day.leave_label && calendarLeaveLabel(t, day.leave_label) === label),
                  )
                })
                const showScans = seen && (outcome === 'seen' || (exit && seen.punch_count > 1) ||
                  ((leaves || (worst && isExcused(worst.state))) && !exit))
                const description = details.length > 0
                  ? details.map(({ day, label, firstIn, finalOut, early, total, live }) =>
                    `${t(`attendance.shift.${day.shift_code}`, day.shift_code ?? '')} · ${label} · ${t('attendance.tab.in')} ${firstIn} · ${t('attendance.tab.out')} ${finalOut}${early ? ` · ${early}` : ''} · ${t('attendance.hours.total')} ${total}${live ? ` · ${t('attendance.hours.live')}` : ''}`,
                  ).join(' · ')
                  : friday && outcome !== 'seen' ? [status, friday.status === 'work' && t('attendance.shift.friday_duty'),
                    fridayScan && `${t('attendance.tab.in')} ${fridayScan.first_in ?? '—'} · ${t('attendance.tab.out')} ${fridayScan.final_out ?? '—'}`].filter(Boolean).join(' · ')
                  : seen && deviceLabel
                    ? `${friday ? status : deviceLabel} · ${t('attendance.tab.firstSeen')} ${siteTime(seen.first_seen_at)} · ${t('attendance.tab.lastSeen')} ${siteTime(seen.last_seen_at)} · ${t('attendance.hours.total')} —`
                    : holiday === status ? '' : status
                const cell = (
                  <button
                    type="button"
                    data-testid="attendance-month-cell"
                    data-outcome={outcome}
                    aria-pressed={selected === iso}
                    aria-label={[
                      iso, holiday,
                      checkoutPresent && worst && status,
                      extraLeaves?.join(' · '),
                      duties.length > 1 && `${t('attendance.hours.day')} ${total}`,
                      description, papers && t('attendance.tab.leavePaper'), exit && `${t('attendance.tab.out')} ${exit.time} · ${exit.label}`,
                      seen && `${t('attendance.tab.punchCount')}: ${seen.punch_count}`,
                      leaves && seen && !worst && !exit && `${t('attendance.tab.firstSeen')} ${siteTime(seen.first_seen_at)}`,
                    ].filter(Boolean).join(' · ')}
                    disabled={entries.length === 0 && !seen && !leaves && !friday}
                    onClick={() => setSelected(iso)}
                    className={`flex min-h-12 min-w-0 flex-col gap-1 rounded-lg border px-2 py-1.5 text-start text-xs wrap-anywhere enabled:cursor-pointer focus-visible:ring-2 focus-visible:ring-ring @min-[40rem]:min-h-[4.5rem] @min-[40rem]:px-1 @min-[47rem]:px-2 rtl:gap-0.5 ${CELL[outcome]} ${
                      selected === iso ? 'ring-2 ring-inset ring-foreground' : 'enabled:hover:ring-1 enabled:hover:ring-primary'
                    }`}
                  >
                    <span className="flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5">
                      <span className="flex items-baseline gap-1">
                        <bdi dir="ltr" className="text-sm font-semibold tabular-nums">{dayNumber}</bdi>
                        <span className="@min-[40rem]:hidden">{weekdays[(firstWeekday + index) % 7]}</span>
                      </span>
                      <span className="flex min-w-0 items-center gap-1 rtl:contents">
                        <span className="contents rtl:flex rtl:items-center rtl:gap-1">
                          {holiday && <CalendarOff aria-hidden className="size-3 shrink-0" />}
                          {papers && <FileText aria-hidden className="size-3.5 shrink-0" />}
                          {outcome !== 'seen' && outcome !== 'off' && (
                            <AttendanceStatusDot state={outcome} onSite={onSite} corrected={corrected} className="size-2" />
                          )}
                        </span>
                        {!mixed && <span className="rtl:basis-full">{status}</span>}
                      </span>
                    </span>
                    {extraLeaves?.map((label) => (
                      <span key={label} className="font-semibold">{label}</span>
                    ))}
                    {friday?.status === 'work' && <span>{t('attendance.shift.friday_duty')}</span>}
                    {fridayScan && (
                      <bdi dir="ltr" className="font-semibold tabular-nums rtl:text-end">{fridayScan.first_in ?? '—'} – {fridayScan.final_out ?? '—'}</bdi>
                    )}
                    {showScans && (
                      <span className="flex flex-wrap items-center gap-x-1">
                        <Fingerprint aria-hidden className="size-3.5 shrink-0" />
                        <span className="sr-only">{t('attendance.tab.punchCount')}: </span>
                        <bdi dir="ltr" className="tabular-nums">{seen.punch_count}</bdi>
                        {leaves && !worst && !exit && (
                          <span className="ms-auto"><bdi dir="ltr" className="font-semibold tabular-nums">{siteTime(seen.first_seen_at)}</bdi></span>
                        )}
                      </span>
                    )}
                    {details.map(({ day, state, firstIn, finalOut, total: duration, live, label }) => (
                      <span key={day.case_id ?? `${iso}-${day.shift_code}`} className="flex flex-wrap items-baseline justify-between gap-x-1">
                        <span>{t(`attendance.shift.${day.shift_code}`, day.shift_code ?? '')}</span>
                        {(mixed || checkoutPresent) && <span className="font-semibold">{label}</span>}
                        {duration !== '—' ? (
                          <span className="flex flex-wrap gap-x-1 font-semibold">
                            {live && <span>{t('attendance.hours.live')}</span>}
                            <bdi dir="ltr" className="tabular-nums">{duration}</bdi>
                          </span>
                        ) : firstIn !== '—' || finalOut !== '—' ? (
                          <span>
                            {t(firstIn !== '—' ? 'attendance.tab.in' : 'attendance.tab.out')}{' '}
                            <bdi dir="ltr" className="font-semibold tabular-nums">{firstIn !== '—' ? firstIn : finalOut}</bdi>
                          </span>
                        ) : state === 'absent' && day.scheduled_start_at && day.scheduled_end_at ? (
                          <bdi dir="ltr" className="tabular-nums">{siteTime(day.scheduled_start_at)}–{siteTime(day.scheduled_end_at)}</bdi>
                        ) : null}
                      </span>
                    ))}
                    {single?.state === 'absent' && single.day.punch_count === 0 && !seen && (
                      <span className="mt-auto border-t pt-1">{t('attendance.tab.noPunches')}</span>
                    )}
                    {!single && total !== '—' && (
                      <span className="mt-auto flex flex-wrap items-baseline justify-between gap-x-1 border-t pt-1">
                        {t('attendance.hours.total')}
                        <bdi dir="ltr" className="font-bold tabular-nums @min-[52rem]:text-sm">{total}</bdi>
                      </span>
                    )}
                    {exit && (
                      <span className="flex flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-x-1">
                          <LogOut aria-hidden className="size-3 shrink-0 rtl:rotate-180" />
                          {t('attendance.tab.out')}
                          <span className="rtl:ms-auto"><bdi dir="ltr" className="font-semibold tabular-nums text-foreground">{exit.time}</bdi></span>
                        </span>
                        <span>{exit.label}</span>
                      </span>
                    )}
                  </button>
                )
                return (
                  <Tooltip key={iso} delayDuration={250}>
                    <TooltipTrigger asChild>{cell}</TooltipTrigger>
                    <TooltipPortal>
                      <TooltipContent
                        collisionPadding={12}
                        className="w-80 max-w-[calc(100vw-1.5rem)] max-h-[var(--radix-tooltip-content-available-height)] overflow-y-auto rounded-xl p-0 text-start shadow-lg"
                      >
                        <DayQuickView
                          date={iso} details={details} total={total} status={status}
                          holiday={holiday} leaves={extraLeaves} seen={seen} exit={exit}
                        />
                      </TooltipContent>
                    </TooltipPortal>
                  </Tooltip>
                )
              })}
            </div>
            <div className="px-3 pb-2.5 text-xs text-muted-foreground" role="status">
              {selectedDays || selectedSighting || selectedLeaves || selectedFriday ? (
                <div className="flex flex-wrap items-baseline gap-x-3">
                  <bdi dir="ltr" className="tabular-nums">{selected}</bdi>
                  {selectedLeaves && <strong className="text-foreground">{selectedLeaves.join(' · ')}</strong>}
                  {selectedFriday && !selectedDays && fridayOutcome(selectedFriday) && <strong className="text-foreground">{fridayLabel(t, selectedFriday)}</strong>}
                  <dl className="flex items-baseline gap-2 text-foreground">
                    <dt>{t('attendance.hours.day')}</dt>
                    <dd className="font-bold"><bdi dir="ltr" className="tabular-nums">{durationText(dayTotal)}</bdi></dd>
                  </dl>
                </div>
              ) : t('attendance.tab.selectDay')}
            </div>
          </>
        )}
      </section>

      {selectedPapers && <LeaveDayPapers key={`${selected}:${selectedPapers.join()}`} leaveIds={selectedPapers} />}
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

      {selectedSighting && (
        <DeviceDay
          day={selectedSighting}
          exit={selectedExit}
          unrostered={!selectedDays && !selectedExit && !selectedLeaves && !(selectedFriday && fridayOutcome(selectedFriday)) && query.isSuccess && selected !== checkingBoundary}
        />
      )}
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

interface QuickShift {
  day: EmployeeAttendanceDay
  state: RowState
  label: string
  firstIn: string
  finalOut: string
  early?: string
  total: string
  live: boolean
}

/** Read the cell's existing facts on demand, without selecting it or requesting more data. */
function DayQuickView({ date, details, total, status, holiday, leaves, seen, exit }: {
  date: string
  details: readonly QuickShift[]
  total: string
  status: string
  holiday: string | null
  leaves?: string[]
  seen?: EmployeeAttendanceHistoryDay
  exit?: OvernightExit
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const heading = new Date(date).toLocaleDateString(i18n.language, {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC', numberingSystem: 'latn',
  })
  return (
    <div className="divide-y divide-hairline leading-relaxed wrap-anywhere">
      <div className="bg-surface-tinted px-3.5 py-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
          <strong className="text-sm text-primary">{heading}</strong>
          {details.length > 1 && total !== '—' && (
            <span>{t('attendance.hours.day')} <bdi dir="ltr" className="font-bold tabular-nums">{total}</bdi></span>
          )}
        </div>
        {!details.length && <span>{status}</span>}
        {holiday && holiday !== status && <div>{holiday}</div>}
        {leaves?.map((label) => <div key={label} className="font-semibold">{label}</div>)}
      </div>
      {details.map(({ day, state, label, firstIn, finalOut, early, total: hours, live }) => (
        <div key={day.case_id ?? day.shift_code} className="grid gap-1 px-3.5 py-2.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <strong className="text-sm">{t(`attendance.shift.${day.shift_code}`, day.shift_code ?? '')}</strong>
            <span className="inline-flex items-center gap-1.5">
              <AttendanceStatusDot state={state} />{label}
              {state === 'late' && <span>{t('attendance.pastGrace', { minutes: minutesPastGrace(day) })}</span>}
            </span>
          </div>
          {day.scheduled_start_at && day.scheduled_end_at && (
            <div className="text-muted-foreground">
              {t('attendance.tab.schedule')}{' '}
              <bdi dir="ltr" className="tabular-nums">{siteTime(day.scheduled_start_at)} – {siteTime(day.scheduled_end_at)}</bdi>
            </div>
          )}
          <dl className="grid grid-cols-3 gap-2 pt-1">
            <TimeReading label={t('attendance.tab.in')} value={firstIn} />
            <TimeReading label={t('attendance.tab.out')} value={finalOut} early={early} />
            <TimeReading label={t('attendance.hours.total')} value={hours} live={live ? t('attendance.hours.live') : undefined} />
          </dl>
        </div>
      ))}
      {exit && (
        <div className="flex flex-wrap justify-between gap-x-2 px-3.5 py-2">
          <strong>{exit.label}</strong>
          <span>{t('attendance.tab.out')} <bdi dir="ltr" className="font-semibold tabular-nums">{exit.time}</bdi></span>
        </div>
      )}
      {seen && (
        <div className="grid gap-1 px-3.5 py-2.5">
          <div className="flex items-center gap-1.5 text-muted-foreground">
            <Fingerprint aria-hidden className="size-3.5" />
            {t('attendance.tab.fromDevice')} · {seen.punch_count}
          </div>
          <div className="flex flex-wrap gap-x-3 font-semibold tabular-nums">
            {seen.punches?.length ? seen.punches.map((punch, index) => (
              <bdi key={index} dir="ltr">{scanTime.format(parseInstant(punch.occurred_at)!)}</bdi>
            )) : (
              <bdi dir="ltr">{siteTime(seen.first_seen_at)}{seen.punch_count > 1 && ` – ${siteTime(seen.last_seen_at)}`}</bdi>
            )}
          </div>
          {seen.devices?.length ? <span className="text-muted-foreground">{seen.devices.join(' · ')}</span> : null}
        </div>
      )}
    </div>
  )
}

/** Calendar-day evidence, including scans no shift claimed. Never pair these into hours. */
function DeviceDay({ day, unrostered, exit }: {
  day: EmployeeAttendanceHistoryDay
  unrostered: boolean
  exit?: OvernightExit
}): React.JSX.Element {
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
          <li key={index} className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)] items-baseline gap-x-3 py-2 wrap-anywhere">
            <bdi dir="ltr" className="font-semibold tabular-nums">{scanTime.format(parseInstant(punch.occurred_at)!)}</bdi>
            <span>
              {t(`attendance.tab.${punch.direction === 'unknown' ? 'scan' : punch.direction}`)}
              {exit && parseInstant(punch.occurred_at) === exit.at && (
                <span className="block text-xs text-muted-foreground">
                  {punch.direction !== 'out' && `${t('attendance.tab.out')} · `}{exit.label}
                </span>
              )}
            </span>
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
  const segments = day.duty_segments
  const hours = segments?.length
    ? new Intl.NumberFormat(i18n.language, { numberingSystem: 'latn', maximumFractionDigits: 2 })
    : null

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
      {hours && segments && (
        <section className="mx-4 border-t border-hairline py-3 text-sm">
          <h4 className="font-semibold">{t('dutyLocations.cover.hoursByLocation')}</h4>
          <ul className="mt-2 space-y-2">
            {segments.map((part) => (
              <li key={part.starts_at} className="flex flex-wrap items-baseline gap-x-3">
                <bdi>{[unitLabel(part.duty_unit, t), part.duty_post].filter(Boolean).join(' · ') || t('dutyLocations.unassigned')}</bdi>
                <bdi dir="ltr" className="font-mono">{siteTime(part.starts_at)} – {siteTime(part.ends_at)}</bdi>
                <span className="text-muted-foreground">{t('dutyLocations.cover.hourCredit', {
                  scheduled: hours.format(part.scheduled_hours), credited: hours.format(part.credited_hours),
                })}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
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
