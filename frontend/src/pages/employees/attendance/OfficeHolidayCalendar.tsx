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
      <HolidayAnnouncements news={news} />
    </div>
  )
}

export function HolidayAnnouncements({ news }: { news: NonNullable<EmployeeAttendanceRange['holiday_announcements']> }) {
  const { t, i18n } = useTranslation()
  if (!news.length) return null

  const ar = i18n.language.startsWith('ar')
  const format = new Intl.DateTimeFormat(i18n.language, {
    day: 'numeric', month: 'short', year: 'numeric', numberingSystem: 'latn', timeZone: 'UTC',
  })
  return (
    <details className="wrap-anywhere">
      <summary className="cursor-pointer py-2 font-semibold text-primary-text hover:underline max-md:min-h-11">
        {t('attendance.tab.holidayNews')}
      </summary>
      <p className="text-muted-foreground">{t('attendance.tab.holidaySource')}</p>
      <ul className="divide-y divide-hairline pb-1">
        {news.map((item) => {
          const arabicSlug = ar && item.slug_ar
          const slug = arabicSlug || item.slug
          const title = ar
            ? item.title_ar || t(arabicSlug ? 'attendance.tab.holidayArabic' : 'attendance.tab.holidayOriginal')
            : item.title
          return (
            <li key={item.slug}>
              <a
                className="block py-2 text-primary-text underline underline-offset-2 max-md:min-h-11"
                href={`https://www.wam.ae/${arabicSlug ? 'ar' : 'en'}/article/${encodeURIComponent(slug)}`}
                hrefLang={arabicSlug ? 'ar' : 'en'}
                target="_blank" rel="noopener noreferrer"
              >
                <time dateTime={item.published}>{format.format(new Date(item.published))}</time>
                {' · '}{title}
              </a>
            </li>
          )
        })}
      </ul>
    </details>
  )
}
