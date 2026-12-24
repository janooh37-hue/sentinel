import type { TFunction } from 'i18next'
import type { ReactNode } from 'react'

import { pickEmployeeName } from '@/lib/employeeName'
import { stationeryFor } from '@/lib/stationery'
import { DEFAULT_GRACE_MINUTES, siteTime } from '@/pages/employees/attendance/attendanceModel'
import { holidayLabel, leaveSubtypeLabel } from '@/pages/employees/attendance/attendanceStatusLabel'

import { formatStatementDate, formatStatementMonth, statementLocale } from '../statementModel'
import { addDays, attendanceStats, calendarCells, weekdayOrder, type PaperCase, type PaperDay } from './attendancePaperModel'
import type { AttendanceSettings } from './printSettings'
import { Mono, Txt, type PaperFrame } from './StatementLetterhead'
import './biometricCalendar.css'

export function BiometricHead({ frame, t }: { frame: PaperFrame; t: TFunction }) {
  const { employee: e, lang, issue } = frame
  const paper = stationeryFor(e.id)
  const job = lang === 'ar' ? e.position_ar || e.position : e.position || e.position_ar
  const identity = [
    ['jobTitle', job], ['departmentField', e.department],
    ['unitPost', [e.duty_unit, e.duty_post].filter(Boolean).join(' / ')],
    ['joined', e.doj && formatStatementDate(e.doj, lang)],
  ]
  return (
    <div data-testid="statement-head">
      <div className="bio-head" dir="ltr">
        <img {...paper.logo} alt={paper.name} data-stationery={paper.id} />
        <h1 dir={lang === 'ar' ? 'rtl' : 'ltr'}>{frame.title}</h1>
        <dl className="st-office" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
          <div><dt>{t('statementPrint.bio.site')}</dt><dd>{t('statementPrint.bio.city')}</dd></div>
          <div><dt>{t('statementPrint.paper.date')}</dt><dd>{formatStatementDate(issue.date, lang)}</dd></div>
          <div>
            <dt>{t('statementPrint.paper.ref')}</dt>
            <dd data-testid="statement-reference">
              {issue.reference ? <Mono>{issue.reference}</Mono> : <i>{t('statementPrint.paper.refPending')}</i>}
            </dd>
          </div>
        </dl>
      </div>
      <div className="st-rule" dir="rtl" aria-hidden="true"><i /><i /></div>
      <div className="bio-name">
        <bdi>{pickEmployeeName(e, lang)}</bdi><i aria-hidden="true" /><bdi dir="ltr">{e.id}</bdi><span>{frame.period}</span>
      </div>
      <dl className="st-identity" data-testid="statement-identity">
        {identity.map(([key, text]) => (
          <div key={key}><dt>{t(`statementPrint.paper.${key}`)}</dt><dd><Txt>{text}</Txt></dd></div>
        ))}
      </dl>
    </div>
  )
}

function leaveLabel(t: TFunction, name: string): string {
  if (name === 'Sick Leave') return t('statementPrint.bio.sick')
  return leaveSubtypeLabel(t, name) ?? t('statementPrint.paper.state.leave')
}

function permitLabel(t: TFunction, hours: number | null): string {
  return hours === null ? t('statementPrint.bio.permit') : t('statementPrint.bio.permitHours', { hours })
}

interface Facts {
  t: TFunction
  days: PaperDay[]
  leaveHidden: boolean
}

export function BiometricSummary({ days, t, leaveHidden }: Facts) {
  const stats = attendanceStats(days)
  const office = stats.officeWindows.size === 1 && days.every((d) => d.cases.every((c) => c.shiftCode === 'office_day'))
  const items: [string, ReactNode][] = []
  if (office) items.push([t('attendance.shift.office_day'), <bdi dir="ltr">{[...stats.officeWindows][0]}</bdi>])
  items.push([t('statementPrint.paper.sum.scheduled'), stats.scheduled], [t('statementPrint.bio.completed'), stats.completed])
  for (const [name, count] of stats.leaveDays) items.push([leaveLabel(t, name), count])
  const permits = new Map<number | null, number>()
  for (const hours of stats.permits) permits.set(hours, (permits.get(hours) ?? 0) + 1)
  for (const [hours, count] of permits) items.push([permitLabel(t, hours), count])
  items.push(
    [t('statementPrint.paper.sum.absent'), leaveHidden ? t('statementPrint.paper.withheld') : stats.absent],
    [t('statementPrint.paper.state.late'), stats.late],
  )
  for (const key of ['out', 'in', 'unknown'] as const) {
    if (stats.missing[key]) items.push([t(`statementPrint.bio.missing.${key}`), stats.missing[key]])
  }
  if (stats.pending) items.push([t('statementPrint.paper.state.pending'), stats.pending])
  if (stats.review) items.push([t('statementPrint.bio.review'), stats.review])
  return (
    <dl className="bio-summary" data-section="summary">
      {items.map(([label, value], index) => (
        <div key={index}><dt>{label}:</dt> <dd>{value}</dd></div>
      ))}
    </dl>
  )
}

