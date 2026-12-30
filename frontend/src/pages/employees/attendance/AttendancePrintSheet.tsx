/** One filtered company register. Each line represents an assignment, not a person. */
import {
  Baby, BriefcaseBusiness, CalendarCheck, CalendarDays, Check, CircleX, Clock, Cross, FilePenLine,
  Fingerprint, Heart, GraduationCap, Hourglass, Landmark, LogOut, MoonStar, Radio, Shield, Siren, Sun, Timer, Wallet,
} from 'lucide-react'
import { Fragment, useContext, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { usePrintFilename } from '@/hooks/usePrintFilename'
import { AuthContext } from '@/lib/authContext'
import { isTrainingLabel } from '@/lib/training'
import { UNASSIGNED, unitLabel } from '@/lib/dutyUnits'
import { pickEmployeeName } from '@/lib/employeeName'
import { StatsPeriodLabel } from '@/pages/employees/companyStats/PeriodSummary'
import { classifyLeaveType } from '@/pages/leaves/report/kinds'
import type { CompanyStats } from '@/lib/api'

import type { AttendanceFilter, AttendanceRow, RowState, StateInput } from './attendanceModel'
import {
  durationText,
  graceFor,
  groupByUnitAndPost,
  inAt,
  isUnpaired,
  minutesPastGrace,
  orderByAttention,
  outAt,
  postSummary,
  rowState,
  siteTime,
  splitByShift,
  workedTime,
  writeAttendanceFilter,
} from './attendanceModel'
import { AttendanceOutTime } from './AttendanceOutTime'
import { registerDate } from './attendancePeriod'
import { attendancePrintFilename } from './printFilename'
import { attendanceStatusLabel, holidayLabel } from './attendanceStatusLabel'

interface Props {
  /** The rows on screen — what you filtered is what you print. */
  rows: readonly AttendanceRow[]
  /** Day-wide cases counted by the on-screen review summary. */
  decisionIds?: ReadonlySet<number>
  now: Date
  operationalDate: string
  /** A register over closed days: rows carry their own `operational_date`. */
  period?: CompanyStats['period']
  /** Active shift chip, declared on the sheet so a filtered register says so. */
  shiftCode: string | null
  /** Active search term, declared for the same reason. */
  search: string
  filter: AttendanceFilter
  company: string | null
  /** Whole loaded day, before either scope or attendance filters. */
  totalRows: number
  graceMinutes?: number
}

/** One section of the register: a single shift worked by a single unit. */
function sections(rows: readonly AttendanceRow[], input: StateInput, decisionIds?: ReadonlySet<number>) {
  const groups: { unit: string; code: string; entries: { post: string; row: AttendanceRow; line: number }[]; stats: SectionStats }[] = []
  let line = 0
  for (const [code, shiftRows] of splitByShift(rows)) {
    for (const [unit, posts] of groupByUnitAndPost(shiftRows)) {
      const entries = []
      for (const [post, people] of orderedPosts(posts, input)) {
        for (const row of orderByAttention(people, input)) {
          entries.push({ post, row, line: ++line })
        }
      }
      const stats = sectionStats(entries.map(({ row }) => row), input, decisionIds)
      groups.push({ unit, code, entries, stats })
    }
  }
  return groups
}

/** The Excel register's order (_STATE_ORDER in attendance_register_xlsx.py). */
const PERIOD_STATE_ORDER: readonly RowState[] = [
  'late', 'absent', 'unpaired', 'pending', 'verified', 'leave', 'national_service',
]

/** A period keeps each company together, by status then day, with one continuous line count. */
function periodSections(rows: readonly AttendanceRow[], input: StateInput): ReturnType<typeof sections> {
  let line = 0
  return [...groupByUnitAndPost(rows)].map(([unit, posts]) => {
    const rank = (row: AttendanceRow): number => PERIOD_STATE_ORDER.indexOf(rowState(row, input))
    const people = [...posts.values()].flat().sort((a, b) =>
      rank(a) - rank(b) || dayOf(a).localeCompare(dayOf(b)) || (a.scheduled_start_at ?? '').localeCompare(b.scheduled_start_at ?? ''))
    return {
      unit,
      code: '',
      entries: people.map((row) => ({ post: row.duty_post?.trim() || '—', row, line: ++line })),
      stats: sectionStats(people, input),
    }
  })
}

function dayOf(row: AttendanceRow & { operational_date?: string }): string {
  return row.operational_date ?? ''
}

interface SectionStats {
  exceptions: number
  due: number
  seen: number
  late: number
  absent: number
  unpaired: number
  leave: number
}

/**
 * Counted off the facts, not off one collapsed verdict: a person who arrived
 * late and never punched out is one late arrival AND one missing pair, and the
 * register has to be able to say both. Same rule `RegisterView` applies.
 */
function sectionStats(rows: readonly AttendanceRow[], input: StateInput, decisionIds?: ReadonlySet<number>): SectionStats {
  const summary = postSummary(rows, input)
  let exceptions = 0
  let late = 0
  let absent = 0
  for (const row of rows) {
    const state = rowState(row, input)
    if (decisionIds?.has(row.case_id)) exceptions += 1
    if (state === 'late') late += 1
    else if (state === 'absent') absent += 1
  }
  return {
    exceptions: decisionIds ? exceptions : summary.exceptions,
    due: summary.due,
    seen: summary.seen,
    leave: summary.leave,
    late,
    absent,
    unpaired: rows.filter((row) => isUnpaired(row, input)).length,
  }
}

/** Posts needing attention first, then by size: trouble before names. */
function orderedPosts(
  posts: Map<string, AttendanceRow[]>,
  input: StateInput,
): Array<[string, AttendanceRow[]]> {
  return [...posts.entries()].sort((a, b) => {
    const diff = postSummary(b[1], input).exceptions - postSummary(a[1], input).exceptions
    return diff !== 0 ? diff : b[1].length - a[1].length
  })
}

/**
 * The instant the paper was produced, re-read when the dialog opens.
 *
 * A value captured at mount would put the time the tab was opened on a sheet
 * printed hours later, and this page is a wall-mounted dashboard on some desks.
 * `beforeprint` fires before the dialog paints, so the stamp is honest.
 */
function usePrintedAt(language: string): string {
  const format = (): string =>
    new Intl.DateTimeFormat(language.startsWith('ar') ? 'ar-AE' : 'en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      numberingSystem: 'latn',
      hour12: false,
      timeZone: 'Asia/Dubai',
    }).format(new Date())

  const [stamp, setStamp] = useState(format)
  useEffect(() => {
    const restamp = (): void => setStamp(format())
    // Language changes the formatter, so re-stamp on mount of the new locale too.
    restamp()
    window.addEventListener('beforeprint', restamp)
    return () => window.removeEventListener('beforeprint', restamp)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language])
  return stamp
}

