/** Employee biometric calendar and optional detail tables, from the same effective cases. */
import type { ReactNode } from 'react'

import { durationText, siteTime } from '@/pages/employees/attendance/attendanceModel'
import { holidayLabel, leaveSubtypeLabel } from '@/pages/employees/attendance/attendanceStatusLabel'

import { formatStatementDate, formatStatementMonth, monthPeriod, statementLocale } from '../statementModel'
import { BiometricCalendar, BiometricHead, BiometricSummary, PolicyNotes } from './BiometricCalendar'
import {
  isPaperException,
  exceptionCases,
  monthsIn,
  type PaperCase,
  type PaperDay,
  type PaperState,
} from './attendancePaperModel'
import type { AttendanceSettings } from './printSettings'
import { tableBlocks, usePaperT, type TableRow } from './paperBlocks'
import { Mono, ScopeLine, SignatureBlocks, StatementSheet, type PaperFrame } from './StatementLetterhead'

interface Props {
  frame: Omit<PaperFrame, 'title' | 'lineTotal' | 'lang' | 'orient'>
  settings: AttendanceSettings
  days: PaperDay[]
  /** Leave and absence verdicts were withheld for this reader. */
  leaveHidden: boolean
}

const GLYPH: Record<PaperState, ReactNode> = {
  verified: <path d="M2 6.5l2.6 2.6L10 3.2" />,
  late: <path d="M6 1.6 11 10.4H1z" fill="currentColor" />,
  absent: (
    <>
      <rect x="1.6" y="1.6" width="8.8" height="8.8" />
      <path d="M3.9 3.9l4.2 4.2M8.1 3.9 3.9 8.1" />
    </>
  ),
  unpaired: (
    <>
      <circle cx="6" cy="6" r="4.6" />
      <path d="M6 1.4a4.6 4.6 0 0 1 0 9.2z" fill="currentColor" />
    </>
  ),
  leave: (
    <>
      <rect x="1.6" y="1.6" width="8.8" height="8.8" />
      <path d="M2 10 10 2M2 6l4-4M6 10l4-4" />
    </>
  ),
  national_service: (
    <>
      <path d="m6 1 5 5-5 5-5-5z" />
      <path d="M4 6h4" />
    </>
  ),
  pending: <circle cx="6" cy="6" r="4.6" strokeDasharray="1.6 1.6" />,
  holiday: <path d="M6 1 7.5 4.3 11 4.7 8.4 7.1 9.1 10.6 6 8.8 2.9 10.6 3.6 7.1 1 4.7 4.5 4.3Z" />,
  rest: <path d="M3 6h6" />,
  withheld: (
    <>
      <circle cx="6" cy="6" r="4.6" />
      <path d="M3.2 8.8 8.8 3.2" />
    </>
  ),
}

function Glyph({ state }: { state: PaperState }): React.JSX.Element {
  return (
    <svg
      className={`st-gl t-${state}`}
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {GLYPH[state]}
    </svg>
  )
}

function weekdayName(index: number, lang: 'ar' | 'en', style: 'short' | 'long'): string {
  // 4 Jan 1970 was a Sunday: index 0 lines up with getUTCDay().
  return new Intl.DateTimeFormat(statementLocale(lang), { weekday: style, timeZone: 'UTC' }).format(
    new Date(Date.UTC(1970, 0, 4 + index)),
  )
}