export function PolicyNotes({ days, t, leaveHidden }: Facts) {
  const cases = days.flatMap((day) => day.cases)
  const known = cases.flatMap((c) => c.grace ?? [])
  const grace = new Set(known.length ? known : [DEFAULT_GRACE_MINUTES])
  return (
    <div className="bio-notes" data-section="policy">
      <p>{grace.size === 1 ? t('statementPrint.bio.grace', { minutes: [...grace][0] }) : t('statementPrint.bio.variableGrace')}</p>
      {!leaveHidden && cases.some((c) => c.shiftCode === 'night') && <p>{t('statementPrint.bio.nightPolicy')}</p>}
    </div>
  )
}

interface CalendarProps {
  settings: AttendanceSettings
  t: TFunction
}

function NightCoverage({ c, t, settings }: CalendarProps & { c: PaperCase }) {
  if (!c.sickNight) return null
  const review = c.sickNight === 'check'
  const date = formatStatementDate(addDays(c.date, 1), settings.lang, false)
  return <span className={review ? 'bio-warning' : undefined}>{t(review ? 'statementPrint.bio.checkDay' : 'statementPrint.bio.through', { date })}</span>
}

function duration(t: TFunction, minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? t('statementPrint.bio.hoursMinutes', { hours, minutes: rest }) : t('statementPrint.bio.hours', { hours })
}

function Shift({ c, number, t, settings }: CalendarProps & { c: PaperCase; number?: ReactNode }) {
  const { lang, punches, to } = settings
  const code = c.shiftCode
  const shift = code === 'morning' || code === 'noon' || code === 'night'
    ? t(`statementPrint.bio.${code}`) : code ? t(`attendance.shift.${code}`, { defaultValue: code }) : null
  const holiday = holidayLabel(t, lang, c.holidayName)
  const state = c.state === 'holiday' ? holiday ?? t('attendance.review.reasons.office_public_holiday')
    : c.state === 'withheld' ? t('statementPrint.paper.withheld') : t(`statementPrint.paper.state.${c.state}`)
  // A later checkout has its own calendar cell unless it falls beyond the paper.
  const outHere = c.final_out_at && (!c.lastNextDay || (c.outDate && c.outDate > to))
  const hasTimes = punches && (c.first_in_at || outHere)
  const showState = !hasTimes && !c.missing && c.state !== 'late'
  return (
    <div className="bio-shift" data-shift={code} data-verdict={c.state}>
      <div className="bio-band">{number}<span>{shift}</span></div>
      {c.excusedLeave !== null ? <strong>{leaveLabel(t, c.excusedLeave)}</strong> : showState && <strong>{state}</strong>}
      {c.sickNight && <NightCoverage c={c} t={t} settings={settings} />}
      {hasTimes && (
        <div className="bio-times">
          {c.first_in_at && <div>{t('statementPrint.paper.col.firstPunch')} <bdi dir="ltr">{siteTime(c.first_in_at)}</bdi></div>}
          {outHere && (
            <div className={c.lastNextDay ? 'bio-next' : undefined}>
              {c.lastNextDay && c.outDate
                ? t('statementPrint.bio.outDate', { date: formatStatementDate(c.outDate, lang, false) })
                : t('statementPrint.paper.col.lastPunch')}{' '}
              <bdi dir="ltr">{siteTime(c.final_out_at)}</bdi>
            </div>
          )}
        </div>
      )}
      {c.missing && <b className="bio-error">{t(`statementPrint.bio.missing.${c.missing}`)}</b>}
      {c.state === 'late' && <b className="bio-warning">{t('statementPrint.bio.late', { minutes: c.pastGrace })}</b>}
      {c.earlyMinutes > 0 && <b className="bio-warning">{t('attendance.hours.early', { minutes: c.earlyMinutes })}</b>}
      {c.workedLeave && <strong>{leaveLabel(t, c.workedLeave)}</strong>}
      {c.state !== 'holiday' && holiday && <span>{holiday}</span>}
      {punches && c.minutes !== null && (
        <div className="bio-hours">{c.live && `${t('attendance.hours.live')} `}{duration(t, c.minutes)}</div>
      )}
    </div>
  )
}