export function AttendancePrintSheet({
  rows,
  decisionIds,
  now,
  operationalDate,
  shiftCode,
  search,
  filter,
  company,
  totalRows,
  period,
  graceMinutes,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  // `useAuth` THROWS without a provider, and the operator is one optional line
  // in the footer — hard-requiring the provider would make the whole register
  // unmountable for a courtesy field. Read the context directly and let the
  // line disappear when nobody is signed in.
  const auth = useContext(AuthContext)
  const user = auth?.user ?? null
  const printedAt = usePrintedAt(i18n.language)
  usePrintFilename(attendancePrintFilename({ rows, operationalDate, shiftCode, period }))
  const input: StateInput = { now, graceMinutes }
  const list = period ? periodSections(rows, input) : sections(rows, input, decisionIds)
  const columns = period ? PERIOD_COLUMNS : DAY_COLUMNS

  // The G-number, not the name: it is what a query about this printout is filed
  // under, it is unambiguous between two men who share a name, and it costs the
  // footer a fifth of the width a four-part Arabic name does.
  const operator = user?.employee_id ?? null

  // The link back to the screen this paper came from, filters included, so the
  // printout can be reproduced rather than argued about.
  const params = new URLSearchParams(period
    ? { period: 'custom', from: period.from_date, to: period.to_date }
    : { date: operationalDate })
  if (shiftCode) params.set('shift', shiftCode)
  if (company) params.set('company', company)
  const printLink = `${window.location.origin}/employees/attendance?${writeAttendanceFilter(params, filter).toString()}`

  // A filtered register must never look like the whole day.
  const tiers: string[] = []
  if (filter.who) tiers.push(t('attendance.print.whoFilter', { who: t(`attendance.onSiteNow.${filter.who}`) }))
  if (filter.states.length > 0) {
    tiers.push(t('attendance.print.statesFilter', {
      states: filter.states.map((state) => attendanceStatusLabel(t, state)).join(i18n.language.startsWith('ar') ? '، ' : ', '),
    }))
  }
  if (filter.corrected) tiers.push(t('attendance.state.corrected'))
  const searchTerm = search.trim()
  const partialScope = company || shiftCode || searchTerm || rows.length < totalRows
  const clauses: React.ReactNode[] = [
    tiers.length > 0
      ? t('attendance.print.filtered', { filter: tiers.join(' · ') })
      : t(partialScope ? 'attendance.print.filteredLabel' : 'attendance.print.allRows'),
    <Trans
      key="company"
      i18nKey="attendance.print.companyFilter"
      values={{ company: company === UNASSIGNED ? t('dutyLocations.unassigned') : unitLabel(company, t) || t('leaves.report.allCompanies') }}
      components={[<bdi dir="auto" key="company" />]}
    />,
  ]
  if (shiftCode) {
    clauses.push(shiftCode === 'office_day' ? t('attendance.print.officeHours') : t(`attendance.shift.${shiftCode}`, shiftCode))
  }
  if (searchTerm) {
    clauses.push(
      <Trans
        i18nKey="attendance.print.searchDeclaration"
        values={{ term: searchTerm }}
        components={[<bdi dir="auto" key="search" />]}
      />,
    )
  }
  const snapshotDate = new Intl.DateTimeFormat(i18n.language.startsWith('ar') ? 'ar-AE' : 'en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dubai', numberingSystem: 'latn',
  }).format(now)
  const filterNote = (
    <>
      {clauses.map((part, index) => <Fragment key={index}>{index > 0 && ' · '}{part}</Fragment>)}
      {' · '}
      <Trans
        i18nKey="attendance.print.rowsShown"
        count={totalRows}
        values={{ shown: rows.length, total: totalRows }}
        components={[
          <bdi dir="ltr" key="shown" className="font-mono tabular-nums" />,
          <bdi dir="ltr" key="total" className="font-mono tabular-nums" />,
        ]}
      />
      {' · '}
      <Trans
        i18nKey="attendance.print.asOf"
        values={{ time: siteTime(now.toISOString()) }}
        components={[<bdi dir="ltr" key="as-of" className="font-mono tabular-nums" />]}
      />
      {' · '}<time dateTime={now.toISOString()}>{snapshotDate}</time>
    </>
  )

  const fullDate = new Intl.DateTimeFormat(i18n.language.startsWith('ar') ? 'ar-AE' : 'en-GB', {
    dateStyle: 'full', timeZone: 'UTC', numberingSystem: 'latn',
  }).format(new Date(operationalDate))
  const header = (assigned: number, exceptions: number, code: string | null) => (
    <>
      <div className="company-mast" dir="ltr">
        <img src="/brand/protect-logo.png" alt="PROTECT" width={556} height={726} />
        <div dir={i18n.dir()} className="text-center">
          <h2>{t('attendance.print.title')}</h2>
          {period ? <time><StatsPeriodLabel period={period} /></time> : <time dateTime={operationalDate}>{fullDate}</time>}
        </div>
        <dl dir={i18n.dir()}>
          <div><dt>{t(period || code === 'office_day' || code === 'friday_duty' ? 'attendance.print.officeAssigned' : 'attendance.print.assigned')}</dt><dd>{assigned}</dd></div>
          <div><dt>{t('attendance.print.exceptions')}</dt><dd>{exceptions}</dd></div>
        </dl>
      </div>
      <div aria-hidden className="company-rule" />
    </>
  )
  const footer = (
    <div className="company-foot">
      <p data-testid="attendance-print-declaration">{filterNote}</p>
      <div className="flex flex-wrap items-baseline gap-x-4">
        <a href={printLink}>{t('attendance.print.source')}</a>
        <span>{t('attendance.print.printed')} <bdi dir={i18n.dir()} data-testid="attendance-print-stamp">{printedAt}</bdi></span>
        {operator && <span>{t('attendance.print.printedBy')} <bdi dir="ltr">{operator}</bdi></span>}
        <b className="ms-auto">{t('attendance.print.lineCount', { count: rows.length })}</b>
      </div>
    </div>
  )

  if (period && list.length > 0) {
    // One continuous list: a company with two rows does not take a page of its own.
    return (
      <div className="print-attendance hidden bg-white text-black print:block" dir={i18n.dir()}>
        <table className="company-register">
          <colgroup>
            {columns.map(([key, width]) => <col key={key} style={{ width }} />)}
          </colgroup>
          <thead>
            <tr><td colSpan={columns.length}>{header(rows.length, list.reduce((sum, { stats }) => sum + stats.exceptions, 0), null)}</td></tr>
            <tr>
              {columns.map(([key]) => <th key={key} data-col={key} scope="col">{t(`attendance.print.${key}`)}</th>)}
            </tr>
          </thead>
          {list.map(({ unit, entries, stats }) => (
            <tbody key={unit}>
              <tr className="company-band">
                <td colSpan={columns.length}>
                  <div className="company-shift">
                    <b data-testid="attendance-print-unit" className="isolate-bidi">{unitLabel(unit, t)}</b>
                    <Stats stats={stats} />
                  </div>
                </td>
              </tr>
              {entries.map(({ row, post, line }, index) => (
                <RosterRow
                  key={line}
                  line={line}
                  row={row}
                  post={post}
                  input={input}
                  dated
                  startsGroup={index > 0 && rowState(row, input) !== rowState(entries[index - 1]!.row, input)}
                />
              ))}
            </tbody>
          ))}
          <tfoot><tr><td colSpan={columns.length}>{footer}</td></tr></tfoot>
        </table>
      </div>
    )
  }

  // Each shift has its own repeating table head. A detached continuation page
  // still identifies the company and the start date of the shift.
  return (
    <div className="print-attendance hidden bg-white text-black print:block" dir={i18n.dir()}>
      {list.length === 0 && <>{header(0, 0, shiftCode)}<p className="py-4">{t('attendance.print.empty')}</p>{footer}</>}
      {list.map(({ unit, code, entries, stats }) => {
        const first = entries[0]!.row
        return (
          <table key={JSON.stringify([unit, code])} className="company-register">
            <colgroup>
              {columns.map(([key, width]) => <col key={key} style={{ width }} />)}
            </colgroup>
            <thead>
              <tr><td colSpan={columns.length}>{header(entries.length, stats.exceptions, code)}</td></tr>
              <tr>
                <td colSpan={columns.length}>
                  <div className="company-shift" data-shift={code}>
                    <b data-testid="attendance-print-unit" className="isolate-bidi">{unitLabel(unit, t)}</b>
                    {code !== 'office_day' && <span>{t(`attendance.shift.${code}`, code)}</span>}
                    <bdi dir="ltr" data-testid="attendance-print-window">
                      {siteTime(first.scheduled_start_at)} – {siteTime(first.scheduled_end_at)}
                    </bdi>
                    <Stats stats={stats} />
                  </div>
                </td>
              </tr>
              <tr>
                {columns.map(([key]) => <th key={key} data-col={key} scope="col">{t(`attendance.print.${key}`)}</th>)}
              </tr>
            </thead>
            <tbody>
              {entries.map(({ row, post, line }) => (
                <RosterRow key={line} line={line} row={row} post={post} input={input} dated={false} />
              ))}
            </tbody>
            <tfoot><tr><td colSpan={columns.length}>{footer}</td></tr></tfoot>
          </table>
        )
      })}
    </div>
  )
}

