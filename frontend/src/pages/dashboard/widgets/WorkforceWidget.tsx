import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WidgetEmpty, WidgetFrame } from '@/components/dashboard/WidgetFrame'
import { useCapabilities } from '@/lib/useCapabilities'
import type { WidgetProps } from './types'
import { PEOPLE_BIG, PEOPLE_LINK, PeopleFeedback } from './peopleWidgetParts'
import { usePeopleSummary } from './peopleWidgetData'

export function WorkforceWidget({ tier }: WidgetProps): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const canViewEmployees = has('employees.view')
  const canViewLeaves = has('leaves.view')
  const query = usePeopleSummary()
  const totals = query.data?.totals
  if (!canViewEmployees) return <></>

  const staff = [
    { count: totals?.our_staff, key: 'ourStaff', to: '/employees?status=Active' },
    { count: totals?.loaned, key: 'loaned', to: '/employees?status=Loaned' },
  ]
  // Leave filters partition Active employees, not attendance or leave records.
  const leave = canViewLeaves ? [
    { count: totals?.present_today, key: 'onSite', to: '/employees?present=true' },
    { count: totals?.on_leave_today, key: 'onLeave', to: '/employees?on_leave=true' },
  ] : []
  const chips = tier === 'glance' ? (canViewLeaves ? leave : staff) : [...staff, ...leave]
  const unavailable = <><span aria-hidden>—</span><span className="sr-only">{t('dashboard.workspace.unavailable')}</span></>
  const working = <><span className={PEOPLE_BIG}>{totals?.employees_active ?? unavailable}</span><span className="min-w-0 text-[0.75em] text-muted-foreground">{t('dashboard.widgets.workspace.working')}</span></>
  return (
    <WidgetFrame title={t('dashboard.widgets.workspace.title')} viewAllTo="/employees?working=true" compact={tier === 'glance'}>
      {query.isPending || query.isError || !totals ? <PeopleFeedback pending={query.isPending} retry={query.refetch} /> : (
        <>
          {totals.employees_active === 0 ? (
            <WidgetEmpty message={t('dashboard.widgets.workspace.empty')} to="/employees?working=true" action={t('dashboard.widgets.workspace.emptyAction')} />
          ) : (
            <>
              <Link to="/employees?working=true" className={`${PEOPLE_LINK} flex flex-wrap items-baseline gap-x-2`}>{working}</Link>
              <div className="mt-1 grid gap-x-4 text-[0.8125em] leading-snug @[17rem]/widget:grid-cols-2">
                {chips.map((chip) => {
                  const label = t(`dashboard.widgets.workspace.${chip.key}`)
                  const row = 'flex min-h-11 items-center gap-2 sm:min-h-8 [@media(pointer:coarse)]:min-h-11'
                  return chip.count == null ? (
                    <span key={chip.key} className={`${row} text-muted-foreground`}>{unavailable}{label}</span>
                  ) : (
                    <Link key={chip.key} to={chip.to} className={`${PEOPLE_LINK} ${row}`}>
                      <bdi dir="ltr" className="font-semibold tabular-nums text-foreground">{chip.count}</bdi>
                      {label}
                    </Link>
                  )
                })}
              </div>
            </>
          )}
        </>
      )}
    </WidgetFrame>
  )
}
