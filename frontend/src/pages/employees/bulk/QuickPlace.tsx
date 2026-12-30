import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'
import { Input } from '@/components/ui/input'
import type { EmployeeBulkRow, EmployeeSuggestion } from '@/lib/api'
import { PLACE_FIELDS, bulkRowName, placeOptions, postAfter, type BulkDraft } from './bulkModel'

type Place = Partial<Record<(typeof PLACE_FIELDS)[number], string>>

/**
 * Department, unit and post of one person, corrected on the row itself.
 *
 * The change is sent when the three boxes are left, or on Enter: a half-made one, such
 * as a post whose unit comes next, would be stopped and move the row away.
 */
export function QuickPlace({ row, suggestions, disabled, onSave, onLeft }: {
  row: EmployeeBulkRow
  suggestions: readonly EmployeeSuggestion[]
  disabled: boolean
  onSave: (row: EmployeeBulkRow) => void
  /** A check moved the row away while something was typed here. */
  onLeft: (typed: BulkDraft) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  // The ids of the row's editor, so that the cursor follows a row that a check moves there.
  const id = `bulk-${row.row}`
  const [typed, setTyped] = useState<Place>({})
  // One set of suggestions, for the row being edited: a long list has hundreds of rows.
  const [active, setActive] = useState(false)
  const left = useRef({ typed, onLeft })
  useEffect(() => { left.current = { typed, onLeft } })
  useEffect(() => () => { if (Object.keys(left.current.typed).length > 0) left.current.onLeft(left.current.typed) }, [])
  const name = bulkRowName(row, i18n.language)
  const options = active ? placeOptions(suggestions, typed.duty_unit ?? row.duty_unit) : null
  const shown = { ...row, ...typed, duty_post: postAfter(row, typed) }
  function save(): void {
    setTyped({})
    if (PLACE_FIELDS.some((field) => shown[field].trim() !== row[field])) onSave(shown)
  }
  return (
    <div role="group" aria-label={t('employees.bulk.placeOf', { name })} className="grid gap-2 md:grid-cols-3"
      onFocus={() => setActive(true)}
      onBlur={(event) => {
        // Going to another window blurs the box too, but it is still the one in use.
        if (event.currentTarget.contains(event.relatedTarget) || event.currentTarget.contains(document.activeElement)) return
        setActive(false)
        save()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) save()
        if (event.key === 'Escape') setTyped({})
      }}
    >
      {PLACE_FIELDS.map((field) => {
        const value = shown[field]
        return (
          <div key={field} className="min-w-0">
            <label htmlFor={`${id}-${field}`} className="mb-1 block text-xs text-muted-foreground md:sr-only">{t(`employees.bulk.fields.${field}`)}</label>
            <Input id={`${id}-${field}`} list={options ? `${id}-${field}-list` : undefined} className="h-11 px-2 text-sm" dir={value ? 'auto' : undefined}
              autoComplete="off" maxLength={128} title={value} value={value} disabled={disabled} onChange={(event) => setTyped({ ...typed, [field]: event.target.value })} />
            {options && <datalist id={`${id}-${field}-list`}>{options[field].map((option) => <option key={option} value={option} label={unitLabel(option, t)} />)}</datalist>}
          </div>
        )
      })}
    </div>
  )
}