// A4 landscape minus 10 mm at each edge. Leave the remaining width for names.
const DAY_COLUMNS = [
  ['colLine', '9mm'], ['colName', 'auto'], ['colId', '23mm'], ['colPost', '43mm'],
  ['colIn', '22mm'], ['colOut', '40mm'], ['colTotal', '23mm'], ['colLate', '20mm'], ['colState', '45mm'],
] as const
const PERIOD_COLUMNS = [
  ['colLine', '9mm'], ['colDate', '37mm'], ['colShift', '18mm'], ['colName', 'auto'], ['colId', '20mm'], ['colPost', '32mm'],
  ['colIn', '14mm'], ['colOut', '18mm'], ['colTotal', '16mm'], ['colLate', '20mm'], ['colState', '36mm'],
] as const

function Stats({ stats }: { stats: SectionStats }): React.JSX.Element {
  const { t } = useTranslation()
  const cells: ReadonlyArray<readonly [string, number]> = [
    [t('attendance.print.due'), stats.due],
    [t('attendance.print.seen'), stats.seen],
    [t('attendance.print.late'), stats.late],
    [t('attendance.print.absent'), stats.absent],
    [t('attendance.state.unpaired'), stats.unpaired],
    [t('attendance.print.leave'), stats.leave],
  ]
  return (
    <dl className="company-stats">
      {cells.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

// Paper uses both text and a distinct silhouette, including on monochrome copies.
const statusIcons = {
  verified: Check, absent: CircleX, late: Clock, early: LogOut, unpaired: Fingerprint,
  pending: Hourglass, national_service: Shield, leave: CalendarDays, corrected: FilePenLine, live: Radio,
  workedLeave: CalendarCheck, training: GraduationCap,
  'Annual Leave': Sun, 'Sick Leave': Cross, 'Administrative Leave': Landmark,
  'Duty Leave': BriefcaseBusiness, 'Emergency Leave': Siren, 'Hajj Leave': MoonStar,
  'Compassionate Leave': Heart, 'Maternity Leave': Baby, 'Unpaid Leave': Wallet,
  'Leave Permit': Timer,
}

function printLeave(row: AttendanceRow) {
  const label = row.leave_label?.trim()
  if (label?.toLowerCase() === 'maternity leave') return 'Maternity Leave'
  if (label?.toLowerCase() === 'unpaid leave') return 'Unpaid Leave'
  const kind = label && classifyLeaveType(label)
  if (kind && kind !== 'Others') return kind
  // The evaluation can retain its class after the original label is unavailable.
  switch (row.leave_kind) {
    case 'sick': return 'Sick Leave'
    case 'annual': return 'Annual Leave'
    case 'duty': return 'Duty Leave'
    case 'national_service': return 'National Service'
    default: return null
  }
}

function RosterRow({ line, row, post, input, dated, startsGroup = false }: {
  line: number
  row: AttendanceRow
  post: string
  input: StateInput
  dated: boolean
  /** The first row of a new status inside its company. */
  startsGroup?: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const state = rowState(row, input)
  const name = pickEmployeeName({ name_en: row.name_en, name_ar: row.name_ar ?? null }, i18n.language)
  const past = state === 'late' ? minutesPastGrace(row, input) : 0
  const early = outAt(row) ? row.early_exit_minutes ?? 0 : 0
  const total = workedTime(row, input.now)
  const unpaired = state === 'unpaired' || (state === 'late' && isUnpaired(row, input))
  const workedLeave = state !== 'leave' && state !== 'national_service' && row.reason_code === 'PUNCH_ON_DAY_OFF' && !!row.leave_label
  const leave = state === 'leave' || workedLeave ? printLeave(row) : null
  const holiday = holidayLabel(t, i18n.language, row.holiday_name)
  let mark: keyof typeof statusIcons = state
  const course = isTrainingLabel(row.leave_label ?? '') ? row.leave_label : null
  let status: string
  if (state === 'leave' && row.leave_kind === 'training') {
    mark = 'training'
    status = attendanceStatusLabel(t, state, { leaveLabel: row.leave_label ?? 'Training Course' })
  } else if (state === 'leave' && leave) {
    mark = leave === 'National Service' ? 'national_service' : leave
    status = t(`leaves.type.${leave}`)
  } else if (state === 'verified' && !workedLeave && early > 0) {
    mark = 'early'
    status = t('attendance.review.reasons.early_exit')
  } else if (state === 'verified' && !workedLeave && total.live) {
    mark = 'live'
    status = t('attendance.state.onSite')
  } else {
    if (state === 'verified' && workedLeave) mark = 'workedLeave'
    else if (state === 'verified' && row.corrected) mark = 'corrected'
    status = attendanceStatusLabel(t, state, { leaveLabel: leave ?? course, reasonCode: row.reason_code })
  }
  const Icon = statusIcons[mark]
  return (
    <tr data-testid="attendance-print-person" data-mark={mark} className={startsGroup ? 'status-start' : undefined}>
      <td data-col="colLine">{line}</td>
      {dated && <td data-col="colDate">{registerDate(dayOf(row), i18n.language)}</td>}
      {dated && <td data-col="colShift" data-shift={row.shift_code ?? undefined}>{t(`attendance.shift.${row.shift_code}`, row.shift_code ?? '—')}</td>}
      <td data-col="colName"><bdi dir="auto">{name}</bdi></td>
      <td data-col="colId"><bdi dir="ltr">{row.employee_id}</bdi></td>
      <td data-col="colPost" className="isolate-bidi">{post}</td>
      <td data-col="colIn" data-mark={unpaired && !inAt(row) ? 'unpaired' : undefined}><bdi dir="ltr">{siteTime(inAt(row))}</bdi></td>
      <td data-col="colOut" data-mark={early > 0 ? 'early' : unpaired && !outAt(row) ? 'unpaired' : undefined}>
        <AttendanceOutTime row={row} dated />
        {early > 0 && <small className="block">{t('attendance.hours.early', { minutes: early })}</small>}
      </td>
      <td data-col="colTotal">
        <bdi dir="ltr">{durationText(total.minutes)}</bdi>
        {total.live && <small> {t('attendance.hours.live')}</small>}
      </td>
      <td data-col="colLate" data-mark={past > 0 ? 'late' : undefined}>
        {past > 0 && (
          <>
            <bdi dir="ltr">+{past}</bdi>
            <small className="block">{t('attendance.tab.grace', { minutes: graceFor(row, input.graceMinutes) })}</small>
          </>
        )}
      </td>
      <td data-col="colState">
        <div className="company-verdict">
          <Icon aria-hidden size={15} strokeWidth={2.4} />
          <span>
            {status}
            {workedLeave && !leave && !course && ` · ${t('attendance.state.leave')}`}
            {state === 'late' && unpaired && ` · ${t('attendance.state.unpaired')}`}
            {row.corrected && ` · ${t('attendance.state.corrected')}`}
            {holiday && ` · ${holiday}`}
          </span>
        </div>
      </td>
    </tr>
  )
}