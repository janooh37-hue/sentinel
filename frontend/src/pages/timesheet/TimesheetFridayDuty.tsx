import { useId, useState } from 'react'
import { CalendarDays } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { ApiError, type TimesheetRow } from '@/lib/api'
import { fridayDutyHref } from '@/lib/fridayDutyAccess'
import { fridayDateFormatter, fridayStatusKey, type FridaySchedule, useFridayOverview } from '@/lib/fridayOverview'

import { dateKey, PHONE_FIELD } from './timesheetPhoneModel'

type Props = {
  year: number
  month: number
  daysInMonth: number
  preferredDay?: number
  rowsById: ReadonlyMap<string, Pick<TimesheetRow, 'name_en'>>
}

export function TimesheetFridayDuty({ year, month, daysInMonth, preferredDay, rowsById }: Props) {
  const { t, i18n } = useTranslation()
  const dayFieldId = useId()
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState('')
  const start = dateKey(new Date(year, month - 1, 1))
  const end = dateKey(new Date(year, month - 1, daysInMonth))
  const query = useFridayOverview(open, start, end)
  const { error } = query
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return null

  const overview = open && query.isSuccess ? query.data : undefined
  const weeks = overview?.weeks.toSorted((a, b) => a.day.localeCompare(b.day)) ?? []
  const preferred = preferredDay === undefined ? undefined : dateKey(new Date(year, month - 1, Math.min(preferredDay, daysInMonth)))
  const week = overview
    ? weeks.find((item) => item.day === (selected || preferred))
      ?? weeks.find((item) => item.day >= overview.today)
      ?? weeks.at(-1)
    : undefined
  const dates = week ? fridayDateFormatter(i18n.language) : undefined
  const entries: { entry: FridaySchedule; name: string }[] = []
  if (overview && week) {
    for (const entry of overview.assignments) {
      if (entry.day !== week.day || entry.status === 'unassigned') continue
      const employee = rowsById.get(entry.employee_id)
      if (employee) entries.push({ entry, name: employee.name_en })
    }
  }

  return (
    <DialogRoot open={open} onOpenChange={(nextOpen) => {
      if (nextOpen) setSelected('')
      setOpen(nextOpen)
    }}>
      <DialogTrigger asChild>
        <Button variant="ghost" type="button" data-print-hide className="h-auto min-h-11 whitespace-normal py-1.5 text-primary-text md:pointer-fine:min-h-9">
          <CalendarDays className="size-4 shrink-0" aria-hidden />
          {t('fridayContext.title')}
        </Button>
      </DialogTrigger>
      <DialogContent data-print-hide>
        <DialogHeader className="pe-16">
          <DialogTitle>{t('fridayContext.title')}</DialogTitle>
          <DialogDescription>{t('fridayContext.timesheetScheduleOnly')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 space-y-3 overflow-y-auto p-4 text-sm">
          {query.isPending ? <p role="status">{t('fridayContext.loading')}</p> : query.isError ? (
            <div role="alert" className="space-y-2">
              <p>{t('fridayContext.loadError')}</p>
              <Button type="button" variant="secondary" className="min-h-11" onClick={() => void query.refetch()}>{t('common.retry')}</Button>
            </div>
          ) : week && dates ? (
            <>
              <div className="space-y-1">
                <label htmlFor={dayFieldId} className="font-medium">{t('fridayContext.day')}</label>
                <select id={dayFieldId} className={PHONE_FIELD} value={week.day} onChange={(event) => setSelected(event.target.value)}>
                  {weeks.map((item) => <option key={item.day} value={item.day}>{dates.format(new Date(item.day))}</option>)}
                </select>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <p className="text-muted-foreground">{t(week.state === 'final' ? 'fridayContext.finalized' : 'fridayContext.notFinalized')}</p>
                <Link className="inline-flex min-h-11 items-center font-medium text-primary-text hover:underline" to={fridayDutyHref(week.day)}>
                  {t('fridayContext.openRoster')}
                </Link>
              </div>
              {entries.length === 0 ? <p>{t('fridayContext.emptyDay')}</p> : (
                <ul className="divide-y divide-hairline border-y">
                  {entries.map(({ entry, name }) => (
                    <li key={entry.employee_id} className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 [overflow-wrap:anywhere]">
                      <span className="min-w-0 font-medium"><bdi>{name}</bdi>{' '}<bdi dir="ltr" className="text-muted-foreground tabular-nums">{entry.employee_id}</bdi></span>
                      <span className={entry.status === 'work' ? 'font-semibold text-foreground' : 'text-muted-foreground'}>
                        {t(fridayStatusKey(entry))}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : <p>{t('fridayContext.emptyMonth')}</p>}
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
