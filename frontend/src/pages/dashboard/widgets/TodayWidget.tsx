import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { WidgetEmpty, WidgetFrame } from '@/components/dashboard/WidgetFrame'
import { useFitCount } from '@/components/dashboard/useFitCount'
import { hasResult } from '@/lib/queryFailure'
import { useCapabilities } from '@/lib/useCapabilities'
import { canShowSource, daysFromToday, todayIcon, todayQuery, todayText } from '@/pages/today/todayItems'
import { BIG_NUMBER, INLINE_LINK, MoreRecords, RECORD_ROW, WidgetFeedback } from './recordWidgetParts'
import type { WidgetProps } from './types'

/** The most urgent lines of the Today page. Adding and finishing reminders stays there. */
export function TodayWidget({ tier, rows }: WidgetProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const query = useQuery(todayQuery)
  const { has } = useCapabilities()
  const sources = query.data?.sources.filter(source => canShowSource(source.key, has)) ?? []
  const dayDiff = daysFromToday()
  const list = tier === 'list' || tier === 'tall'
  const items = [
    ...sources.flatMap((source) =>
      (source.items ?? []).filter(item => item.kind !== 'sign' || has('books.approve')).map((item) => ({
        id: item.id, date: item.sort_date, to: item.link, Icon: todayIcon(item.kind), ...todayText(item, t, i18n.language),
      })),
    ),
    ...(query.data?.reminders ?? []).map((reminder) => ({
      id: `reminder:${reminder.id}`, date: reminder.effective_date, to: '/today', Icon: todayIcon('reminder'),
      title: reminder.text, subtitle: undefined,
    })),
  ]
    .filter((item) => dayDiff(item.date) <= 7)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))
  const late = items.filter((item) => dayDiff(item.date) < 0).length
  const failed = sources.some((source) => !source.ok)
  const { listRef, visibleCount } = useFitCount(Math.min(items.length, rows))
  return (
    <WidgetFrame query={query} title={t('nav.today')} count={list && hasResult(query) ? items.length : undefined} viewAllTo="/today" compact={tier === 'glance'}>
      {!hasResult(query) ? <WidgetFeedback pending={query.isPending} retry={query.refetch} /> : <>
        {failed && <p role="alert" className="shrink-0 text-[0.75em] text-destructive-text">{t('today.partial')}</p>}
        {items.length === 0 ? <WidgetEmpty message={t('today.empty')} to="/today" action={t('today.addReminder')} /> : !list ? <>
          <Link to="/today" className={`${INLINE_LINK} flex min-w-0 shrink-0 items-baseline gap-x-2`}><bdi dir="ltr" className={BIG_NUMBER}>{items.length}</bdi>{' '}<span className="min-w-0 text-[0.75em] text-muted-foreground">{t('today.toDo')}</span></Link>
          {late > 0 && <p className="pt-2 text-[0.75em] text-destructive-text">{t('today.lateCount', { count: late })}</p>}
        </> : <>
          <ul ref={listRef} className="min-h-0 flex-1 overflow-hidden divide-y divide-hairline">
            {items.slice(0, visibleCount).map((item) => <li key={item.id}><Link to={item.to} className={RECORD_ROW}>
              <item.Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm font-medium" dir="auto">{item.title}</span>
              {dayDiff(item.date) < 0
                ? <span className="shrink-0 rounded bg-accent-soft px-1 text-destructive-text">{t('today.groups.late')}</span>
                : item.subtitle && <span className="max-w-[40%] shrink-0 truncate text-muted-foreground">{item.subtitle}</span>}
            </Link></li>)}
          </ul>
          <MoreRecords count={items.length - Math.min(items.length, visibleCount)} to="/today" labelKey="today.more" />
        </>}
      </>}
    </WidgetFrame>
  )
}
