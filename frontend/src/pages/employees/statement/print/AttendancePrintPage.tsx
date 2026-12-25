/**
 * `/employees/:id/attendance/print`: print setup for the attendance statement
 * (mockup frames 4 and 5). Same access rule as the Attendance tab. The
 * attendance API caps one call at 92 days, so the range is fetched one
 * calendar month per request (`monthChunks`).
 */

import { useQueries, useQuery } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useContext, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams, useSearchParams } from 'react-router-dom'

import { siteToday } from '@/components/employees/useAttendanceAttention'
import { Button } from '@/components/ui/button'
import { usePrintFilename } from '@/hooks/usePrintFilename'
import { api, ApiError } from '@/lib/api'
import { FormPapersNotice } from '@/components/stationery/FormPapersNotice'
import { useFormPapers, useStationery } from '@/lib/useStationery'
import { AuthContext } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { useCapabilities } from '@/lib/useCapabilities'
import { isAttendanceShift } from '@/pages/employees/attendance/attendanceModel'
import { canViewAttendanceRoster } from '@/lib/workforceAttendance'

import { formatStatementMonth, formatStatementRange, monthChunks, monthPeriod, quarterPeriod } from '../statementModel'
import { AttendancePaper } from './AttendancePaper'
import { addDays, exceptionCases, paperDays } from './attendancePaperModel'
import { PrintSetupShell, SetupNotice } from './PrintSetupShell'
import {
  attendanceRange,
  attendanceSearch,
  parseAttendanceSettings,
  type AttendanceSettings,
  type Quarter,
} from './printSettings'
import { DateField, DateFields, Hint, LanguageAndPaper, OptionRow, SetupFieldset } from './SetupControls'
import { usePaperIssue, useStatementPrint } from './statementPrintFlow'

/** More months than this and the setup says the paper will be long. */
const LONG_RANGE_MONTHS = 3

