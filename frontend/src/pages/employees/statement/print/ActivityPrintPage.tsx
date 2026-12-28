/**
 * `/employees/:id/activity/print`: print setup for the activity statement
 * (mockup frames 2 and 3). Settings live in the URL query (`printSettings.ts`),
 * so a setup reloads intact and Back leaves the page.
 */

import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useParams, useSearchParams } from 'react-router-dom'

import { siteToday } from '@/components/employees/useAttendanceAttention'
import { Button } from '@/components/ui/button'
import { usePrintFilename } from '@/hooks/usePrintFilename'
import { api } from '@/lib/api'
import { FormPapersNotice } from '@/components/stationery/FormPapersNotice'
import { useFormPapers, useStationery } from '@/lib/useStationery'
import { canViewDutyCover } from '@/lib/dutyCover'
import { pickEmployeeName } from '@/lib/employeeName'
import { useCapabilities } from '@/lib/useCapabilities'

import { useScopedActivityStatement } from '../activityStatementQuery'
import {
  ACTIVITY_PRESETS,
  ACTIVITY_SECTIONS,
  activityPeriod,
  formatStatementRange,
  sectionLabelKey,
  sectionOf,
  type ActivitySection,
} from '../statementModel'
import { ActivityPaper } from './ActivityPaper'
import { PrintSetupShell, SetupNotice } from './PrintSetupShell'
import { activitySearch, parseActivitySettings, type ActivitySettings } from './printSettings'
import { DateField, DateFields, LanguageAndPaper, OptionRow, SetupFieldset } from './SetupControls'
import { usePaperIssue, useStatementPrint } from './statementPrintFlow'

