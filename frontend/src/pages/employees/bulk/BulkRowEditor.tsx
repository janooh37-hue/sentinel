import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { EmployeeBulkRow, EmployeeLookupItem } from '@/lib/api'
import { formatDmy } from '@/lib/formatDmy'
import { BULK_FIELDS, PLACE_FIELDS, placeOptions, type BulkField } from './bulkModel'
import { SitePicker } from './SitePicker'

/** Problems worded for their own field; the rest share one wording. */
const OWN_ISSUES = new Set(['id_missing', 'id_invalid', 'id_repeated', 'site_invalid', 'duty_unit_missing', 'doj_invalid', 'status_left'])

/** Edits one person of the list. Problem rows show only the fields to fix. */
export function BulkRowEditor({ row, fields = BULK_FIELDS, roster, busy, onSave, onCancel }: {
  row: EmployeeBulkRow
  fields?: readonly BulkField[]
  roster: readonly EmployeeLookupItem[]
  busy: boolean
  onSave: (row: EmployeeBulkRow) => void
  onCancel?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  // Only what was typed here: a check may change the other fields meanwhile.
  const [typed, setTyped] = useState<Partial<Record<BulkField, string>>>({})
  const options = placeOptions(roster, typed.duty_unit ?? row.duty_unit)
  return (
    <form
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      onSubmit={(event) => {
        event.preventDefault()
        onSave({ ...row, ...typed })
      }}
    >
      {fields.map((field, index) => {
        const id = `bulk-${row.row}-${field}`
        const issue = row.issues.find((item) => item.field === field)
        const value = typed[field] ?? (field === 'doj' && /^\d{4}-\d{2}-\d{2}$/.test(row.doj) ? formatDmy(row.doj) : row[field])
        const ltr = field === 'id' || field === 'contact' || field === 'doj'
        const place = PLACE_FIELDS.find((name) => name === field)
        const props = {
          id,
          name: field,
          value,
          disabled: busy,
          'aria-invalid': issue ? true : undefined,
          'aria-describedby': issue ? `${id}-error` : undefined,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => setTyped({ ...typed, [field]: event.target.value }),
        }
        return (
          <div key={field} className={`flex min-w-0 flex-col gap-1.5 ${field === 'site' ? 'sm:col-span-2' : ''}`}>
            {field === 'site' ? (
              <>
                <span id={`${id}-label`} className="text-[0.86rem] font-bold">{t('employees.bulk.fields.site')}</span>
                <SitePicker value={value} disabled={busy} labelledBy={`${id}-label`} describedBy={props['aria-describedby']} onChange={(site) => setTyped({ ...typed, site })} />
              </>
            ) : (
              <>
                <Label htmlFor={id} className="text-[0.86rem] font-bold normal-case tracking-normal text-foreground">{t(`employees.bulk.fields.${field}`)}</Label>
                <Input
                  {...props}
                  list={place && `${id}-list`}
                  autoFocus={onCancel !== undefined && index === 0}
                  autoComplete="off"
                  dir={ltr ? 'ltr' : field === 'name_ar' ? 'rtl' : value ? 'auto' : undefined}
                  placeholder={field === 'id' ? 'T0000' : field === 'doj' ? '31/12/2026' : undefined}
                  className={ltr ? 'h-11 font-mono rtl:text-end' : 'h-11'}
                />
                {place && <datalist id={`${id}-list`}>{options[place].map((name) => <option key={name} value={name} />)}</datalist>}
              </>
            )}
            {issue && (
              <p id={`${id}-error`} className="text-xs text-destructive-text">
                {t(`employees.bulk.issue.${OWN_ISSUES.has(`${field}_${issue.code}`) ? `${field}_` : ''}${issue.code}`, { row: issue.detail })}
              </p>
            )}
          </div>
        )
      })}
      <div className="col-span-full flex flex-wrap gap-2">
        <Button type="submit" variant="secondary" className="min-h-11" disabled={busy}>{t('employees.bulk.recheck')}</Button>
        {onCancel && <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>}
      </div>
    </form>
  )
}
