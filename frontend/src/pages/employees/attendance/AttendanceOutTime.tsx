import { useTranslation } from 'react-i18next'

import { outAt, parseInstant, siteTime, type AttendanceRow } from './attendanceModel'

const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Dubai' })

const dayMonth = { timeZone: 'Asia/Dubai', day: 'numeric', month: 'short', numberingSystem: 'latn' } as const
const checkoutDates = {
  ar: new Intl.DateTimeFormat('ar-AE', dayMonth),
  en: new Intl.DateTimeFormat('en-GB', dayMonth),
}

/** Compare local calendar days, not UTC dates or the scheduled end of a shift. */
export function AttendanceOutTime({ row, dated = false }: { row: AttendanceRow; dated?: boolean }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const departure = outAt(row)
  const end = parseInstant(departure)
  const start = parseInstant(row.scheduled_start_at)
  const overnight = end !== null && start !== null && date.format(end) > date.format(start)
  return (
    <>
      <bdi dir="ltr" className="font-mono tabular-nums">{siteTime(departure)}</bdi>
      {overnight && (dated ? (
        <small className="checkout-date">
          {checkoutDates[i18n.language.startsWith('ar') ? 'ar' : 'en'].format(end)}
        </small>
      ) : <span className="block text-xs font-medium">{t('attendance.print.nextDay')}</span>)}
    </>
  )
}
