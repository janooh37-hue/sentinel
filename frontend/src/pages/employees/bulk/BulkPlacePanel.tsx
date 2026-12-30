import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { EmployeeBulkRow, EmployeeSuggestion } from '@/lib/api'
import { PLACE_FIELDS, placeOptions } from './bulkModel'
import { SitePicker } from './SitePicker'

export type BulkPlace = Partial<Pick<EmployeeBulkRow, 'site' | (typeof PLACE_FIELDS)[number]>>

/** Sets the site and home duty location for many people at once. Blank boxes change nothing. */
export function BulkPlacePanel({ place, onPlace, selected, total, suggestions, disabled, onApply, onClear }: {
  /** What is chosen and not applied yet; the page waits for it before adding. */
  place: BulkPlace
  onPlace: (place: BulkPlace) => void
  /** 0 when nobody is ticked: the change is then for everyone. */
  selected: number
  total: number
  suggestions: readonly EmployeeSuggestion[]
  disabled: boolean
  onApply: () => void
  /** Unticks everyone, also someone who moved to the people to fix, where there is no tick box. */
  onClear: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const options = placeOptions(suggestions, place.duty_unit ?? '')
  return (
    <form
      aria-labelledby={`${id}-title`}
      className="rounded-lg border border-border bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault()
        onApply()
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h3 id={`${id}-title`} className="font-bold">{selected > 0 ? t('employees.bulk.placeSelected', { count: selected }) : t('employees.bulk.placeAll', { count: total })}</h3>
        {selected > 0 && <Button type="button" variant="ghost" className="min-h-11" disabled={disabled} onClick={onClear}>{t('employees.bulk.clearSelection')}</Button>}
      </div>
      <p className="mb-3 mt-0.5 text-xs text-muted-foreground">{t('employees.bulk.placeHint')}</p>
      <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(19rem,1.6fr)_repeat(3,minmax(0,1fr))_auto]">
        <div className="flex min-w-0 flex-col gap-1.5 sm:max-lg:col-span-2">
          <span id={`${id}-site`} className="text-[0.86rem] font-bold">{t('employees.bulk.fields.site')}</span>
          <SitePicker optional value={place.site ?? ''} disabled={disabled} labelledBy={`${id}-site`} onChange={(site) => onPlace({ ...place, site })} />
        </div>
        {PLACE_FIELDS.map((field) => (
          <div key={field} className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={`${id}-${field}`} className="text-[0.86rem] font-bold normal-case tracking-normal text-foreground">{t(`employees.bulk.fields.${field}`)}</Label>
            <Input id={`${id}-${field}`} list={`${id}-${field}-list`} className="h-11" dir={place[field] ? 'auto' : undefined} autoComplete="off" maxLength={128}
              value={place[field] ?? ''} disabled={disabled} onChange={(event) => onPlace({ ...place, [field]: event.target.value })} />
            <datalist id={`${id}-${field}-list`}>{options[field].map((name) => <option key={name} value={name} label={unitLabel(name, t)} />)}</datalist>
          </div>
        ))}
        <Button type="submit" className="h-11" variant="secondary" disabled={disabled || !Object.values(place).some((value) => value.trim())}>{t('employees.bulk.placeApply')}</Button>
      </div>
    </form>
  )
}
