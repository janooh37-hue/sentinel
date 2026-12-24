import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { dateLocale } from '@/pages/leaves/report/fmt'

const dubaiDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Dubai' })

/** Today at the organization, as the server counts it, whatever the device zone. */
export const organizationToday = (): string => dubaiDate.format(new Date())

const DAY = { weekday: 'short', day: 'numeric', month: 'short' } as const
const DATE = { day: 'numeric', month: 'short', year: 'numeric' } as const

/** Course dates are calendar days, so format them in UTC whatever the device zone. */
export function useCourseDates() {
  const { i18n } = useTranslation()
  return useMemo(() => {
    const options = { timeZone: 'UTC', numberingSystem: 'latn' } as const
    const date = new Intl.DateTimeFormat(dateLocale(i18n.language), { ...DATE, ...options })
    const day = new Intl.DateTimeFormat(dateLocale(i18n.language), { ...DAY, ...options })
    return {
      date: (iso: string) => date.format(new Date(iso)),
      day: (iso: string) => day.format(new Date(iso)),
      range: (start: string, end: string) => date.formatRange(new Date(start), new Date(end)),
    }
  }, [i18n.language])
}

export type CourseState = 'upcoming' | 'running' | 'finished'

export function courseState(item: { start_date: string; end_date: string }): CourseState {
  const today = organizationToday()
  if (item.start_date > today) return 'upcoming'
  return item.end_date < today ? 'finished' : 'running'
}
