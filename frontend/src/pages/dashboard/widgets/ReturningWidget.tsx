import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WidgetEmpty, WidgetFrame } from '@/components/dashboard/WidgetFrame'
import { useFitCount } from '@/components/dashboard/useFitCount'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { bidi } from '@/lib/bidi'
import { formatDmy } from '@/lib/formatDmy'
import { computeEndDate } from '@/lib/leaveDateMath'
import { failedWithoutData } from '@/lib/queryFailure'
import type { WidgetProps } from './types'
import { LeaveItemLink, LeaveWidgetRow, MorePeople, PEOPLE_BIG, PEOPLE_LINK, PeopleFeedback } from './peopleWidgetParts'
import { approvedLeaveEnding, summaryEmployeeName, usePeopleSummary } from './peopleWidgetData'

export function ReturningWidget({ tier, rows }: WidgetProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const query = usePeopleSummary()
  const today = siteToday()
  const through = computeEndDate(today, 8)
  const to = approvedLeaveEnding(today, through)
  const all = query.data?.upcoming_leave_ends ?? []
  const list = tier === 'list' || tier === 'tall'
  const { listRef, visibleCount } = useFitCount(Math.min(all.length, rows))
  const visible = all.slice(0, visibleCount)
  const tomorrow = all.filter((item) => item.days_remaining === 1)
  const more = all.length - visible.length
  return (
    <WidgetFrame title={t('dashboard.widgets.upcoming_leave.title')} count={list && query.isSuccess ? all.length : undefined} viewAllTo={to} compact={tier === 'glance'}>
      {query.isSuccess && all.length > 0 && (
        <p className="text-[0.8125em] text-muted-foreground">{t('dashboard.widgets.upcoming_leave.through', { date: bidi(formatDmy(through)) })}</p>
      )}
      {query.isPending || failedWithoutData(query) ? <PeopleFeedback pending={query.isPending} retry={query.refetch} /> : all.length === 0 ? (
        <WidgetEmpty message={t('dashboard.widgets.upcoming_leave.empty')} to={to} action={t('dashboard.widgets.upcoming_leave.emptyAction')} />
      ) : list ? (
        <>
          <ul ref={listRef} className="min-h-0 flex-1 overflow-hidden">{visible.map((item) => <LeaveWidgetRow key={item.leave_id} item={item} language={i18n.language} when={item.days_remaining <= 0 ? t('dashboard.widgets.upcoming_leave.today') : item.days_remaining === 1 ? t('dashboard.widgets.upcoming_leave.tomorrow') : t('dashboard.widgets.upcoming_leave.inDays', { count: item.days_remaining })} />)}</ul>
          <MorePeople count={more} to={to} label={t('dashboard.widgets.upcoming_leave.more', { count: more })} />
        </>
      ) : (
        <>
          <Link to={to} className={`${PEOPLE_LINK} ${PEOPLE_BIG}`}>{all.length}</Link>
          <p className="pt-1 text-[0.8125em] text-muted-foreground">{t('dashboard.widgets.upcoming_leave.tomorrowCount', { count: tomorrow.length })}</p>
          {tier === 'summary' && tomorrow.slice(0, 2).map((item) => (
            <LeaveItemLink key={item.leave_id} item={item} className="py-1 text-sm">
              <bdi>{summaryEmployeeName(item, i18n.language)}</bdi>
            </LeaveItemLink>
          ))}
        </>
      )}
    </WidgetFrame>
  )
}
