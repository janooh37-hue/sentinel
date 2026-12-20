import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'

import {
  dutyCoverActivityActor,
  dutyCoverActivityDates,
  dutyCoverActivityLocations,
  dutyCoverActivityTitle,
  type DutyCoverActivityValue,
} from '@/lib/dutyCoverActivity'

interface Props {
  cover: DutyCoverActivityValue
  actorName?: string | null
  showDetails?: boolean
}

export function DutyCoverActivity({ cover, actorName, showDetails = false }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const locations = dutyCoverActivityLocations(cover, t)
  const details = showDetails ? dutyCoverActivityDates(cover, i18n.language, t) : null
  if (details) {
    details.push({
      label: t('activityStatement.fact.recordedBy'), value: dutyCoverActivityActor(cover, actorName, t),
    })
  }
  return (
    <span className="block min-w-0">
      <span className="block font-semibold text-foreground">{dutyCoverActivityTitle(cover, t)}</span>
      <span className="mt-0.5 block text-xs text-muted-foreground">
        {locations.map(({ label, parts }) => (
          <span key={label} className="block [overflow-wrap:anywhere]">
            {label}:{' '}
            {parts.map((part, index) => (
              <Fragment key={index}>
                {index > 0 && ' / '}
                <bdi dir="auto">{part}</bdi>
              </Fragment>
            ))}
          </span>
        ))}
        {details?.map(({ label, value }) => (
          <span key={label} className="block [overflow-wrap:anywhere]">
            {label}: <bdi dir="auto">{value}</bdi>
          </span>
        ))}
      </span>
    </span>
  )
}
