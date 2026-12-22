/** One filtered company register. Each line represents an assignment, not a person. */
import { Fragment, useContext, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { usePrintFilename } from '@/hooks/usePrintFilename'
import { AuthContext } from '@/lib/authContext'
import { UNASSIGNED } from '@/lib/dutyUnits'
import { pickEmployeeName } from '@/lib/employeeName'

import type { AttendanceFilter, AttendanceRow, StateInput } from './attendanceModel'
import {
  durationText,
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
import { attendancePrintFilename } from './printFilename'
import { attendanceStatusLabel, holidayLabel, leaveSubtypeLabel } from './attendanceStatusLabel'

interface Props {
  /** The rows on screen — what you filtered is what you print. */
  rows: readonly AttendanceRow[]
  now: Date
  operationalDate: string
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
function sections(rows: readonly AttendanceRow[], input: StateInput) {
  const groups = []
  let line = 0
  for (const [code, shiftRows] of splitByShift(rows)) {
    for (const [unit, posts] of groupByUnitAndPost(shiftRows)) {
      const entries = []
      for (const [post, people] of orderedPosts(posts, input)) {
        for (const row of orderByAttention(people, input)) {
          entries.push({ post, row, line: ++line })
        }
      }
      const stats = sectionStats(entries.map(({ row }) => row), input)
      groups.push({ unit, code, entries, stats })
    }
  }
  return groups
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
function sectionStats(rows: readonly AttendanceRow[], input: StateInput): SectionStats {
  const summary = postSummary(rows, input)
  let late = 0
  let absent = 0
  for (const row of rows) {
    const state = rowState(row, input)
    if (state === 'late') late += 1
    else if (state === 'absent') absent += 1
  }
  return {
    exceptions: summary.exceptions,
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
  now,
  operationalDate,
  shiftCode,
  search,
  filter,
  company,
  totalRows,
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
  usePrintFilename(attendancePrintFilename({ rows, operationalDate, shiftCode }))
  const input: StateInput = { now, graceMinutes }
  const list = sections(rows, input)

  // The G-number, not the name: it is what a query about this printout is filed
  // under, it is unambiguous between two men who share a name, and it costs the
  // footer a fifth of the width a four-part Arabic name does.
  const operator = user?.employee_id ?? null

  // The link back to the screen this paper came from, filters included, so the
  // printout can be reproduced rather than argued about.
  const params = new URLSearchParams({ date: operationalDate })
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
      values={{ company: company === UNASSIGNED ? t('dutyLocations.unassigned') : company ?? t('leaves.report.allCompanies') }}
      components={[<bdi dir="auto" key="company" />]}
    />,
  ]
  if (shiftCode) clauses.push(t(`attendance.shift.${shiftCode}`, shiftCode))
  if (searchTerm) {
    clauses.push(
      <Trans
        i18nKey="attendance.print.searchDeclaration"
        values={{ term: searchTerm }}
        components={[<bdi dir="auto" key="search" />]}
      />,
    )
  }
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
    </>
  )

  const fullDate = new Intl.DateTimeFormat(i18n.language.startsWith('ar') ? 'ar-AE' : 'en-GB', {
    dateStyle: 'full', timeZone: 'UTC', numberingSystem: 'latn',
  }).format(new Date(operationalDate))
  const header = (assigned: number, exceptions: number) => (
    <>
      <div className="company-mast" dir="ltr">
        <img src="/brand/protect-logo.png" alt="PROTECT" width={556} height={726} />
        <div dir={i18n.dir()} className="text-center">
          <h2>{t('attendance.print.title')}</h2>
          <time dateTime={operationalDate}>{fullDate}</time>
        </div>
        <dl dir={i18n.dir()}>
          <div><dt>{t('attendance.print.assigned')}</dt><dd>{assigned}</dd></div>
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

  // Each shift has its own repeating table head. A detached continuation page
  // still identifies the company and the start date of the shift.
  return (
    <div className="print-attendance hidden bg-white text-black print:block" dir={i18n.dir()}>
      {list.length === 0 && <>{header(0, 0)}<p className="py-4">{t('attendance.print.empty')}</p>{footer}</>}
      {list.map(({ unit, code, entries, stats }) => {
        const first = entries[0]!.row
        return (
          <table key={JSON.stringify([unit, code])} className="company-register" data-shift={code}>
            <colgroup>
              {columns.map(([key, width]) => <col key={key} style={{ width }} />)}
            </colgroup>
            <thead>
              <tr><td colSpan={columns.length}>{header(entries.length, stats.exceptions)}</td></tr>
              <tr>
                <td colSpan={columns.length}>
                  <div className="company-shift">
                    <b data-testid="attendance-print-unit" className="isolate-bidi">{unit}</b>
                    <span>{t(`attendance.shift.${code}`, code)}</span>
                    <bdi dir="ltr" data-testid="attendance-print-window">
                      {siteTime(first.scheduled_start_at)} – {siteTime(first.scheduled_end_at)}
                    </bdi>
                    <Stats stats={stats} />
                  </div>
                </td>
              </tr>
              <tr>
                {columns.map(([key]) => <th key={key} scope="col">{t(`attendance.print.${key}`)}</th>)}
              </tr>
            </thead>
            <tbody>
              {entries.map(({ row, post, line }) => (
                <RosterRow key={line} line={line} row={row} post={post} input={input} />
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
const columns = [
  ['colLine', '9mm'], ['colName', 'auto'], ['colId', '23mm'], ['colPost', '45mm'],
  ['colIn', '22mm'], ['colOut', '43mm'], ['colTotal', '23mm'], ['colLate', '20mm'], ['colState', '40mm'],
] as const

function Stats({ stats }: { stats: SectionStats }): React.JSX.Element {
  const { t } = useTranslation()
  const cells: ReadonlyArray<readonly [string, number]> = [
    [t('attendance.print.due'), stats.due],
    [t('attendance.print.seen'), stats.seen],
    [t('attendance.print.late'), stats.late],
    [t('attendance.print.absent'), stats.absent],
    [t('attendance.print.unpaired'), stats.unpaired],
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

function RosterRow({ line, row, post, input }: {
  line: number
  row: AttendanceRow
  post: string
  input: StateInput
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const state = rowState(row, input)
  const name = pickEmployeeName({ name_en: row.name_en, name_ar: row.name_ar ?? null }, i18n.language)
  const past = state === 'late' ? minutesPastGrace(row, input) : 0
  const early = outAt(row) ? row.early_exit_minutes ?? 0 : 0
  // Generic subtypes need the full verdict: “Other” alone does not say leave.
  const label = row.leave_label?.trim()
  const leaveLabel = label === 'Unknown' ? null : label
  const leave = state === 'leave' && leaveLabel && leaveLabel !== 'Others' && leaveLabel !== 'National Service'
    && !row.corrected && !row.holiday_name ? leaveSubtypeLabel(t, leaveLabel) : null
  const status = leave ?? attendanceStatusLabel(t, state, {
    leaveLabel, reasonCode: row.reason_code, corrected: row.corrected,
    holiday: holidayLabel(t, i18n.language, row.holiday_name),
  })
  return (
    <tr data-testid="attendance-print-person" data-state={state}>
      <td>{line}</td>
      <td><bdi dir="auto">{name}</bdi></td>
      <td><bdi dir="ltr">{row.employee_id}</bdi></td>
      <td className="isolate-bidi">{post}</td>
      <td><bdi dir="ltr">{siteTime(inAt(row))}</bdi></td>
      <td className={early > 0 ? 'early' : undefined}>
        <AttendanceOutTime row={row} dated />
        {early > 0 && <small className="block">{t('attendance.hours.early', { minutes: early })}</small>}
      </td>
      <td><PrintedTotal row={row} now={input.now} /></td>
      <td>{past > 0 && <bdi dir="ltr">+{past}</bdi>}</td>
      <td>
        {status}
        {state === 'late' && isUnpaired(row, input) && ` · ${t('attendance.print.unpaired')}`}
      </td>
    </tr>
  )
}

function PrintedTotal({ row, now }: { row: AttendanceRow; now: Date }): React.JSX.Element {
  const { t } = useTranslation()
  const { minutes, live } = workedTime(row, now)
  return (
    <span className="tabular-nums">
      <bdi dir="ltr" className="font-bold">{durationText(minutes)}</bdi>
      {live && <span className="text-[8pt] text-muted-foreground">{' '}{t('attendance.hours.live')}</span>}
    </span>
  )
}