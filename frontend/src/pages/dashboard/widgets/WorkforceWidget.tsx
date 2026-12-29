import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WIDGET_SUPPORT, WidgetEmpty, WidgetFrame } from '@/components/dashboard/WidgetFrame'
import { useCapabilities } from '@/lib/useCapabilities'
import { failedWithoutData } from '@/lib/queryFailure'
import type { WidgetProps } from './types'
import { PEOPLE_BIG, PEOPLE_LINK, PeopleFeedback } from './peopleWidgetParts'
import { usePeopleSummary } from './peopleWidgetData'

const ROW = 'min-h-11 sm:min-h-8 [@media(pointer:coarse)]:min-h-11'
const HEAD = `${WIDGET_SUPPORT} pb-0.5 pe-2 text-start font-normal text-muted-foreground`

/** Al Wathba 1 and 2 are run separately, and loaned staff work outside both: never mixed. */
export function WorkforceWidget({ tier }: WidgetProps): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const canViewEmployees = has('employees.view')
  const canViewLeaves = has('leaves.view')
  const query = usePeopleSummary()
  const totals = query.data?.totals
  if (!canViewEmployees) return <></>

  // Leave filters partition Active employees, not attendance or leave records.
  const metrics = [
    { field: 'our_staff', key: 'ourStaff', short: 'working', filter: 'status=Active' },
    ...(canViewLeaves ? [
      { field: 'present_today', key: 'onSite', short: 'onSite', filter: 'present=true' },
      { field: 'on_leave_today', key: 'onLeave', short: 'onLeave', filter: 'on_leave=true' },
    ] as const : []),
  ] as const
  const sites = totals?.sites ?? []
  const siteName = (site: string): string => t(`employees.site.${site}`)
  const unavailable = <><span aria-hidden>—</span><span className="sr-only">{t('dashboard.workspace.unavailable')}</span></>

  function countLink(value: number | null | undefined, to: string, label: string): React.JSX.Element {
    return value == null ? unavailable : (
      <Link to={to} aria-label={`${label}: ${value}`} className={`${PEOPLE_LINK} ${ROW} flex min-w-11 items-center font-semibold tabular-nums`}>
        <bdi dir="ltr">{value}</bdi>
      </Link>
    )
  }
  const count = (row: (typeof sites)[number], metric: (typeof metrics)[number]): React.JSX.Element =>
    countLink(row[metric.field], `/employees?${metric.filter}&site=${row.site}`, `${siteName(row.site)} · ${t(`dashboard.widgets.workspace.${metric.key}`)}`)
  const loaned = countLink(totals?.loaned, '/employees?status=Loaned', t('dashboard.widgets.workspace.loaned'))
  const metricHead = ({ key, short }: (typeof metrics)[number]): React.JSX.Element => <span title={t(`dashboard.widgets.workspace.${key}`)}>{t(`dashboard.widgets.workspace.short.${short}`)}</span>

  return (
    <WidgetFrame title={t('dashboard.widgets.workspace.title')} viewAllTo="/employees?working=true" compact={tier === 'glance'}>
      {query.isPending || failedWithoutData(query) || !totals ? <PeopleFeedback pending={query.isPending} retry={query.refetch} /> : totals.employees_active === 0 ? (
        <WidgetEmpty message={t('dashboard.widgets.workspace.empty')} to="/employees?working=true" action={t('dashboard.widgets.workspace.emptyAction')} />
      ) : (
        <>
          <Link to="/employees?working=true" className={`${PEOPLE_LINK} flex flex-wrap items-baseline gap-x-2`}>
            <span className={PEOPLE_BIG}>{totals.employees_active ?? unavailable}</span>
            <span className="min-w-0 text-[0.75em] text-muted-foreground">{t('dashboard.widgets.workspace.working')}</span>
          </Link>
          {tier === 'glance' ? (
            <dl className="mt-1 grid grid-cols-2 gap-x-3 text-[0.8125em] leading-snug">
              {sites.map((row) => <div key={row.site} className="flex items-center gap-2"><dt>{siteName(row.site)}</dt><dd>{count(row, metrics[0])}</dd></div>)}
              <div className="flex items-center gap-2"><dt>{siteName('loaned')}</dt><dd>{loaned}</dd></div>
            </dl>
          ) : (
            <table className="mt-1 w-full text-[0.8125em] leading-snug">
              {tier === 'tall' ? (
                <>
                  <thead><tr><td />{sites.map(({ site }) => <th key={site} scope="col" className={HEAD}>{siteName(site)}</th>)}<th scope="col" className={HEAD}>{siteName('loaned')}</th></tr></thead>
                  <tbody>
                    {metrics.map((metric, index) => <tr key={metric.key} className="border-t border-hairline"><th scope="row" className="pe-2 text-start font-normal">{metricHead(metric)}</th>{sites.map((row) => <td key={row.site}>{count(row, metric)}</td>)}<td>{index === 0 && loaned}</td></tr>)}
                  </tbody>
                </>
              ) : (
                <>
                  <thead><tr><td />{metrics.map((metric) => <th key={metric.key} scope="col" className={HEAD}>{metricHead(metric)}</th>)}</tr></thead>
                  <tbody>
                    {sites.map((row) => <tr key={row.site} className="border-t border-hairline"><th scope="row" className="pe-2 text-start font-semibold whitespace-nowrap">{siteName(row.site)}</th>{metrics.map((metric) => <td key={metric.key}>{count(row, metric)}</td>)}</tr>)}
                    <tr className="border-t border-hairline"><th scope="row" className="pe-2 text-start font-semibold whitespace-nowrap">{siteName('loaned')}</th><td colSpan={metrics.length}>{loaned}</td></tr>
                  </tbody>
                </>
              )}
            </table>
          )}
        </>
      )}
    </WidgetFrame>
  )
}
