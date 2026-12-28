/** From / To fields for a closed-day period, shared by Company Stats and the BioTime register. */
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { formatStatsDate } from './companyStatsFormat'
import { customRangeError, MAX_PERIOD_DAYS, type CompanyStatsFilters } from './useCompanyStatsParams'

const FILTER_FOCUS = 'focus-visible:outline-none! focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'
export const PERIOD_CONTROL = `min-h-[44px] w-full min-w-0 rounded-sm border bg-surface px-2.5 text-sm ${FILTER_FOCUS} lg:min-h-9`

export function CustomDates({ range, closedThrough, maxDays = MAX_PERIOD_DAYS, update }: {
  range: CompanyStatsFilters['range']
  closedThrough: string
  maxDays?: number
  update(range: CompanyStatsFilters['range']): void
}) {
  const { t, i18n } = useTranslation()
  const description = useId()
  const errorId = `${description}-error`
  const base = `${range.from}/${range.to}`
  const [draft, setDraft] = useState<{ base: string; dates: CompanyStatsFilters['range'] } | null>(null)
  const dates = draft?.base === base ? draft.dates : range
  const error = customRangeError(dates, closedThrough, maxDays)

  const changeDate = (edge: 'from' | 'to', value: string): void => {
    if (value > closedThrough) return
    const next = { ...dates, [edge]: value }
    // Opening a future-ended deep link is allowed; a user edit adopts the closed end.
    if (next.to > closedThrough) next.to = closedThrough
    setDraft({ base, dates: next })
    // Keep partial or reversed edits local until both native date fields are valid.
    if (customRangeError(next, closedThrough, maxDays) === null) update(next)
  }

  return (
    <div className="mt-2.5 grid grid-cols-2 gap-2.5 border-t pt-2.5 lg:flex lg:flex-wrap lg:items-center" style={{ borderColor: 'var(--hairline)' }}>
      {(['from', 'to'] as const).map((edge) => (
        <label key={edge} className="grid min-w-0 gap-1 lg:flex lg:items-center lg:gap-2">
          <span className="text-xs font-bold">{t(`companyStats.filters.${edge}`)}</span>
          <input
            type="date"
            dir="ltr"
            value={dates[edge]}
            max={closedThrough}
            required
            aria-describedby={error ? `${description} ${errorId}` : description}
            aria-invalid={error ? true : undefined}
            className={`${PERIOD_CONTROL} rtl:text-end lg:w-36`}
            style={{ borderColor: error ? 'var(--accent)' : 'var(--border-strong)' }}
            onChange={(event) => changeDate(edge, event.currentTarget.value)}
          />
        </label>
      ))}
      <p id={description} className="col-span-2 text-xs text-muted-foreground">
        {t('companyStats.filters.closedThrough', { date: formatStatsDate(closedThrough, i18n.language) })}
      </p>
      {error && <p id={errorId} role="alert" className="col-span-2 text-xs font-semibold text-destructive-text">{t(`companyStats.filters.${error}`, { days: maxDays })}</p>}
    </div>
  )
}
