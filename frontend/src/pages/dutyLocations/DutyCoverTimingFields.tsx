import { useId } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { useFormContext, useFormState, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import type { DutyCoverCrew } from '@/lib/dutyCover'
import { cn } from '@/lib/utils'
import { DutyCoverDateFields } from './DutyCoverDateFields'
import { wholeDaysAvailable, type CoverDraft, type TimingPath } from './temporaryDutyDraft'

const errorClass = 'text-sm text-destructive-text'
const choiceClass = cn(
  'flex min-h-10 cursor-pointer items-center justify-center rounded-lg border border-hairline bg-surface px-3 text-sm font-medium transition-colors',
  'pointer-coarse:min-h-[44px] has-[:checked]:border-primary has-[:checked]:bg-primary-soft has-[:checked]:text-primary-text',
  'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none',
)

/** Cover type, receiving crew, and period: one editor for shared and per-employee timing. */
export function DutyCoverTimingFields({ path, crews }: {
  path: TimingPath
  crews: UseQueryResult<DutyCoverCrew[]>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const id = useId()
  const { register, control, clearErrors } = useFormContext<CoverDraft>()
  const [mode, crewId, datesOnly, startDate] = useWatch({
    control,
    name: [`${path}.mode`, `${path}.crewId`, `${path}.wholeDays`, `${path}.startDate`],
  })
  const { errors } = useFormState({ control, name: path })
  const timingErrors = path === 'shared' ? errors.shared : errors.rows?.[Number(path.split('.')[1])]?.timing
  const replacement = mode === 'replacement'
  const canUseDays = wholeDaysAvailable(mode, crewId)
  const wholeDays = canUseDays && datesOnly
  const isAr = i18n.language.startsWith('ar')
  const invalidWindow = Boolean(timingErrors?.startDate || timingErrors?.endDate)

  return (
    <div className="space-y-4">
      <fieldset className="min-w-0">
        <legend className="mb-1.5 text-sm font-medium">{t('dutyLocations.cover.mode')}</legend>
        <div className="grid grid-cols-2 gap-2 sm:max-w-md">
          {(['partial', 'replacement'] as const).map((value) => (
            <label key={value} className={choiceClass}>
              <input {...register(`${path}.mode`)} type="radio" value={value} className="sr-only" aria-describedby={`${id}-mode-hint`} />
              {t(`dutyLocations.cover.${value}`)}
            </label>
          ))}
        </div>
        <p id={`${id}-mode-hint`} className="mt-2 max-w-prose text-sm text-muted-foreground">
          {t(replacement ? 'dutyLocations.cover.replacementHint' : 'dutyLocations.cover.partialHint')}
        </p>
      </fieldset>
      {replacement && (
        <label className="grid min-w-0 gap-1.5 text-sm font-medium sm:max-w-md">
          {t('dutyLocations.cover.crew')}
          <select {...register(`${path}.crewId`)} className={cn(NATIVE_SELECT, 'w-full min-w-0 pointer-coarse:min-h-[44px]')}>
            <option value="">{t('dutyLocations.cover.manualHours')}</option>
            {!crews.isError && crews.data?.map((crew) => (
              <option key={crew.id} value={crew.id} dir="auto">
                {(isAr ? crew.name_ar || crew.name_en : crew.name_en || crew.name_ar) || crew.code}
              </option>
            ))}
          </select>
        </label>
      )}
      {replacement && crews.isLoading && <p role="status" className="text-sm text-muted-foreground">{t('dutyLocations.cover.loadingCrews')}</p>}
      {replacement && crews.isError && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className={errorClass}>{t('dutyLocations.cover.crewLoadError')}</p>
          <Button variant="outline" size="sm" type="button" onClick={() => void crews.refetch()}>{t('common.retry')}</Button>
        </div>
      )}
      {canUseDays && (
        <label className="flex min-h-9 w-fit items-center gap-2.5 text-sm pointer-coarse:min-h-[44px]">
          <input
            {...register(`${path}.wholeDays`, { onChange: () => clearErrors([`${path}.startTime`, `${path}.endTime`, `${path}.endDate`]) })}
            type="checkbox"
            className="size-4 accent-primary"
            aria-describedby={wholeDays ? `${id}-timing-hint` : undefined}
          />
          {t('dutyLocations.cover.wholeDays')}
        </label>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <DutyCoverDateFields boundary="start" wholeDays={wholeDays} date={register(`${path}.startDate`)} time={register(`${path}.startTime`)}
          timeError={timingErrors?.startTime ? t('dutyLocations.cover.errors.startTimeRequired') : undefined}
        />
        <DutyCoverDateFields boundary="end" wholeDays={wholeDays} date={register(`${path}.endDate`)} time={register(`${path}.endTime`)} min={startDate || undefined}
          timeError={timingErrors?.endTime ? t('dutyLocations.cover.errors.endTimeRequired') : undefined}
        />
      </div>
      {(invalidWindow || wholeDays) && (
        <p id={`${id}-timing-hint`} className={cn('text-sm', invalidWindow ? 'text-destructive-text' : 'text-muted-foreground')} role={invalidWindow ? 'alert' : undefined}>
          {t(invalidWindow ? 'dutyLocations.cover.errors.window' : 'dutyLocations.cover.wholeDaysHint')}
        </p>
      )}
    </div>
  )
}
