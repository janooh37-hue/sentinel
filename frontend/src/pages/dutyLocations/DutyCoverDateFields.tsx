import { useId } from 'react'
import type { UseFormRegisterReturn } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Input } from '@/components/ui/input'

export function DutyCoverDateFields({ boundary, wholeDays, date, time, min, timeError }: {
  boundary: 'start' | 'end'
  wholeDays: boolean
  date: UseFormRegisterReturn
  time: UseFormRegisterReturn
  min?: string
  timeError?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const dateLabel = wholeDays
    ? (boundary === 'start' ? 'firstDay' : 'lastDay')
    : (boundary === 'start' ? 'startDate' : 'endDate')
  return (
    <div className={wholeDays ? undefined : 'grid items-start gap-3 sm:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]'}>
      <label htmlFor={`${id}-date`} className="grid min-w-0 gap-1.5 text-sm font-medium">
        {t(`dutyLocations.cover.${dateLabel}`)}
        <Input {...date} id={`${id}-date`} type="date" dir="ltr" min={min} required className="min-w-0" />
      </label>
      {!wholeDays && (
        <div className="grid min-w-0 gap-1.5 text-sm font-medium">
          <label htmlFor={`${id}-time`}>{t(boundary === 'start' ? 'dutyLocations.cover.startTime' : 'dutyLocations.cover.endTime')}</label>
          <Input
            {...time}
            id={`${id}-time`}
            type="time"
            dir="ltr"
            required
            className="min-w-0"
            aria-invalid={Boolean(timeError)}
            aria-describedby={timeError ? `${id}-time-error` : undefined}
          />
          {timeError && <p id={`${id}-time-error`} role="alert" className="text-destructive-text">{timeError}</p>}
        </div>
      )}
    </div>
  )
}
