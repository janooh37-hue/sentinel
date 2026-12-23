import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { EmployeeBulkRow, EmployeeLookupItem } from '@/lib/api'
import { BULK_FIELDS, DATE_FIELDS, PLACE_FIELDS, correction, placeInSiteBox, placeOptions, shownValue, type BulkField } from './bulkModel'
import { SitePicker } from './SitePicker'

/** Problems worded for their own field; the rest share one wording. */
const OWN_ISSUES = new Set(['id_missing', 'id_invalid', 'id_repeated', 'site_invalid', 'duty_unit_missing', 'uae_id_no_invalid', 'passport_no_invalid', 'doj_wrong_date', 'dob_wrong_date', 'status_left', 'site_misplaced'])
function issueText({ field, code }: EmployeeBulkRow['issues'][number]): string {
  if (code === 'invalid' && DATE_FIELDS.some((name) => name === field)) return 'date_invalid'
  return OWN_ISSUES.has(`${field}_${code}`) ? `${field}_${code}` : code
}
/** Quoted text keeps its own direction inside an Arabic or English sentence. */
const isolate = (text: string): string => `${/[\u0600-\u06ff]/.test(text) ? '\u2067' : '\u2066'}${text}\u2069`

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
  const carried = placeInSiteBox(row)
  const save = (change: Partial<EmployeeBulkRow>): void => {
    setTyped({})
    onSave({ ...row, ...carried, ...typed, ...change })
  }
  return (
    <form
      className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
      onSubmit={(event) => {
        event.preventDefault()
        save({})
      }}
    >
      {fields.map((field, index) => {
        const id = `bulk-${row.row}-${field}`
        const issue = row.issues.find((item) => item.field === field)
        const belongs = issue?.belongs
        // Corrections act on what was checked, not on something typed since. Of two boxes
        // to swap, only the first offers it.
        const checked = belongs && field !== 'site' && (typed[field] ?? row[field]) === row[field] && (typed[belongs] ?? row[belongs]) === row[belongs]
        const move = checked && !fields.slice(0, index).some((name) => name === belongs && row.issues.some((item) => item.field === name && item.belongs === field && item.move === 'swap')) ? correction(row, issue) : null
        const value = typed[field] ?? carried[field] ?? shownValue(row, field)
        const isDate = DATE_FIELDS.includes(field)
        const ltr = isDate || ['id', 'contact', 'uae_id_no', 'passport_no'].includes(field)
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
                  placeholder={field === 'id' ? 'T0000' : isDate ? '31/12/2026' : undefined}
                  className={ltr ? 'h-11 font-mono rtl:text-end' : 'h-11'}
                />
                {place && <datalist id={`${id}-list`}>{options[place].map((name) => <option key={name} value={name} />)}</datalist>}
              </>
            )}
            {issue && (
              <p id={`${id}-error`} className="text-xs text-destructive-text">
                {t(`employees.bulk.issue.${issueText(issue)}`, {
                  row: issue.detail, value: isolate(shownValue(row, field)), field: belongs && t(`employees.bulk.fields.${belongs}`),
                })}
              </p>
            )}
            {checked && (move || issue.can_keep) && (
              <div className="flex flex-wrap gap-2">
                {move && (
                  <Button type="button" variant="secondary" className="min-h-11" disabled={busy}
                    onClick={() => save(move)}>
                    {t(`employees.bulk.move.${issue.move}`, { field: t(`employees.bulk.fields.${belongs}`) })}
                  </Button>
                )}
                {issue.can_keep && (
                  <Button type="button" variant="ghost" className="min-h-11" disabled={busy} aria-describedby={`${id}-error`} onClick={() => save({ kept: [...(row.kept ?? []), row[field]] })}>
                    {t('employees.bulk.move.keep')}
                  </Button>
                )}
              </div>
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
