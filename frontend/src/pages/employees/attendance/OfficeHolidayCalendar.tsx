import { useTranslation } from 'react-i18next'

import type { EmployeeAttendanceRange } from '@/lib/api'

/** Named closures and official news are distinct. Neither is a shift verdict. */
export function OfficeHolidayCalendar({ month }: { month: EmployeeAttendanceRange }) {
  const { t, i18n } = useTranslation()
  const dates = Object.entries(month.office_holidays ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const news = month.holiday_announcements ?? []
  if (!dates.length && !news.length) return null

  const ar = i18n.language.startsWith('ar')
  const format = new Intl.DateTimeFormat(i18n.language, {
    day: 'numeric', month: 'short', numberingSystem: 'latn', timeZone: 'UTC',
  })
  return (
    <div className="min-w-0 basis-full border-t border-hairline text-[0.82em] wrap-anywhere">
      {dates.length > 0 && (
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 pt-2.5">
          <strong>{t('attendance.tab.officeHolidays')}</strong>
          {dates.map(([iso, name]) => (
            <span key={iso}>
              <time dateTime={iso} className="font-semibold text-primary">{format.format(new Date(iso))}</time>
              {' · '}{ar ? name.ar : name.en}
            </span>
          ))}
        </div>
      )}
      {news.length > 0 && (
        <details>
          <summary className="cursor-pointer py-2 font-semibold text-primary hover:underline max-md:min-h-11">
            {t('attendance.tab.holidayNews')}
          </summary>
          <p className="text-muted-foreground">{t('attendance.tab.holidaySource')}</p>
          <ul className="divide-y divide-hairline pb-1">
            {news.map((item) => {
              const arabic = ar && item.slug_ar && item.title_ar
              const slug = arabic ? item.slug_ar : item.slug
              return (
                <li key={item.slug}>
                  <a
                    className="block py-2 text-primary underline underline-offset-2 max-md:min-h-11"
                    href={`https://www.wam.ae/${arabic ? 'ar' : 'en'}/article/${encodeURIComponent(slug ?? item.slug)}`}
                    target="_blank" rel="noopener noreferrer"
                  >
                    <time dateTime={item.published}>{format.format(new Date(item.published))}</time>
                    {' · '}{ar ? item.title_ar ?? t('attendance.tab.holidayOriginal') : item.title}
                  </a>
                </li>
              )
            })}
          </ul>
        </details>
      )}
    </div>
  )
}
