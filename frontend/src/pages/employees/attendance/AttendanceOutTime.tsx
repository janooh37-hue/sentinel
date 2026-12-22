import { useTranslation } from 'react-i18next'

import { outAt, parseInstant, siteTime, type AttendanceRow } from './attendanceModel'

const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Dubai' })

/** Compare local calendar days, not UTC dates or the scheduled end of a shift. */
export function AttendanceOutTime({ row }: { row: AttendanceRow }): React.JSX.Element {
  const { t } = useTranslation()
  const departure = outAt(row)
  const end = parseInstant(departure)
  const start = parseInstant(row.scheduled_start_at)
  const overnight = end !== null && start !== null && date.format(end) > date.format(start)
  return (
    <>
      <bdi dir="ltr" className="font-mono tabular-nums">{siteTime(departure)}</bdi>
      {overnight && <span className="block text-xs font-medium print:ms-1 print:inline print:text-[8pt]">{t('attendance.print.nextDay')}</span>}
    </>
  )
}
