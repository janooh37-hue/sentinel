/**
 * StationerySelect — pick the company form for one document by hand. Automatic
 * follows Settings, then the letter of the employee number. Renders nothing
 * once Settings has moved every form to Protect.
 */
import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import type { StationeryId } from '@/lib/stationery'
import { useFormPapers } from '@/lib/useStationery'
import { cn } from '@/lib/utils'

import { FormPapersNotice } from './FormPapersNotice'

interface Props {
  value: StationeryId | null
  onChange: (value: StationeryId | null) => void
  /** What Automatic prints on. Null before the employee is picked; left out where it depends on a list of staff. */
  automatic?: StationeryId | null
  className?: string
}

export function StationerySelect({ value, onChange, automatic, className }: Props): React.JSX.Element | null {
  const { t } = useTranslation()
  const { data: rules } = useFormPapers()
  const id = useId()
  if (!rules) return <FormPapersNotice message={t('stationery.choiceFailed')} />
  if (rules.protect_only) return null
  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <label htmlFor={id} className="text-[0.78em] font-semibold text-muted-foreground">
        {t('stationery.label')}
      </label>
      <select
        id={id}
        value={value ?? ''}
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange((e.target.value || null) as StationeryId | null)}
        className="min-h-10 w-full rounded-lg border border-hairline bg-background px-3 py-2 text-[0.84em] text-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30"
      >
        <option value="">{t('stationery.auto')}</option>
        <option value="gssg">{t('stationery.gssg')}</option>
        <option value="protect">{t('stationery.protect')}</option>
      </select>
      <p id={`${id}-hint`} className="text-[0.76em] text-muted-foreground">
        {value ? t('stationery.chosenHint')
          : automatic ? t('stationery.autoHint', { company: t(`stationery.${automatic}`) })
          : automatic === undefined && t('stationery.listHint')}
      </p>
    </div>
  )
}
