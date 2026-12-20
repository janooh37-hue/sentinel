import { useId, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { parseUtcMs } from '@/lib/time'
import { DutyCoverLocation, DutyCoverPeriod, DutyCoverState } from './DutyCoverDetails'
import { coverDateFormatters } from './dutyCoverDates'
import { useDutyCovers } from './dutyCoverQueries'

/** Profile-only; the cover roster owns assignment and letter actions. */
export function EmployeeDutyCover({ employeeId, canViewIncoming }: {
  employeeId: string
  canViewIncoming: boolean
}): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const headingId = useId()
  const { rows, now } = useDutyCovers(true, employeeId)
  const formatters = useMemo(() => coverDateFormatters(i18n.language), [i18n.language])
  const visible = canViewIncoming ? rows : rows.filter((cover) => cover.in_home_scope)
  if (visible.length === 0) return null

  return (
    <section aria-labelledby={headingId} className="space-y-2 rounded-2xl border border-border bg-surface p-4 md:p-5">
      <h3 id={headingId} className="font-semibold">{t('dutyLocations.cover.temporaryLocation')}</h3>
      <ul className="divide-y divide-hairline">
        {visible.map((cover) => (
          <li key={cover.id} className="space-y-1.5 py-2.5">
            <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-sm font-semibold">
              <DutyCoverLocation department={cover.to_department} unit={cover.to_unit} post={cover.to_post} />
              <DutyCoverState upcoming={parseUtcMs(cover.starts_at) > now} />
            </div>
            <p className="text-sm text-muted-foreground">{t(`dutyLocations.cover.${cover.mode}`)}</p>
            <DutyCoverPeriod cover={cover} formatters={formatters} />
          </li>
        ))}
      </ul>
    </section>
  )
}
