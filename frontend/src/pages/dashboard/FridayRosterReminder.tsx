import { CalendarDays } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { fridayDutyHref } from '@/lib/fridayDutyAccess'
import { fridayDateFormatter, useFridayOverview } from '@/lib/fridayOverview'

export function FridayRosterReminder({ today }: { today: string }) {
  const { t, i18n } = useTranslation()
  // `today` is the site's calendar date; advance the date without using the browser's time zone.
  const tomorrow = new Date(today)
  const thursday = tomorrow.getUTCDay() === 4
  if (thursday) tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
  const day = thursday ? tomorrow.toISOString().slice(0, 10) : undefined
  const { data, isSuccess, isFetching } = useFridayOverview(thursday, day, day)
  const week = isSuccess && !isFetching ? data.weeks.find((item) => item.day === day) : undefined
  if (!week || week.holiday || week.state === 'final') return null

  return (
    <Link
      to={fridayDutyHref(week.day)}
      className="group flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border bg-surface px-3 py-2 text-sm text-primary-text hover:bg-surface-tinted"
    >
      <CalendarDays className="size-4 shrink-0" aria-hidden />
      <span className="font-semibold underline-offset-2 group-hover:underline">{t('fridayContext.reminder')}</span>
      <time dateTime={week.day} className="text-muted-foreground tabular-nums">
        <bdi>{fridayDateFormatter(i18n.language).format(tomorrow)}</bdi>
      </time>
    </Link>
  )
}
