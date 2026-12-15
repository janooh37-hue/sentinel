import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { fridayDutyHref } from '@/lib/fridayDutyAccess'
import { fridayDateFormatter, fridayStatusKey, type FridaySchedule, useFridayOverview } from '@/lib/fridayOverview'

const ENTRIES_PER_PERIOD = 3

export function EmployeeFridayDuty({ employeeId }: { employeeId: string }) {
  const { t, i18n } = useTranslation()
  const heading = useId()
  const { data, isSuccess } = useFridayOverview(true)
  if (!isSuccess) return null

  const upcoming: FridaySchedule[] = []
  const recent: FridaySchedule[] = []
  for (const entry of data.assignments) {
    if (entry.employee_id !== employeeId || entry.status === 'unassigned') continue
    if (entry.day >= data.today) upcoming.push(entry)
    else if (entry.finalized) recent.push(entry)
  }
  upcoming.sort((a, b) => a.day.localeCompare(b.day))
  recent.sort((a, b) => b.day.localeCompare(a.day))
  if (upcoming.length === 0 && recent.length === 0) return null

  const dates = fridayDateFormatter(i18n.language)
  function list(entries: FridaySchedule[], title: string) {
    if (entries.length === 0) return null
    return (
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-muted-foreground">{title}</h3>
        <ul className="mt-1 divide-y divide-hairline">
          {entries.slice(0, ENTRIES_PER_PERIOD).map((entry) => (
            <li key={entry.day}>
              <Link to={fridayDutyHref(entry.day)} className="flex min-h-11 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-sm py-1.5 text-sm hover:bg-surface-tinted">
                <time dateTime={entry.day} className="font-medium text-primary-text tabular-nums underline underline-offset-2">
                  <bdi>{dates.format(new Date(entry.day))}</bdi>
                </time>
                <span>{t(fridayStatusKey(entry))}</span>
                {entry.status === 'work' && entry.post && <bdi className="text-muted-foreground [overflow-wrap:anywhere]">{entry.post}</bdi>}
                {!entry.finalized && <span className="text-muted-foreground">{t('fridayContext.notFinalized')}</span>}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    )
  }

  return (
    <section aria-labelledby={heading} className="space-y-2 rounded-lg border bg-surface p-3 sm:p-4">
      <h2 id={heading} className="text-base font-semibold">{t('fridayContext.title')}</h2>
      <p className="text-sm text-muted-foreground">{t('fridayContext.scheduleOnly')}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        {list(upcoming, t('fridayContext.upcoming'))}
        {list(recent, t('fridayContext.recent'))}
      </div>
    </section>
  )
}
