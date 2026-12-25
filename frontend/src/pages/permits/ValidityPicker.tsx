/** ValidityPicker — how long a permit lasts: the approved presets, or a custom period. */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PermitValidityPeriod } from '@/lib/api'
import { cn } from '@/lib/utils'

const PRESETS: { label: string; value: number; unit: PermitValidityPeriod['unit'] }[] = [
  { label: 'oneDay', value: 1, unit: 'day' },
  { label: 'oneWeek', value: 1, unit: 'week' },
  { label: 'oneMonth', value: 1, unit: 'month' },
  { label: 'sixMonths', value: 6, unit: 'month' },
  { label: 'oneYear', value: 1, unit: 'year' },
]
const UNITS = [
  ['day', 'unitDay'],
  ['week', 'unitWeek'],
  ['month', 'unitMonth'],
  ['year', 'unitYear'],
] as const
const inputCls =
  'h-11 min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9'

export function ValidityPicker({
  value,
  onChange,
}: {
  value: PermitValidityPeriod
  onChange: (value: PermitValidityPeriod) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const isPreset = (preset: (typeof PRESETS)[number]): boolean => preset.value === value.value && preset.unit === value.unit
  const [custom, setCustom] = useState(() => !PRESETS.some(isPreset))

  const option = (label: string, pressed: boolean, onClick: () => void): React.JSX.Element => (
    <button
      key={label}
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        'min-h-11 rounded-md border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none md:min-h-9',
        pressed ? 'border-primary bg-primary-soft text-primary-on-soft' : 'border-border text-muted-foreground hover:bg-surface-tinted',
      )}
    >
      {t(`permits.form.${label}`)}
    </button>
  )

  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="mb-1.5 text-xs text-muted-foreground">{t('permits.form.permitValidity')}</legend>
      <div className="flex flex-wrap gap-2">
        {PRESETS.map((preset) =>
          option(preset.label, !custom && isPreset(preset), () => {
            setCustom(false)
            onChange({ value: preset.value, unit: preset.unit })
          }),
        )}
        {option('customPeriod', custom, () => setCustom(true))}
      </div>
      {custom && (
        <div className="flex flex-wrap gap-2">
          <label className="flex w-28 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('permits.form.durationValue')}</span>
            <input
              type="number"
              min="1"
              step="1"
              className={inputCls}
              value={value.value || ''}
              onChange={(e) => onChange({ ...value, value: Number(e.target.value) })}
            />
          </label>
          <label className="flex w-32 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t('permits.form.durationUnit')}</span>
            <select
              className={inputCls}
              value={value.unit}
              onChange={(e) => onChange({ ...value, unit: e.target.value as PermitValidityPeriod['unit'] })}
            >
              {UNITS.map(([unit, label]) => (
                <option key={unit} value={unit}>{t(`permits.form.${label}`)}</option>
              ))}
            </select>
          </label>
        </div>
      )}
    </fieldset>
  )
}