export function AttendancePrintPage(): React.JSX.Element {
  const { id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const { t, i18n } = useTranslation()
  const { has, isLoading: capsLoading } = useCapabilities()
  const papersFailed = useFormPapers().isError
  const stationery = useStationery('Attendance Statement', id)
  const user = useContext(AuthContext)?.user ?? null
  const today = siteToday()
  const ui = i18n.language.startsWith('ar') ? 'ar' : 'en'
  const settings = useMemo(
    () => parseAttendanceSettings(params, today, i18n.language),
    [params, today, i18n.language],
  )
  const search = attendanceSearch(settings)
  const update = (patch: Partial<AttendanceSettings>): void => {
    const next = { ...settings, ...patch }
    setParams(attendanceSearch({ ...next, ...attendanceRange(next, today) }), { replace: true })
  }

  // The Attendance tab's rule, verbatim.
  const isSelf = !!user?.employee_id && user.employee_id === id
  const allowed =
    (isSelf && has('workforce.self.view')) || canViewAttendanceRoster(has)
  const canViewLeaveFacts = has('employees.view') && has('leaves.view')

  const employee = useQuery({
    queryKey: ['employee-detail', id, canViewLeaveFacts],
    queryFn: () => api.getEmployeeDetail(id),
    enabled: id !== '' && allowed,
  })
  const chunks = useMemo(() => monthChunks(settings.from, settings.to), [settings.from, settings.to])
  // Read the boundary separately: a receiving post may have access to the
  // selected month but not to yesterday. Never widen the month authorization.
  const boundary = addDays(settings.from, -1)
  const includePrior = settings.calendar && settings.punches
  const requests = includePrior ? [{ from: boundary, to: boundary }, ...chunks] : chunks
  const months = useQueries({
    queries: requests.map(({ from, to }) => ({
      queryKey: ['employee-attendance', id, from, to, canViewLeaveFacts, 'print', user?.id, from === boundary] as const,
      queryFn: async () => {
        try {
          const result = await api.getEmployeeAttendance(id, {
            from_date: from, to_date: to, include_print_context: canViewLeaveFacts && from !== boundary,
          })
          if (from !== boundary) return result
          return { days: result.days.filter((day) => day.operational_date === boundary), calendar_leaves: {}, print_permits: {} }
        } catch (error) {
          if (from === boundary && error instanceof ApiError && error.status === 403) return null
          throw error
        }
      },
      enabled: id !== '' && allowed,
      staleTime: 0,
      gcTime: 0,
    })),
  })
  const failed = requests.filter((_, i) => months[i]?.isError)
  const loaded = months.length > 0 && months.every((m) => m.isSuccess)
  const judgedAt = Math.max(0, ...months.map((m) => m.dataUpdatedAt))
  const ranges = loaded ? months.flatMap((m) => m.data ? [m.data] : []) : []
  const raw = ranges.flatMap((range) => range.days.filter((day) => isAttendanceShift(day.shift_code)))
  const days = paperDays(raw, settings.from, settings.to, new Date(judgedAt), canViewLeaveFacts, ranges)
  const exceptions = exceptionCases(days).length

  // A reference belongs to one letterhead, like the rest of the setup.
  const flow = useStatementPrint(id, `${search}|${allowed}|${canViewLeaveFacts}|${stationery?.id ?? ''}`)
  const issue = usePaperIssue(flow.issued, settings.lang)
  const paperT = i18n.getFixedT(settings.lang)
  usePrintFilename(`${paperT('statementPrint.paper.attendanceTitle')} ${id} ${settings.from} ${settings.to}`)

  const backTo = `/employees/${encodeURIComponent(id)}?tab=attendance`
  if (!capsLoading && !allowed) {
    return (
      <div className="mx-auto grid max-w-xl gap-4 px-6 py-16">
        <h1 className="text-lg font-semibold text-primary">{t('statementPrint.attendanceTitle')}</h1>
        <p role="alert" className="text-sm text-foreground">
          {t('statementPrint.notAllowed')}
        </p>
        <Link to={backTo} className="text-sm font-medium text-primary underline underline-offset-4">
          {t('statementPrint.backToAttendance')}
        </Link>
      </div>
    )
  }

  const range = (from: string, to: string, lang: string): string =>
    formatStatementRange(from, to, lang, '')
  const thisYear = Number(today.slice(0, 4))
  const thisMonth = Number(today.slice(5, 7))
  const monthRange = monthPeriod(settings.year, settings.month)
  const atLatest = settings.year === thisYear && settings.month >= thisMonth
  const stepMonth = (delta: number): void => {
    const index = settings.year * 12 + (settings.month - 1) + delta
    update({ mode: 'month', year: Math.floor(index / 12), month: (index % 12) + 1 })
  }
  const quarters: { year: number; quarter: Quarter }[] = []
  for (let year = thisYear; year >= thisYear - 1; year -= 1) {
    for (let quarter = 4; quarter >= 1; quarter -= 1) {
      if (quarterPeriod(year, quarter as Quarter).from <= today) quarters.push({ year, quarter: quarter as Quarter })
    }
  }
  const emp = employee.data?.employee
  const ready = allowed && !!emp && !!stationery && loaded
  // A serial does not authorize a cached permit duration. React Query keeps
  // the old data reference only when the entire response is unchanged.
  const confirmPaper = async (): Promise<boolean> => {
    const fresh = await Promise.all(months.map((month) => month.refetch({ throwOnError: true })))
    return fresh.every((month, i) => month.isSuccess && month.data === months[i].data)
  }

  const settingsColumn = (
    <>
      <SetupFieldset legend={t('statementPrint.period')}>
        <OptionRow
          type="radio"
          name="attendance-period"
          checked={settings.mode === 'month'}
          onChange={() => update({ mode: 'month' })}
          label={t('statementPrint.month')}
          detail={range(monthRange.from, monthRange.to > today ? today : monthRange.to, ui)}
        />
        <div className="flex items-center gap-2 ps-9 max-lg:ps-0 max-lg:[&>button]:size-11 max-lg:[&>button]:shrink-0">
          <Button
            variant="secondary"
            size="icon-sm"
            aria-label={t('statementPrint.prevMonth')}
            onClick={() => stepMonth(-1)}
          >
            <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
          </Button>
          <span className="min-w-36 text-center text-sm font-semibold text-primary max-lg:min-w-0 max-lg:flex-1 max-lg:wrap-anywhere">
            {formatStatementMonth(monthRange.from, ui)}
          </span>
          <Button
            variant="secondary"
            size="icon-sm"
            aria-label={t('statementPrint.nextMonth')}
            disabled={atLatest}
            onClick={() => stepMonth(1)}
          >
            <ChevronRight className="size-4 rtl:-scale-x-100" aria-hidden="true" />
          </Button>
        </div>
        <div className="mb-1 mt-1 flex gap-1.5 ps-9 max-lg:flex-wrap max-lg:ps-0 max-lg:[&>button]:h-auto max-lg:[&>button]:min-h-11 max-lg:[&>button]:py-2 max-lg:[&>button]:leading-snug max-lg:[&>button]:whitespace-normal">
          <Button
            variant="secondary"
            size="xs"
            onClick={() => update({ mode: 'month', year: thisYear, month: thisMonth })}
          >
            {t('statement.period.month')}
          </Button>
          <Button
            variant="secondary"
            size="xs"
            onClick={() =>
              update({
                mode: 'month',
                year: thisMonth === 1 ? thisYear - 1 : thisYear,
                month: thisMonth === 1 ? 12 : thisMonth - 1,
              })
            }
          >
            {t('statement.period.lastMonth')}
          </Button>
        </div>
        <OptionRow
          type="radio"
          name="attendance-period"
          checked={settings.mode === 'quarter'}
          onChange={() => update({ mode: 'quarter' })}
          label={t('statement.period.quarter')}
          detail={
            <select
              aria-label={t('statement.period.quarter')}
              value={`${settings.year}-${settings.quarter}`}
              onChange={(event) => {
                const [year, quarter] = event.target.value.split('-').map(Number)
                update({ mode: 'quarter', year, quarter: quarter as Quarter })
              }}
              className="rounded-md border border-border bg-surface px-2 py-1 text-sm text-foreground"
            >
              {quarters.map((q) => (
                <option key={`${q.year}-${q.quarter}`} value={`${q.year}-${q.quarter}`}>
                  {t('statementPrint.quarterOption', { quarter: q.quarter, year: q.year })}
                </option>
              ))}
            </select>
          }
        />
        <OptionRow
          type="radio"
          name="attendance-period"
          checked={settings.mode === 'ytd'}
          onChange={() => update({ mode: 'ytd' })}
          label={t('statement.period.ytd')}
          detail={range(`${today.slice(0, 4)}-01-01`, today, ui)}
        />
        <OptionRow
          type="radio"
          name="attendance-period"
          checked={settings.mode === 'custom'}
          onChange={() => update({ mode: 'custom' })}
          label={t('statement.period.custom')}
        />
        <DateFields>
          <DateField
            label={t('statementPrint.from')}
            value={settings.from}
            max={today}
            onChange={(from) => update({ mode: 'custom', from })}
          />
          <DateField
            label={t('statementPrint.to')}
            value={settings.to}
            max={today}
            onChange={(to) => update({ mode: 'custom', to })}
          />
        </DateFields>
        <Hint>{t('statementPrint.futureHint')}</Hint>
      </SetupFieldset>

      <SetupFieldset legend={t('statementPrint.content')}>
        <OptionRow
          type="checkbox"
          checked={settings.summary}
          onChange={(summary) => update({ summary })}
          label={t('statementPrint.summaryTableShort')}
        />
        <OptionRow
          type="checkbox"
          checked={settings.calendar}
          onChange={(calendar) => update({ calendar })}
          label={t('statementPrint.calendar')}
        />
        <OptionRow
          type="checkbox"
          checked={settings.exceptions}
          onChange={(value) => update({ exceptions: value })}
          label={t('statementPrint.exceptionsList')}
        />
        <OptionRow
          type="checkbox"
          checked={settings.daily}
          onChange={(daily) => update({ daily, ...(daily ? {} : { dailyEx: false }) })}
          label={t('statementPrint.dailyTable')}
        />
        <div className="ps-6">
          <OptionRow
            type="checkbox"
            checked={settings.dailyEx}
            onChange={(dailyEx) => update({ dailyEx, ...(dailyEx ? { daily: true } : {}) })}
            label={t('statementPrint.dailyExceptionsOnly')}
          />
        </div>
        <OptionRow
          type="checkbox"
          checked={settings.punches}
          onChange={(punches) => update({ punches })}
          label={t('statementPrint.punchTimes')}
        />
        <OptionRow
          type="checkbox"
          checked={settings.notes}
          onChange={(notes) => update({ notes })}
          label={t('statementPrint.policyNotes')}
        />
        <Hint>{t('statementPrint.contentHint')}</Hint>
      </SetupFieldset>

      <SetupFieldset legend={t('statementPrint.signatures')}>
        <OptionRow
          type="checkbox"
          checked={settings.sign}
          onChange={(sign) => update({ sign })}
          label={t('statementPrint.signBoth')}
        />
      </SetupFieldset>

      <LanguageAndPaper
        lang={settings.lang}
        orient={settings.orient}
        languageHint={t('statementPrint.calendarHint')}
        onChange={update}
      />
    </>
  )

  const notices = (
    <>
      {chunks.length > LONG_RANGE_MONTHS && (
        <SetupNotice>{t('statementPrint.longRange', { count: chunks.length })}</SetupNotice>
      )}
      {failed.length > 0 && (
        <SetupNotice
          tone="error"
          action={
            <Button
              variant="secondary"
              size="xs"
              onClick={() => months.forEach((m) => (m.isError ? void m.refetch() : undefined))}
            >
              {t('statementPrint.retry')}
            </Button>
          }
        >
          {t('statementPrint.chunkFailed', {
            months: failed.map((c) => formatStatementMonth(c.from, ui)).join(t('statementPrint.paper.listJoin')),
          })}
        </SetupNotice>
      )}
      {employee.isError && <SetupNotice tone="error">{t('statementPrint.employeeFailed')}</SetupNotice>}
      <FormPapersNotice />
    </>
  )

  return (
    <PrintSetupShell
      backTo={backTo}
      backLabel={t('statementPrint.backToAttendance')}
      title={t('statementPrint.attendanceTitle')}
      employeeLine={
        emp ? (
          <>
            <bdi>{pickEmployeeName(emp, i18n.language)}</bdi> · <bdi className="font-mono">{emp.id}</bdi>
          </>
        ) : (
          <bdi className="font-mono">{id}</bdi>
        )
      }
      canPrint={ready}
      printPending={flow.pending}
      printError={flow.error}
      printStale={flow.stale}
      onPrint={() =>
        flow.print({
          kind: 'attendance',
          from_date: settings.from,
          to_date: settings.to,
          language: settings.lang,
          options: {
            summary: settings.summary,
            calendar: settings.calendar,
            exceptions: settings.exceptions,
            daily: settings.daily,
            daily_exceptions_only: settings.dailyEx,
            punches: settings.punches,
            policy_notes: settings.notes,
            signature: settings.sign,
            orientation: settings.orient,
          },
        }, confirmPaper)
      }
      settings={settingsColumn}
      notices={notices}
      orient={settings.orient}
      paperKey={`${search}|${judgedAt}|${loaded ? 1 : 0}|${flow.issued?.reference ?? ''}|${emp ? 1 : 0}|${stationery?.id ?? ''}`}
      result={(pages) => (
        <>
          <b className="text-[15px] text-primary">
            {t('statementPrint.resultDays', { count: days.length })} ·{' '}
            {t('statementPrint.resultExceptions', { count: exceptions })}
          </b>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('statementPrint.resultAttendance', {
              range: range(settings.from, settings.to, ui),
              pages: t('statementPrint.resultPages', { count: pages }),
              orientation: t(`statementPrint.${settings.orient}`),
            })}
          </p>
        </>
      )}
      paper={
        ready ? (
          <AttendancePaper
            frame={{
              employee: emp,
              stationery,
              issue,
              period: range(settings.from, settings.to, settings.lang),
              sourceUrl: `${window.location.origin}/employees/${emp.id}?tab=attendance`,
            }}
            settings={settings}
            days={days}
            leaveHidden={!canViewLeaveFacts}
          />
        ) : (
          <div className="grid h-[297mm] w-[210mm] place-items-center bg-white text-sm text-neutral-600">
            {failed.length > 0 || employee.isError || (papersFailed && !stationery) ? t('statementPrint.notReady') : t('statementPrint.loading')}
          </div>
        )
      }
    />
  )
}
