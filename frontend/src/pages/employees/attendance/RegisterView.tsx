/**
 * RegisterView — the duty register (design 10).
 *
 * Reading order is engineered: a post whose people need attention gets a red
 * rule under its heading and floats to the top of its unit, and inside a post the
 * exceptions come first. Verified rows stay muted so they never compete.
 */

import { Clock3 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { pickEmployeeName } from '@/lib/employeeName'

import { AttendanceOutTime } from './AttendanceOutTime'
import { CorrectAttendanceButton, ReviewAttendanceButton } from './AttendanceCorrectionEntry'
import type { AttendanceRow, StateInput } from './attendanceModel'
import {
  durationText,
  groupByUnitAndPost,
  inAt,
  isExcused,
  isOnSiteNow,
  isUnpaired,
  minutesPastGrace,
  needsDecision,
  orderByAttention,
  outAt,
  postSummary,
  rowState,
  siteTime,
  splitByShift,
  workedTime,
} from './attendanceModel'
import { AttendanceStatusDot } from './AttendanceStatusDot'
import { attendanceStatusLabel, holidayLabel } from './attendanceStatusLabel'

interface Props {
  rows: readonly AttendanceRow[]
  operationalDate: string
  now: Date
  graceMinutes?: number
  freshThrough?: string | null
  onOpenEmployee: (employeeId: string) => void
}

export function RegisterView({
  rows,
  operationalDate,
  now,
  graceMinutes,
  freshThrough,
  onOpenEmployee,
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const input = { now, graceMinutes }
  // Shift first: one company can work two windows on the same day.
  const sections = splitByShift(rows).flatMap(([shiftCode, shiftRows]) =>
    [...groupByUnitAndPost(shiftRows).entries()].map(
      ([unit, posts]) => ({ shiftCode, unit, posts }),
    ),
  )

  return (
    <div className="mt-3 grid gap-3">
      {sections.map(({ shiftCode: shift, unit, posts }) => {
        const unitRows = [...posts.values()].flat()
        // Posts needing attention first, then by size: the eye should land on
        // trouble before it reads a single name.
        const ordered = [...posts.entries()].sort((a, b) => {
          const diff = postSummary(b[1], input).exceptions - postSummary(a[1], input).exceptions
          return diff !== 0 ? diff : b[1].length - a[1].length
        })
        return (
          <RegisterSection
            key={`${unit}-${shift}`}
            rows={unitRows}
            groups={ordered.map(([post, rows]) => ({ key: post, label: post, operationalDate, rows }))}
            input={input}
            freshThrough={freshThrough}
            onOpenEmployee={onOpenEmployee}
            heading={
              <div>
                <h3 className="text-[0.95em] font-extrabold">
                  {t('attendance.register.masthead', {
                    shift: t(`attendance.shift.${shift}`, shift),
                    unit,
                  })}
                </h3>
                <div className="mt-0.5 text-[0.76em] text-muted-foreground">
                  {/* Isolated: an Arabic unit name directly before a clock range
                      is reordered by the bidi algorithm without this. */}
                  <span dir="rtl" className="isolate-bidi">
                    {unit}
                  </span>
                  {' · '}
                  <span>{t('attendance.register.schedule')} </span>
                  <bdi dir="ltr" className="font-mono">
                    {siteTime(unitRows[0]?.scheduled_start_at)} – {siteTime(unitRows[0]?.scheduled_end_at)}
                  </bdi>
                  {' · '}
                  {t('attendance.register.posts', { count: posts.size })}
                </div>
              </div>
            }
          />
        )
      })}
    </div>
  )
}

export interface RegisterGroup {
  key: string
  /** A post on one day, or a day of a period. */
  label: string
  operationalDate: string
  rows: readonly AttendanceRow[]
}

/** One company's block. The day register groups it by post, a period by day. */
export function RegisterSection({ rows: unitRows, groups, heading, input, freshThrough, onOpenEmployee, showDuty = false }: {
  rows: readonly AttendanceRow[]
  groups: readonly RegisterGroup[]
  heading: React.ReactNode
  input: StateInput
  freshThrough?: string | null
  onOpenEmployee: (employeeId: string) => void
  /** Name the shift and post on each row when the group heading does not. */
  showDuty?: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { now } = input
  const summary = postSummary(unitRows, input)
  const late = unitRows.filter((row) => rowState(row, input) === 'late').length
  const absent = unitRows.filter((row) => rowState(row, input) === 'absent').length
  const nationalService = unitRows.filter((row) => rowState(row, input) === 'national_service').length
  const leave = unitRows.filter((row) => {
    const state = rowState(row, input)
    return isExcused(state) && state !== 'national_service'
  }).length
  // Counted off the pairing fact, not off the state: a person who arrived
  // late and never punched out is one late arrival AND one missing pair,
  // and the register has to be able to say both.
  const unpaired = unitRows.filter((row) => isUnpaired(row, input)).length

  return (
    <section
      data-testid="attendance-register-unit"
      className="overflow-hidden rounded-2xl border border-hairline bg-surface"
    >
      <header className="flex flex-wrap items-end gap-3.5 border-b-2 border-primary px-4 py-3">
        {heading}
        <dl className="ms-auto flex flex-wrap gap-4 text-[0.72em] text-muted-foreground">
          <Stat label={t('attendance.register.assigned')} value={unitRows.length} />
          <Stat label={t('attendance.register.seen')} value={summary.seen} />
          <Stat label={t('attendance.register.late')} value={late} tone="text-warning" />
          <Stat label={t('attendance.register.absent')} value={absent} tone="text-accent" />
          <Stat
            label={t('attendance.register.unpaired')}
            value={unpaired}
            tone="text-destructive"
          />
          <Stat label={t('attendance.register.leave')} value={leave} tone="text-info" />
          <Stat label={t('attendance.register.nationalService')} value={nationalService} tone="text-smart" />
        </dl>
      </header>

      <div>
        {groups.map(({ key, label: post, operationalDate, rows: postRows }) => {
          const postStats = postSummary(postRows, input)
          return (
            <div
              key={key}
              data-testid="attendance-register-post"
              className="px-3 pb-3 pt-2.5 sm:px-4"
            >
              <div
                className={`mb-1.5 flex items-baseline gap-2 border-b pb-1.5 ${
                  postStats.exceptions > 0 ? 'border-accent' : 'border-border'
                }`}
              >
                {/* Production post names run long ("بوابة الورشة الشمالية"),
                  * so the name truncates and the count never does. */}
                <b className="min-w-0 flex-1 truncate text-[0.78em] font-extrabold">{post}</b>
                <span
                  className={`shrink-0 font-mono text-[0.72em] ${
                    postStats.exceptions > 0 ? 'font-bold text-accent' : 'text-muted-foreground'
                  }`}
                >
                  {postStats.seen}/{postStats.due}
                  {postStats.leave > 0 ? ` +${postStats.leave}` : ''}
                </span>
              </div>

              {orderByAttention(postRows, input).map((row) => {
                const state = rowState(row, input)
                const attention = needsDecision(state)
                const name = pickEmployeeName(
                  { name_en: row.name_en, name_ar: row.name_ar ?? null },
                  i18n.language,
                )
                const onSite = isOnSiteNow(row, input)
                const departure = outAt(row)
                const early = row.early_exit_minutes ?? 0
                const total = workedTime(row, now)
                const label = attendanceStatusLabel(t, state, {
                  onSite,
                  hasOut: departure !== null,
                  leaveLabel: row.leave_label,
                  reasonCode: row.reason_code,
                  holiday: holidayLabel(t, i18n.language, row.holiday_name),
                  corrected: row.corrected,
                })
                return (
                  <div
                    key={row.case_id}
                    data-testid="attendance-register-row"
                    className={`flex items-center gap-2 border-b border-hairline py-2 text-sm last:border-0 ${
                      attention ? 'font-semibold text-foreground' : 'text-muted-foreground'
                    }`}
                  >
                    <AttendanceStatusDot state={state} onSite={onSite} corrected={row.corrected} />
                    <div className="min-w-0 flex-1 md:grid md:grid-cols-[minmax(0,1fr)_minmax(16rem,38%)] md:items-center md:gap-3">
                      <div className="min-w-0 lg:grid lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] lg:items-center lg:gap-3">
                        <button
                          type="button"
                          data-attendance-correction-navigation=""
                          onClick={() => onOpenEmployee(row.employee_id)}
                          aria-label={t('attendance.register.openEmployee', { name, employeeId: row.employee_id })}
                          className="min-h-11 w-full rounded-sm text-start font-semibold text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring min-[641px]:min-h-7"
                        >
                          <span className="block [overflow-wrap:anywhere]">{name}</span>
                          <bdi dir="ltr" className="font-mono text-[0.86em] text-muted-foreground">{row.employee_id}</bdi>
                        </button>
                        <span className="block wrap-anywhere text-[0.9em] text-foreground">
                          {label}
                          {showDuty && (
                            <span className="block text-xs font-normal text-muted-foreground">
                              {t(`attendance.shift.${row.shift_code}`, row.shift_code ?? '—')} · <bdi dir="auto">{row.duty_post ?? '—'}</bdi>
                            </span>
                          )}
                        </span>
                      </div>
                      <dl className="mt-1 grid grid-cols-3 gap-x-1 text-xs md:mt-0 md:text-sm">
                        <div>
                          <dt className="text-muted-foreground">{t('attendance.register.in')}</dt>
                          <dd className="text-foreground">
                            <bdi dir="ltr" className="font-mono tabular-nums">{siteTime(inAt(row))}</bdi>
                            {state === 'late' && (
                              <span className="block text-warning">
                                {t('attendance.register.pastGrace', { minutes: minutesPastGrace(row, input) })}
                              </span>
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">{t('attendance.register.out')}</dt>
                          <dd className="text-foreground">
                            <AttendanceOutTime row={row} />
                            {departure && early > 0 && (
                              <span className="block text-warning">{t('attendance.hours.early', { minutes: early })}</span>
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-muted-foreground">{t('attendance.hours.total')}</dt>
                          <dd className="text-foreground">
                            <bdi dir="ltr" className="font-mono font-semibold tabular-nums">{durationText(total.minutes)}</bdi>
                            {total.live && <span className="text-muted-foreground">{' '}{t('attendance.hours.live')}</span>}
                          </dd>
                        </div>
                      </dl>
                    </div>
                    <div className="flex shrink-0 flex-col items-end sm:w-32 sm:flex-row sm:items-center sm:justify-end sm:gap-1">
                      <ReviewAttendanceButton row={row} name={name} />
                      <CorrectAttendanceButton target={{
                        caseId: row.case_id,
                        employeeId: row.employee_id,
                        employeeName: name,
                        operationalDate,
                        shiftCode: row.shift_code,
                      }} className="pointer-coarse:h-11 pointer-coarse:w-11" />
                    </div>
                  </div>
                )
              })}
            </div>
          )
        })}
      </div>

      <footer className="flex flex-wrap items-center gap-2 border-t border-hairline px-4 py-2 text-[0.7em] text-muted-foreground">
        <Clock3 aria-hidden className="h-3.5 w-3.5 shrink-0" />
        <span className="isolate-bidi">
          {freshThrough
            ? t('attendance.register.source', { through: siteTime(freshThrough) })
            : t('attendance.register.sourceUnknown')}
        </span>
      </footer>
    </section>
  )
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string
  value: number
  tone?: string
}): React.JSX.Element {
  return (
    <div className="text-end">
      <dd className={`font-mono text-[1.35em] text-foreground ${tone ?? ''}`}>{value}</dd>
      <dt>{label}</dt>
    </div>
  )
}