function DayCell({ date, day, t, settings }: CalendarProps & { date: string; day?: PaperDay }) {
  const number = <b className="dn">{Number(date.slice(8))}</b>
  if (!day) return <div data-testid="calendar-day" className="bio-outside">{number}</div>
  const { cases, leaves, permits } = day
  const exits = settings.punches ? day.exits : []
  const first = cases[0]
  const sameLeave = first?.excusedLeave != null && cases.every((c) => c.excusedLeave === first.excusedLeave)
  const extras = leaves.filter((name) => !cases.some((c) => c.excusedLeave === name || c.workedLeave === name))
  const rest = !cases.length && !exits.length && !extras.length && !permits.length
  const allDay = sameLeave && cases.length > 1 ? first.excusedLeave : null
  const night = cases.find((c) => c.sickNight)
  const holiday = allDay !== null && holidayLabel(t, settings.lang, cases.find((c) => c.holidayName)?.holidayName)
  return (
    <div data-testid="calendar-day" data-date={date} data-state={day.state} className={rest ? 'bio-rest' : 'bio-day'}>
      {exits.map((exit, i) => (
        <div data-shift={exit.shiftCode} key={i}>
          <div className="bio-band">{i === 0 && number}<span>{t(exit.shiftCode === 'night' ? 'statementPrint.bio.nightOut' : 'statementPrint.bio.priorOut')}</span></div>
          <div className="bio-times"><div>{t('statementPrint.paper.col.lastPunch')} <bdi dir="ltr">{siteTime(exit.final_out_at)}</bdi></div></div>
        </div>
      ))}
      {!exits.length && (!cases.length || allDay !== null) && (
        <div className="bio-band">{number}{(rest || allDay || leaves.length > 0) && <span>{t(rest ? 'statementPrint.bio.rest' : 'statementPrint.bio.fullDay')}</span>}</div>
      )}
      {allDay !== null ? (
        <>
          <strong>{leaveLabel(t, allDay)}</strong>
          {night && <NightCoverage c={night} t={t} settings={settings} />}
          {holiday && <span>{holiday}</span>}
        </>
      ) : cases.map((c, i) => (
        <Shift key={i} c={c} number={!exits.length && i === 0 && number} settings={settings} t={t} />
      ))}
      {extras.map((name) => <strong key={name}>{leaveLabel(t, name)}</strong>)}
      {permits.map((hours, i) => (
        <strong key={i} className="bio-permit">
          {t('statementPrint.bio.permit')}{hours !== null && <> <bdi>{t('statementPrint.bio.hours', { hours })}</bdi></>}
        </strong>
      ))}
    </div>
  )
}

export function BiometricCalendar({ month, byDate, settings, t, showMonth }: CalendarProps & {
  month: string; byDate: Map<string, PaperDay>; showMonth: boolean
}) {
  const { lang } = settings
  const cells = calendarCells(month, lang)
  const weekday = new Intl.DateTimeFormat(statementLocale(lang), { weekday: 'long', timeZone: 'UTC' })
  return (
    <section className="bio-calendar" data-section="calendar" data-month={month} data-weeks={cells.length / 7}>
      {showMonth && <h2>{formatStatementMonth(`${month}-01`, lang)}</h2>}
      <div className="bio-grid">
        {weekdayOrder(lang).map((wd) => (
          <div key={wd} className="bio-weekday" data-testid="calendar-weekday">{weekday.format(Date.UTC(1970, 0, 4 + wd))}</div>
        ))}
        {cells.map((date, i) => date ? (
          <DayCell key={date} date={date} day={byDate.get(date)} t={t} settings={settings} />
        ) : <div key={`blank-${i}`} data-testid="calendar-blank" />)}
      </div>
    </section>
  )
}
