import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { EmployeeBulkRow, EmployeeLookupItem } from '@/lib/api'
import { PLACE_FIELDS, placeOptions } from './bulkModel'
import { SitePicker } from './SitePicker'

const EMPTY = { site: '', department: '', duty_unit: '', duty_post: '' }
export type BulkPlace = Partial<Pick<EmployeeBulkRow, keyof typeof EMPTY>>

/** Sets the site and home duty location for many people at once. Blank boxes change nothing. */
export function BulkPlacePanel({ selected, total, roster, disabled, onApply }: {
  /** 0 when nobody is ticked: the change is then for everyone. */
  selected: number
  total: number
  roster: readonly EmployeeLookupItem[]
  disabled: boolean
  onApply: (place: BulkPlace) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const [place, setPlace] = useState(EMPTY)
  const chosen: BulkPlace = Object.fromEntries(Object.entries(place).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value))
  // A post belongs to its unit, so a new unit also clears the old post.
  if (chosen.duty_unit && !chosen.duty_post) chosen.duty_post = ''
  const options = placeOptions(roster, place.duty_unit)
  return (
    <form
      aria-labelledby={`${id}-title`}
      className="mb-3 rounded-lg border border-border bg-surface p-4"
      onSubmit={(event) => {
        event.preventDefault()
        onApply(chosen)
        setPlace(EMPTY)
      }}
    >
      <h3 id={`${id}-title`} className="font-bold">{selected > 0 ? t('employees.bulk.placeSelected', { count: selected }) : t('employees.bulk.placeAll', { count: total })}</h3>
      <p className="mb-3 mt-0.5 text-xs text-muted-foreground">{t('employees.bulk.placeHint')}</p>
      <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(15rem,1.2fr)_repeat(3,minmax(0,1fr))_auto]">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span id={`${id}-site`} className="text-[0.86rem] font-bold">{t('employees.bulk.fields.site')}</span>
          <SitePicker optional value={place.site} disabled={disabled} labelledBy={`${id}-site`} onChange={(site) => setPlace({ ...place, site })} />
        </div>
        {PLACE_FIELDS.map((field) => (
          <div key={field} className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={`${id}-${field}`} className="text-[0.86rem] font-bold normal-case tracking-normal text-foreground">{t(`employees.bulk.fields.${field}`)}</Label>
            <Input id={`${id}-${field}`} list={`${id}-${field}-list`} className="h-11" dir={place[field] ? 'auto' : undefined} autoComplete="off" maxLength={128}
              value={place[field]} disabled={disabled} onChange={(event) => setPlace({ ...place, [field]: event.target.value })} />
            <datalist id={`${id}-${field}-list`}>{options[field].map((name) => <option key={name} value={name} />)}</datalist>
          </div>
        ))}
        <Button type="submit" className="h-11" variant="secondary" disabled={disabled || Object.keys(chosen).length === 0}>{t('employees.bulk.placeApply')}</Button>
      </div>
    </form>
  )
}