function weekdayOf(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

export function AttendancePaper({ frame, settings, days, leaveHidden }: Props): React.JSX.Element {
  const lang = settings.lang
  const t = usePaperT(lang)
  const exceptions = exceptionCases(days)
  const letter = (code: string | null): string =>
    code ? t(`statementPrint.paper.shiftLetter.${code}`, { defaultValue: code.slice(0, 1).toUpperCase() }) : ''
  const stateLabel = (state: PaperState): string => state === 'holiday'
    ? t('attendance.review.reasons.office_public_holiday')
    : t(`statementPrint.paper.state.${state}`)
  const verdict = (c: PaperCase | null): ReactNode => {
    const state = c?.state ?? 'rest'
    const holiday = holidayLabel(t, lang, c?.holidayName)
    return (
      <>
        <Glyph state={state} />
        {state === 'holiday' && holiday ? holiday : stateLabel(state)}
        {c?.missing && c.missing !== 'unknown' && <span className="st-sub">{t(`statementPrint.bio.missing.${c.missing}`)}</span>}
        {c?.workedLeave && <span className="st-sub">{leaveSubtypeLabel(t, c.workedLeave)}</span>}
        {state !== 'holiday' && holiday && <span className="st-sub">{holiday}</span>}
        {c && c.earlyMinutes > 0 && <span className="st-sub">{t('attendance.hours.early', { minutes: c.earlyMinutes })}</span>}
      </>
    )
  }
  const times = (c: PaperCase | null): ReactNode[] => [
    <Mono key="in">{siteTime(c?.first_in_at)}</Mono>,
    <span key="out"><Mono>{siteTime(c?.final_out_at)}</Mono>{c?.lastNextDay && c.outDate && <span className="st-sub">{formatStatementDate(c.outDate, lang, false)}</span>}</span>,
    <span key="total"><Mono>{durationText(c?.minutes ?? null)}</Mono>{c?.live && ` ${t('attendance.hours.live')}`}</span>,
  ]
  const shiftCell = (code: string | null): ReactNode =>
    code ? (
      <>
        <span className="st-shl">{letter(code)}</span> {code === 'noon' ? t('statementPrint.bio.noon') : t(`attendance.shift.${code}`, { defaultValue: code })}
      </>
    ) : (
      '-'
    )

  const blocks: ReactNode[] = []
  if (leaveHidden) {
    blocks.push(
      <p className="st-note" key="privacy">
        {t('statementPrint.paper.leaveHidden')}
      </p>,
    )
  }
  if (days.every((day) => !day.cases.length && !day.leaves.length && !day.permits.length && !day.exits.length)) {
    blocks.push(
      <p className="st-note" key="nodata">
        {t('statementPrint.paper.noData')}
      </p>,
    )
  }

  if (settings.summary) {
    blocks.push(<BiometricSummary key="summary" days={days} t={t} leaveHidden={leaveHidden} />)
  }
  const months = monthsIn(settings.from, settings.to)
  const [year, monthNumber] = settings.from.split('-').map(Number)
  const wholeMonth = settings.from.endsWith('-01') && settings.to === monthPeriod(year, monthNumber).to
  if (settings.calendar) {
    const byDate = new Map(days.map((day) => [day.date, day]))
    for (const month of months) {
      blocks.push(
        <BiometricCalendar key={month} month={month} byDate={byDate} settings={settings} t={t} showMonth={!wholeMonth} />,
      )
    }
  }
  if (settings.notes) blocks.push(<PolicyNotes key="notes" days={days} t={t} leaveHidden={leaveHidden} />)

  if (settings.exceptions) {
    // What, when, then the measures.
    const columns = [
      { label: t('statementPrint.paper.col.exception') },
      { label: t('statementPrint.paper.col.date'), kind: 'date' as const },
      { label: t('statementPrint.paper.col.shift'), kind: 'short' as const },
      ...(settings.punches
        ? [
            { label: t('statementPrint.paper.col.firstPunch'), kind: 'short' as const },
            { label: t('statementPrint.paper.col.lastPunch'), kind: 'short' as const },
            { label: t('attendance.hours.total'), kind: 'short' as const },
          ]
        : []),
      { label: t('statementPrint.paper.col.punches'), kind: 'num' as const },
      { label: t('statementPrint.paper.col.pastGrace'), kind: 'num' as const },
    ]
    const rows: TableRow[] = exceptions.map((c, i) => ({
      key: `${c.date}-${c.shiftCode}-${i}`,
      cells: [
        verdict(c),
        <>
          {formatStatementDate(c.date, lang)}
          <span className="st-sub">{weekdayName(weekdayOf(c.date), lang, 'long')}</span>
        </>,
        shiftCell(c.shiftCode),
        ...(settings.punches ? times(c) : []),
        String(c.punchCount),
        c.state === 'late' ? String(c.pastGrace) : '-',
      ],
    }))
    blocks.push(
      ...tableBlocks({
        id: 'exceptions',
        heading: t('statementPrint.paper.exceptions'),
        count: t('statementPrint.paper.exceptionsCount', { count: exceptions.length }),
        columns,
        rows,
        emptyText: t('statementPrint.paper.noExceptions'),
      }),
    )
  }

  if (settings.daily) {
    const shown = settings.dailyEx
      ? days.filter((day) => day.cases.some(isPaperException))
      : days
    const left = days.length - shown.length
    if (settings.dailyEx && left > 0) {
      blocks.push(
        <ScopeLine key="daily-scope" t={t} items={[t('statementPrint.paper.daysWithoutExceptions', { count: left })]} />,
      )
    }
    const columns = [
      { label: t('statementPrint.paper.col.date'), kind: 'date' as const },
      { label: t('statementPrint.paper.col.day'), kind: 'short' as const },
      { label: t('statementPrint.paper.col.shift'), kind: 'short' as const },
      // The one column allowed to wrap: everything else in this table is short.
      { label: t('statementPrint.paper.col.state') },
      ...(settings.punches
        ? [
            { label: t('statementPrint.paper.col.firstPunch'), kind: 'short' as const },
            { label: t('statementPrint.paper.col.lastPunch'), kind: 'short' as const },
            { label: t('attendance.hours.total'), kind: 'short' as const },
          ]
        : []),
      { label: t('statementPrint.paper.col.punches'), kind: 'num' as const },
      { label: t('statementPrint.paper.col.pastGrace'), kind: 'num' as const },
    ]
    const rows: TableRow[] = shown.flatMap((day) => {
      const cases: (PaperCase | null)[] = day.cases.length > 0 ? day.cases : [null]
      return cases.map((c, i) => ({
        key: `${day.date}-${i}`,
        cells: [
          formatStatementDate(day.date, lang),
          weekdayName(weekdayOf(day.date), lang, 'long'),
          c ? shiftCell(c.shiftCode) : '-',
          verdict(c),
          ...(settings.punches ? times(c) : []),
          c ? String(c.punchCount) : '-',
          c?.state === 'late' ? String(c.pastGrace) : '-',
        ],
      }))
    })
    blocks.push(
      ...tableBlocks({
        id: 'daily',
        heading: t('statementPrint.paper.daily'),
        columns,
        rows,
        emptyText: t('statementPrint.paper.noExceptions'),
      }),
    )
  }

  if (settings.sign) {
    const e = frame.employee
    blocks.push(
      <SignatureBlocks
        key="sign"
        t={t}
        boxes={[
          { role: t('statementPrint.paper.preparedBy'), name: frame.issue.byline },
          {
            role: t('statementPrint.paper.employeeAck'),
            name: lang === 'ar' ? (e.name_ar ?? e.name_en) : e.name_en,
          },
        ]}
      />,
    )
  }

  const paper: PaperFrame = {
    ...frame,
    lang,
    orient: settings.orient,
    title: t('statementPrint.paper.attendanceTitle'),
    period: wholeMonth ? formatStatementMonth(settings.from, lang) : frame.period,
    lineTotal: t('statementPrint.paper.lineTotalAttendance', {
      days: days.length,
      exceptions: exceptions.length,
    }),
  }
  return <StatementSheet frame={paper} attendanceHead={<BiometricHead frame={paper} t={t} />} blocks={blocks} />
}
