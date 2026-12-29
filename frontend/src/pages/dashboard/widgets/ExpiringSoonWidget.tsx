import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { WidgetEmpty, WidgetFrame, WIDGET_SUPPORT } from '@/components/dashboard/WidgetFrame'
import { useFitCount } from '@/components/dashboard/useFitCount'
import { api } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { courseName, trainingHref } from '@/lib/training'
import { useCapabilities } from '@/lib/useCapabilities'
import { failedWithoutData } from '@/lib/queryFailure'
import type { WidgetProps } from './types'
import { MorePeople, PEOPLE_BIG, PEOPLE_LINK, PEOPLE_META, PEOPLE_NAME, PEOPLE_ROW, PeopleAvatar, PeopleFeedback } from './peopleWidgetParts'

export function ExpiringSoonWidget({ tier, rows }: WidgetProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const query = useQuery({ queryKey: ['expiry', 'soon'], queryFn: () => api.getExpiry(90, 'all'), staleTime: 60_000 })
  const all = query.data ?? []
  const list = tier === 'list' || tier === 'tall'
  const { listRef, visibleCount } = useFitCount(Math.min(all.length, rows))
  const visible = all.slice(0, visibleCount)
  const expired = all.filter((item) => item.days_remaining < 0).length
  const critical = all.filter((item) => item.days_remaining >= 0 && item.days_remaining <= 30).length
  const more = all.length - visible.length
  return (
    <WidgetFrame title={t('dashboard.widgets.expiring_soon.title')} count={list && query.isSuccess ? all.length : undefined} viewAllTo="/expiry" compact={tier === 'glance'}>
      {query.isPending || failedWithoutData(query) ? <PeopleFeedback pending={query.isPending} retry={query.refetch} /> : all.length === 0 ? (
        <WidgetEmpty message={t('dashboard.widgets.expiring_soon.empty')} to="/expiry" action={t('dashboard.widgets.expiring_soon.emptyAction')} />
      ) : list ? (
        <>
          <ul ref={listRef} className="min-h-0 flex-1 overflow-hidden">{visible.map((item) => {
            const name = pickEmployeeName(item, i18n.language)
            const content = <><PeopleAvatar name={name} /><span className="min-w-0 flex-1"><bdi className={PEOPLE_NAME}>{name}</bdi><span className={`${PEOPLE_META} block truncate`}><bdi className="font-mono">{item.employee_id}</bdi> · {t(`expiry.docType.${item.doc_type}`)}{item.course_name && <> · <bdi>{courseName(t, item.course_name)}</bdi></>}</span></span><span className={`${WIDGET_SUPPORT} max-w-[40%] text-end ${item.days_remaining < 0 ? 'text-accent' : item.days_remaining <= 30 ? 'text-warning' : 'text-muted-foreground'}`}>{t(`expiry.urgency.${item.days_remaining < 0 ? 'expired' : item.days_remaining <= 30 ? 'critical' : 'soon'}`, { days: Math.abs(item.days_remaining) })}</span></>
            return <li key={`${item.employee_id}-${item.doc_type}-${item.course_id ?? ''}`}>{item.course_id != null || has('employees.view') ? <Link to={item.course_id != null ? trainingHref(item) : `/employees/${encodeURIComponent(item.employee_id)}?tab=documents`} className={PEOPLE_ROW}>{content}</Link> : <div className={PEOPLE_ROW}>{content}</div>}</li>
          })}</ul>
          <MorePeople count={more} to="/expiry" label={t('dashboard.widgets.expiring_soon.more', { count: more })} />
        </>
      ) : (
        <>
          <Link to="/expiry" className={`${PEOPLE_LINK} flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5`}><span className={PEOPLE_BIG}>{all.length}</span><span className="min-w-0 text-[0.75em] text-muted-foreground">{t('dashboard.widgets.expiring_soon.within90')}</span></Link>
          <div className="flex flex-wrap gap-x-2 gap-y-0.5 pt-2 text-[0.75em] leading-tight"><span className="text-accent">{t('dashboard.widgets.expiring_soon.expired', { count: expired })}</span><span className="text-warning">{t('dashboard.widgets.expiring_soon.critical', { count: critical })}</span></div>
        </>
      )}
    </WidgetFrame>
  )
}
