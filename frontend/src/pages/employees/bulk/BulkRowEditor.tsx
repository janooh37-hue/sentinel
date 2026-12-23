import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DepartmentInput } from '@/components/employees/DepartmentInput'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { EmployeeBulkRow } from '@/lib/api'
import { BULK_FIELDS, type BulkField } from './bulkModel'

/** Edits one person of the list. Problem rows show only the fields to fix. */
export function BulkRowEditor({ row, fields = BULK_FIELDS, busy, onSave, onCancel }: {
  row: EmployeeBulkRow
  fields?: readonly BulkField[]
  busy: boolean
  onSave: (row: EmployeeBulkRow) => void
  onCancel?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [values, setValues] = useState(row)
  return (
    <form
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      onSubmit={(event) => {
        event.preventDefault()
        onSave(values)
      }}
    >
      {fields.map((field, index) => {
        const id = `bulk-${row.row}-${field}`
        const issue = row.issues.find((item) => item.field === field)
        const ltr = field === 'id' || field === 'contact' || field === 'doj'
        const props = {
          id,
          name: field,
          value: values[field],
          disabled: busy,
          'aria-invalid': issue ? true : undefined,
          'aria-describedby': issue ? `${id}-error` : undefined,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) => setValues({ ...values, [field]: event.target.value }),
        }
        return (
          <div key={field} className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor={id} className="text-[0.86rem] font-bold normal-case tracking-normal text-foreground">{t(`employees.bulk.fields.${field}`)}</Label>
            {field === 'department' ? <DepartmentInput {...props} /> : (
              <Input
                {...props}
                autoFocus={onCancel !== undefined && index === 0}
                autoComplete="off"
                dir={ltr ? 'ltr' : field === 'name_ar' ? 'rtl' : 'auto'}
                placeholder={field === 'id' ? 'T0000' : field === 'doj' ? '31/12/2026' : undefined}
                className={ltr ? 'font-mono rtl:text-end' : undefined}
              />
            )}
            {issue && (
              <p id={`${id}-error`} className="text-xs text-destructive-text">
                {t(`employees.bulk.issue.${field === 'id' || field === 'doj' ? `${field}_` : ''}${issue.code}`, { row: issue.detail })}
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
