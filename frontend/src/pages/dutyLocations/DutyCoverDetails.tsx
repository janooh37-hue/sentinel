import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'

import { bidi } from '@/lib/bidi'
import type { DutyCover } from '@/lib/dutyCover'
import { parseUtcMs } from '@/lib/time'
import type { CoverDateFormatters } from './dutyCoverDates'

export function DutyCoverLocation({ department, unit, post }: {
  department?: string | null
  unit?: string | null
  post?: string | null
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span className="break-words">
      {department && <><bdi>{department}</bdi>{' · '}</>}
      {unit ? <bdi>{unitLabel(unit, t)}</bdi> : t('dutyLocations.unassigned')}
      {post && <>{' · '}<bdi>{post}</bdi></>}
    </span>
  )
}

export function DutyCoverPeriod({ cover, formatters }: {
  cover: DutyCover
  formatters: CoverDateFormatters
}): React.JSX.Element {
  const { t } = useTranslation()
  const starts = parseUtcMs(cover.starts_at)
  return (
    <span className="block text-sm tabular-nums text-muted-foreground">
      {cover.whole_days ? (
        <bdi>{formatters.date.formatRange(starts, parseUtcMs(cover.requested_end_at) - 1)}</bdi>
      ) : (
        <span className="block">{t('dutyLocations.cover.startsAt', { time: bidi(formatters.time.format(starts)) })}</span>
      )}
      <span className="block">
        {t('dutyLocations.cover.endsAt', { time: bidi(formatters.time.format(parseUtcMs(cover.ends_at))) })}
      </span>
    </span>
  )
}

export function DutyCoverState({ upcoming }: { upcoming: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span className={upcoming
      ? 'rounded-md bg-surface-tinted px-2 py-0.5 text-xs font-semibold text-muted-foreground'
      : 'rounded-md bg-primary-soft px-2 py-0.5 text-xs font-semibold text-primary-text'}>
      {t(upcoming ? 'dutyLocations.cover.scheduled' : 'dutyLocations.cover.active')}
    </span>
  )
}
