import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WidgetEmpty, WidgetFrame } from '@/components/dashboard/WidgetFrame'
import { useFitCount } from '@/components/dashboard/useFitCount'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { computeEndDate } from '@/lib/leaveDateMath'
import { bidi } from '@/lib/bidi'
import { formatDmy } from '@/lib/formatDmy'
import { failedWithoutData } from '@/lib/queryFailure'
import type { WidgetProps } from './types'
import { LeaveItemLink, LeaveWidgetRow, MorePeople, PEOPLE_BIG, PEOPLE_LINK, PeopleFeedback } from './peopleWidgetParts'
import { approvedLeaveOn, summaryEmployeeName, usePeopleSummary } from './peopleWidgetData'

export function OnLeaveTodayWidget({ tier, rows }: WidgetProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const query = usePeopleSummary()
  const today = siteToday()
  const to = approvedLeaveOn(today)
  const all = query.data?.on_leave_today ?? []
  const list = tier === 'list' || tier === 'tall'
  const { listRef, visibleCount } = useFitCount(Math.min(all.length, rows))
  const visible = all.slice(0, visibleCount)
  const tomorrow = computeEndDate(today, 2)
  const endingTomorrow = all.filter((item) => item.end_date === tomorrow).length
  const more = all.length - visible.length
  return (
    <WidgetFrame title={t('dashboard.widgets.on_leave_today.title')} count={list && query.isSuccess ? all.length : undefined} viewAllTo={to} compact={tier === 'glance'}>
      {query.isPending || failedWithoutData(query) ? <PeopleFeedback pending={query.isPending} retry={query.refetch} /> : all.length === 0 ? (
        <WidgetEmpty message={t('dashboard.widgets.on_leave_today.empty')} to={to} action={t('dashboard.widgets.on_leave_today.emptyAction')} />
      ) : list ? (
        <>
          <ul ref={listRef} className="min-h-0 flex-1 overflow-hidden">{visible.map((item) => <LeaveWidgetRow key={item.leave_id} item={item} language={i18n.language} when={t('dashboard.widgets.on_leave_today.until', { date: bidi(formatDmy(item.end_date)) })} />)}</ul>
          <MorePeople count={more} to={to} label={t('dashboard.widgets.on_leave_today.more', { count: more })} />
        </>
      ) : (
        <>
          <Link to={to} className={`${PEOPLE_LINK} flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5`}><span className={PEOPLE_BIG}>{all.length}</span><span className="min-w-0 text-[0.75em] text-muted-foreground">{t('dashboard.widgets.on_leave_today.records', { count: all.length })}</span></Link>
          <div className="flex min-w-0 flex-wrap items-center gap-1 pt-2 text-[0.75em] text-muted-foreground">
            {tier === 'summary' && all.slice(0, 2).map((item) => (
              <LeaveItemLink key={item.leave_id} item={item} className="me-2">
                <bdi>{summaryEmployeeName(item, i18n.language)}</bdi>
              </LeaveItemLink>
            ))}
            {tier === 'summary' && all.length > 2 && <Link to={to} className={PEOPLE_LINK}>+{all.length - 2}</Link>}
            <span>{t('dashboard.widgets.on_leave_today.tomorrow', { count: endingTomorrow })}</span>
          </div>
        </>
      )}
    </WidgetFrame>
  )
}
