/** One filtered company register. Each line represents an assignment, not a person. */
import { Fragment, useContext, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'

import { usePrintFilename } from '@/hooks/usePrintFilename'
import { AuthContext } from '@/lib/authContext'
import { UNASSIGNED } from '@/lib/dutyUnits'
import { pickEmployeeName } from '@/lib/employeeName'

import type { AttendanceFilter, AttendanceRow, RowState, StateInput } from './attendanceModel'
import {
  durationText,
  groupByUnitAndPost,
  inAt,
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
  writeAttendanceFilter,
} from './attendanceModel'
import { AttendanceOutTime } from './AttendanceOutTime'
import { attendancePrintFilename } from './printFilename'
import { attendanceStatusLabel, holidayLabel } from './attendanceStatusLabel'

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
interface Section {
  shiftCode: string
  unit: string
  posts: Map<string, AttendanceRow[]>
}

const TONE: Record<RowState, string> = {
  verified: 'text-success',
  late: 'text-warning',
  unpaired: 'text-destructive',
  absent: 'text-accent',
  leave: 'text-info',
  national_service: 'text-smart',
  pending: 'text-muted-foreground',
}

const LEGEND_ORDER: readonly RowState[] = [
  'verified',
  'late',
  'unpaired',
  'absent',
  'leave',
  'national_service',
]

function sections(rows: readonly AttendanceRow[]): Section[] {
  return splitByShift(rows).flatMap(([shiftCode, shiftRows]) =>
    [...groupByUnitAndPost(shiftRows).entries()].map(([unit, posts]) => ({
      shiftCode,
      unit,
      posts,
    })),
  )
}

interface SectionStats {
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
  const list = sections(rows)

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

  return (
    <div className="print-attendance hidden bg-white text-black leading-[1.35] print:block" dir={i18n.dir()}>
      <Roster list={list} input={input} operationalDate={operationalDate} filterNote={filterNote}
        printLink={printLink} printedAt={printedAt} operator={operator} />
    </div>
  )
}

function Masthead({ date, assigned, exceptions, filterNote }: {
  date: string
  assigned: number
  exceptions: number
  filterNote: React.ReactNode
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const dir = i18n.dir()
  return (
    <>
      <div className="company-mast" dir="ltr">
        <img src="/brand/protect-logo.png" alt="PROTECT" width={556} height={726} />
        <h2 dir={dir}>{t('attendance.print.title')}</h2>
        <dl dir={dir}>
          <div><dt>{t('attendance.print.date')}</dt><dd><bdi dir="ltr">{date}</bdi></dd></div>
          <div><dt>{t('attendance.print.assigned')}</dt><dd>{assigned}</dd></div>
          <div><dt>{t('attendance.print.exceptions')}</dt><dd>{exceptions}</dd></div>
        </dl>
      </div>
      <div aria-hidden className="company-rule" />
      <p data-testid="attendance-print-declaration" className="my-1.5 text-[9pt] leading-snug wrap-anywhere">{filterNote}</p>
    </>
  )
}

function ShiftChip({ code, className }: { code: string; className: string }): React.JSX.Element {
  const { t } = useTranslation()
  return <b className={className}>{t(`attendance.shift.${code}`, code)}</b>
}

/**
 * A clock RANGE beside Arabic is reordered by the bidi algorithm — "الظهيرة
 * 13:00 – 21:00" prints as "21:00 – 13:00". Isolation with an LTR base fixes it
 * in both directions; single times are neutral and need nothing.
 */
function Window({ from, to, className = '' }: { from: string | null | undefined; to: string | null | undefined; className?: string }): React.JSX.Element {
  return (
    <span
      dir="ltr"
      data-testid="attendance-print-window"
      className={`isolate-bidi font-mono tabular-nums ${className}`}
    >
      {siteTime(from)} – {siteTime(to)}
    </span>
  )
}

/**
 * The unit name — "السرية الرابعة" — at the weight the register is found by.
 *
 * Three reasons this is not just `<b dir="auto">`:
 *
 *   Weight. Only 400/500/700 of Noto Sans Arabic are bundled and Lenos is the
 *   brand display face, so 800 has no real Arabic face behind it and the
 *   browser synthesizes a smeared fake. 700 is a bundled weight.
 *
 *   Family. `--font-sans` is Inter, which carries no Arabic at all, and
 *   `--font-arabic` only applies under `[dir="rtl"]` / `:lang(ar)` — which
 *   `dir="auto"` matches neither of — so this run fell through to whatever
 *   Arabic face the OS happened to have, at whatever weight it happened to
 *   offer. Naming the bundled family first makes the bold identical in both
 *   directions and on every machine, which for a printed document it must be.
 *
 *   Alignment. Unit and post names are organisation data and always Arabic,
 *   whichever language the operator reads in. `dir="auto"` would resolve them
 *   RTL and right-align every one against an otherwise left-aligned English
 *   sheet — the full-width post headers ended up stranded at the far margin.
 *   Isolation alone orders the glyphs correctly while the box still starts
 *   where the rest of the sheet starts, in both directions.
 */
function Unit({ name, className = '' }: { name: string; className?: string }): React.JSX.Element {
  return (
    <b
      data-testid="attendance-print-unit"
      className={`isolate-bidi font-bold [font-family:'Noto_Sans_Arabic',var(--font-sans)] ${className}`}
    >
      {name}
    </b>
  )
}

function Stats({ stats }: { stats: SectionStats }): React.JSX.Element {
  const { t } = useTranslation()
  const cells: ReadonlyArray<readonly [string, number, string]> = [
    [t('attendance.print.due'), stats.due, ''],
    [t('attendance.print.seen'), stats.seen, ''],
    [t('attendance.print.late'), stats.late, TONE.late],
    [t('attendance.print.absent'), stats.absent, TONE.absent],
    [t('attendance.print.unpaired'), stats.unpaired, TONE.unpaired],
    [t('attendance.print.leave'), stats.leave, TONE.leave],
  ]
  return (
    <dl className="ms-auto flex flex-wrap gap-3 text-muted-foreground">
      {cells.map(([label, value, tone]) => (
        <div key={label} className="flex items-baseline gap-1">
          <dt className="text-[8pt]">{label}</dt>
          <dd className={`font-mono text-[9pt] font-extrabold tabular-nums ${tone || 'text-black'}`}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

function Roster({
  list,
  input,
  operationalDate,
  filterNote,
  printLink,
  printedAt,
  operator,
}: {
  list: readonly Section[]
  input: StateInput
  operationalDate: string
  filterNote: React.ReactNode
  printLink: string
  printedAt: string
  operator: string | null
}): React.JSX.Element {
  const { t } = useTranslation()
  const all = list.flatMap((section) => [...section.posts.values()].flat())
  const exceptions = all.filter((row) => needsDecision(rowState(row, input))).length

  // Flattened once, up front, so a line number is a pure function of its
  // position rather than a counter mutated from inside a render callback.
  const groups = list.map((section) => ({
    section,
    entries: orderedPosts(section.posts, input).flatMap(([post, postRows]) =>
      orderByAttention(postRows, input).map((row) => ({ post, row })),
    ),
  }))
  const firstLine: number[] = []
  let counted = 0
  for (const group of groups) {
    firstLine.push(counted)
    counted += group.entries.length
  }

  // Column widths belong on <col>, not on <th>: `table-layout: fixed` reads its
  // widths from the first row, and that row is the masthead's single colspan
  // cell — widths declared on the header cells are silently ignored and every
  // column collapses to an equal share, truncating names to a dozen characters.
  //
  const columns: ReadonlyArray<readonly [string, string, string]> = [
    ['w-[7mm]', 'colLine', 'text-center font-mono text-[7.4pt] text-muted-foreground'],
    ['', 'colName', ''],
    ['w-[16mm]', 'colId', 'font-mono font-semibold tabular-nums'],
    ['w-[24mm]', 'colUnit', ''],
    ['w-[47mm]', 'colPost', ''],
    ['w-[22mm]', 'colShift', ''],
    ['w-[14mm]', 'colIn', 'text-center font-mono tabular-nums'],
    ['w-[31mm]', 'colOut', 'text-center'],
    ['w-[17mm]', 'colTotal', 'text-center'],
    ['w-[12mm]', 'colLate', 'text-center font-mono tabular-nums'],
    ['w-[31mm]', 'colState', ''],
  ]

  return (
    <table className="w-full table-fixed border-collapse">
      <colgroup>
        {columns.map(([width], index) => (
          <col key={index} className={width} />
        ))}
      </colgroup>
      <thead>
        <tr>
          <td colSpan={columns.length} className="pb-1">
            <Masthead
              date={operationalDate}
              assigned={all.length}
              exceptions={exceptions}
              filterNote={filterNote}
            />
          </td>
        </tr>
        <tr>
          {columns.map(([, key, style]) => (
            <th
              key={key}
              scope="col"
              className={style.includes('text-center') ? 'company-column text-center' : 'company-column text-start'}
            >
              {t(`attendance.print.${key}`)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {groups.map(({ section, entries }, groupIndex) => {
          const rows = [...section.posts.values()].flat()
          const first = rows[0]
          return [
            <tr key={`band-${section.shiftCode}-${section.unit}`} className="company-shift break-inside-avoid" data-shift={section.shiftCode}>
              <td
                colSpan={columns.length}
                className="border-b border-primary pb-px pt-1.5 align-bottom"
              >
                <span className="flex items-center gap-2">
                  <ShiftChip code={section.shiftCode} className="text-[9.5pt]" />
                  <Window
                    from={first?.scheduled_start_at}
                    to={first?.scheduled_end_at}
                    className="text-[8.6pt] font-bold"
                  />
                  <Unit name={section.unit} className="text-[9.5pt]" />
                  <Stats stats={sectionStats(rows, input)} />
                </span>
              </td>
            </tr>,
            ...entries.map(({ post, row }, index) => (
              <RosterRow
                key={`${row.case_id}-${row.employee_id}-${index}`}
                line={(firstLine[groupIndex] ?? 0) + index + 1}
                row={row}
                unit={section.unit}
                post={post}
                input={input}
                columns={columns}
              />
            )),
          ]
        })}
      </tbody>
      <tfoot>
        <tr>
          <td colSpan={columns.length}>
            <Foot
              printLink={printLink}
              printedAt={printedAt}
              operator={operator}
              tail={t('attendance.print.lineCount', { count: all.length })}
            />
          </td>
        </tr>
      </tfoot>
    </table>
  )
}

function RosterRow({
  line,
  row,
  unit,
  post,
  input,
  columns,
}: {
  line: number
  row: AttendanceRow
  unit: string
  post: string
  input: StateInput
  columns: ReadonlyArray<readonly [string, string, string]>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const state = rowState(row, input)
  const name = pickEmployeeName({ name_en: row.name_en, name_ar: row.name_ar ?? null }, i18n.language)
  const past = minutesPastGrace(row, input)
  const cell = (index: number): string =>
    `wrap-anywhere border-b border-border px-1 py-0.5 text-[9pt] ${columns[index]?.[2] ?? ''}`
  return (
    // break-inside-avoid: a printed line split across two sheets is a line that
    // belongs to neither.
    <tr data-testid="attendance-print-person" className="break-inside-avoid">
      <td className={cell(0)}>{line}</td>
      <td className={`${cell(1)} font-semibold`} dir="auto">
        {name}
      </td>
      <td className={cell(2)}><bdi dir="ltr">{row.employee_id}</bdi></td>
      {/* Organisation data, always Arabic: isolated so the glyphs order right,
          but not `dir="auto"`, which would right-align these two columns alone
          against an otherwise left-aligned English sheet. */}
      <td className={`${cell(3)} isolate-bidi`}>{unit}</td>
      <td className={`${cell(4)} isolate-bidi`}>{post}</td>
      <td className={cell(5)}>
        <ShiftChip code={row.shift_code ?? '—'} className="text-[8.4pt]" />
      </td>
      <td className={cell(6)}><bdi dir="ltr">{siteTime(inAt(row))}</bdi></td>
      <td className={cell(7)}><PrintedOut row={row} /></td>
      <td className={cell(8)}><PrintedTotal row={row} now={input.now} /></td>
      {/* Minutes PAST THE GRACE, which is what "late" means here: the raw offset
          from the start would bill someone 44 minutes the policy counts as 14. */}
      <td className={`${cell(9)} ${past > 0 ? `font-bold ${TONE.late}` : ''}`}>
        <bdi dir="ltr">{past > 0 ? `+${past}` : '—'}</bdi>
      </td>
      <td className={`${cell(10)} ${TONE[state]} ${needsDecision(state) ? 'font-bold' : ''}`}>
        {attendanceStatusLabel(t, state, {
          leaveLabel: row.leave_label, reasonCode: row.reason_code, corrected: row.corrected, holiday: holidayLabel(t, i18n.language, row.holiday_name),
        })}
        {state === 'late' && isUnpaired(row, input) && ` · ${t('attendance.print.unpaired')}`}
      </td>
    </tr>
  )
}

function PrintedOut({ row }: { row: AttendanceRow }): React.JSX.Element {
  const { t } = useTranslation()
  const departure = outAt(row)
  const early = row.early_exit_minutes ?? 0
  return (
    <>
      <AttendanceOutTime row={row} />
      {departure && early > 0 && (
        <span className="block text-[8pt] leading-tight text-warning">
          {t('attendance.hours.early', { minutes: early })}
        </span>
      )}
    </>
  )
}

function PrintedTotal({ row, now }: { row: AttendanceRow; now: Date }): React.JSX.Element {
  const { t } = useTranslation()
  const { minutes, live } = workedTime(row, now)
  return (
    <span className="whitespace-nowrap">
      <bdi dir="ltr" className="font-mono font-semibold tabular-nums">{durationText(minutes)}</bdi>
      {live && <span className="text-[8pt] text-muted-foreground">{' '}{t('attendance.hours.live')}</span>}
    </span>
  )
}

/** Layout `shift`: one whole sheet for one shift. */
function Foot({
  printLink,
  printedAt,
  operator,
  tail,
}: {
  printLink: string
  printedAt: string
  operator: string | null
  tail: string
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  return (
    <div className="mt-auto border-t border-black pt-1">
      <div className="flex flex-wrap gap-2.5 text-[8pt]">
        {LEGEND_ORDER.map((state) => (
          <span key={state} className={TONE[state]}>
            <i aria-hidden className="not-italic">
              ●
            </i>{' '}
            {t(`attendance.state.${state}`)}
          </span>
        ))}
      </div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-2.5 text-[8pt] text-muted-foreground">
        <span>
          <Label>{t('attendance.print.source')}</Label>{' '}
          <span dir="ltr" className="isolate-bidi break-all font-mono">
            {printLink}
          </span>
        </span>
        <span>
          <Label>{t('attendance.print.printed')}</Label>{' '}
          <span dir={i18n.dir()} className="isolate-bidi tabular-nums" data-testid="attendance-print-stamp">
            {printedAt}
          </span>
        </span>
        {operator && (
          <span>
            <Label>{t('attendance.print.printedBy')}</Label>{' '}
            <span dir="ltr" className="isolate-bidi font-mono">
              {operator}
            </span>
          </span>
        )}
        <span className="ms-auto font-mono font-bold tabular-nums">{tail}</span>
      </div>
    </div>
  )
}

function Label({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <span className="text-[8pt] font-semibold">{children}</span>
}