export function ActivityPrintPage(): React.JSX.Element {
  const { id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const today = siteToday()
  const ui = i18n.language.startsWith('ar') ? 'ar' : 'en'
  const canViewLeaves = has('employees.view') && has('leaves.view')
  const canViewViolations = has('violations.view')
  const canReadCover = canViewDutyCover(has)
  const requested = useMemo(() => parseActivitySettings(params, today, i18n.language), [params, today, i18n.language])
  const employee = useQuery({
    queryKey: ['employee-detail', id, canViewLeaves],
    queryFn: () => api.getEmployeeDetail(id),
    enabled: id !== '',
  })
  const statement = useScopedActivityStatement({
    employeeId: id,
    fromDate: requested.from,
    toDate: requested.to,
    enabled: id !== '',
    canReadCover,
    staleTime: canReadCover ? 0 : 60_000,
  })

  const absencesWithheld = statement.data?.absences_withheld === true
  const sections = useMemo(
    () => ACTIVITY_SECTIONS.filter((s) => {
      if (s === 'duty_cover') return canReadCover
      if (s === 'violation') return canViewViolations
      if (s === 'absence') return canViewLeaves && !absencesWithheld
      return s.startsWith('leave.') ? canViewLeaves : true
    }),
    [absencesWithheld, canReadCover, canViewLeaves, canViewViolations],
  )
  // URL defaults and hand-edited categories never turn withheld data into
  // certified empty sections. The same readable scope drives every surface.
  const settings: ActivitySettings = { ...requested, cats: requested.cats.filter((s) => sections.includes(s)) }
  const search = activitySearch(settings)
  const update = (patch: Partial<ActivitySettings>): void =>
    setParams(activitySearch({ ...settings, ...patch }), { replace: true })

  const items = useMemo(
    () => (statement.data?.items ?? []).filter((item) => sections.includes(sectionOf(item))),
    [sections, statement.data],
  )
  const counts = useMemo(() => {
    const map = new Map<ActivitySection, number>()
    for (const item of items) map.set(sectionOf(item), (map.get(sectionOf(item)) ?? 0) + 1)
    return map
  }, [items])
  const included = sections.filter((s) => settings.cats.includes(s))
  const entries = included.reduce((sum, s) => sum + (counts.get(s) ?? 0), 0)

  const papersFailed = useFormPapers().isError
  const stationery = useStationery('Activity Statement', id)
  // A reference belongs to one letterhead, like the rest of the setup.
  const flow = useStatementPrint(id, `${search}|${stationery?.id ?? ''}`)
  const issue = usePaperIssue(flow.issued, settings.lang)
  const paperT = i18n.getFixedT(settings.lang)
  usePrintFilename(`${paperT('statementPrint.paper.activityTitle')} ${id} ${settings.to}`)

  const range = (from: string | null, to: string, lang: string): string =>
    formatStatementRange(from, to, lang, i18n.getFixedT(lang)('statementPrint.recordStart'))
  const emp = employee.data?.employee
  // A cut list cannot print as a complete statement.
  const truncated = statement.data?.truncated === true
  const ready = !!emp && !!stationery && statement.isSuccess && !truncated && (!included.includes('duty_cover') || statement.coverAuthorized)

  const print = (): void => {
    const coverIds = new Set<number>()
    const withCover = included.includes('duty_cover')
    if (withCover) {
      for (const item of items) if (item.kind === 'duty_cover') coverIds.add(item.source_id)
    }
    // Issuing a print serial does not authorize a cached copy of restricted
    // facts. Re-read their scope after issuing and before the native dialog.
    const confirmAccess = coverIds.size || included.includes('absence') ? async (): Promise<boolean> => {
      const fresh = await statement.refetch({ throwOnError: true })
      const freshData = fresh.data
      if (!fresh.isSuccess || !freshData || freshData.truncated) return false
      if (freshData.absences_withheld !== statement.data?.absences_withheld) return false
      for (const item of freshData.items) {
        if (withCover && item.kind === 'duty_cover' && !coverIds.delete(item.source_id)) return false
      }
      return coverIds.size === 0
    } : undefined
    flow.print({
      kind: 'activity',
      from_date: settings.from,
      to_date: settings.to,
      language: settings.lang,
      options: {
        categories: included,
        summary: settings.summary,
        signature: settings.sign,
        orientation: settings.orient,
      },
    }, confirmAccess)
  }

  const settingsColumn = (
    <>
      <SetupFieldset legend={t('statementPrint.period')}>
        {ACTIVITY_PRESETS.map((preset) => {
          const period = activityPeriod(preset, today)
          return (
            <OptionRow
              key={preset}
              type="radio"
              name="activity-period"
              checked={settings.preset === preset}
              onChange={() => update({ preset, ...(period ?? {}) })}
              label={t(`statement.period.${preset}`)}
              detail={period ? range(period.from, period.to, ui) : undefined}
            />
          )
        })}
        <DateFields>
          <DateField
            label={t('statementPrint.from')}
            value={settings.from ?? ''}
            max={today}
            onChange={(from) => update({ preset: 'custom', from })}
          />
          <DateField
            label={t('statementPrint.to')}
            value={settings.to}
            max={today}
            onChange={(to) => update({ preset: 'custom', to, from: settings.from ?? to })}
          />
        </DateFields>
      </SetupFieldset>

      <SetupFieldset legend={t('statementPrint.sections')}>
        {sections.map((s) => (
          <OptionRow
            key={s}
            type="checkbox"
            checked={settings.cats.includes(s)}
            onChange={(on) => update({ cats: on ? [...settings.cats, s] : settings.cats.filter((x) => x !== s) })}
            label={t(sectionLabelKey(s))}
            detail={statement.isSuccess ? <span className="font-mono">{counts.get(s) ?? 0}</span> : undefined}
          />
        ))}
        <div className="mt-1.5 flex gap-1.5 max-lg:flex-wrap max-lg:[&>button]:min-h-11">
          <Button variant="secondary" size="xs" onClick={() => update({ cats: [...sections] })}>
            {t('statementPrint.all')}
          </Button>
          <Button variant="secondary" size="xs" onClick={() => update({ cats: [] })}>
            {t('statementPrint.none')}
          </Button>
        </div>
      </SetupFieldset>

      <SetupFieldset legend={t('statementPrint.onPage')}>
        <OptionRow
          type="checkbox"
          checked={settings.summary}
          onChange={(summary) => update({ summary })}
          label={t('statementPrint.summaryTable')}
        />
        <OptionRow
          type="checkbox"
          checked={settings.sign}
          onChange={(sign) => update({ sign })}
          label={t('statementPrint.signPreparedBy')}
        />
      </SetupFieldset>

      <LanguageAndPaper
        lang={settings.lang}
        orient={settings.orient}
        languageHint={t('statementPrint.languageHint')}
        onChange={update}
      />
    </>
  )

  const notices = (
    <>
      {statement.isError && (
        <SetupNotice
          tone="error"
          action={
            <Button variant="secondary" size="xs" onClick={() => void statement.refetch()}>
              {t('statementPrint.retry')}
            </Button>
          }
        >
          {statement.unavailable ? t('common.forbidden') : t('statementPrint.loadFailed')}
        </SetupNotice>
      )}
      {employee.isError && <SetupNotice tone="error">{t('statementPrint.employeeFailed')}</SetupNotice>}
      <FormPapersNotice />
    </>
  )

  return (
    <PrintSetupShell
      backTo={`/employees/${encodeURIComponent(id)}?tab=activity`}
      backLabel={t('statementPrint.backToActivity')}
      title={t('activityStatement.printAction')}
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
      printBlockedReason={truncated ? t('statementPrint.truncated') : null}
      printStale={flow.stale}
      printPending={flow.pending}
      printError={flow.error}
      onPrint={print}
      settings={settingsColumn}
      notices={notices}
      orient={settings.orient}
      paperKey={`${search}|${statement.dataUpdatedAt}|${flow.issued?.reference ?? ''}|${emp ? 1 : 0}|${stationery?.id ?? ''}`}
      result={(pages) => (
        <>
          <b className="text-[15px] text-primary">{t('statementPrint.resultEntries', { count: entries })}</b>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('statementPrint.resultActivity', {
              sections: t('statementPrint.resultSections', { count: included.length }),
              pages: t('statementPrint.resultPages', { count: pages }),
              orientation: t(`statementPrint.${settings.orient}`),
            })}
          </p>
        </>
      )}
      paper={
        emp && stationery && statement.isSuccess ? (
          <ActivityPaper
            frame={{
              employee: emp,
              stationery,
              issue,
              period: range(settings.from, settings.to, settings.lang),
              sourceUrl: `${window.location.origin}/employees/${emp.id}?tab=activity`,
            }}
            settings={settings}
            items={items}
            sections={sections}
          />
        ) : (
          <div className="grid h-[297mm] w-[210mm] place-items-center bg-white text-sm text-neutral-600">
            {employee.isError || statement.isError || (papersFailed && !stationery) ? t('statementPrint.notReady') : t('statementPrint.loading')}
          </div>
        )
      }
    />
  )
}
