/**
 * PeopleEditor — the people being added to a permit: typed, pasted from a spreadsheet,
 * or read from several ID cards at once. Each row says which fields and which ID scan
 * it still needs. Used by the permit form and by "add people" in the detail dialog.
 */
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ClipboardPaste, Plus, ScanLine, Trash2 } from 'lucide-react'

import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { cn } from '@/lib/utils'
import { ScanSlot, scanInputCls } from './ScanSlot'
import { isBlankPerson, missingFields, newPerson, parsePastedPeople, withScan, type PersonField, type PersonRow } from './rosterRows'

export const rosterInputCls =
  'h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9'
const actionCls = 'h-11 md:h-9'

export type RowsUpdate<T> = (update: (rows: T[]) => T[]) => void

/** The columns of the letter's people table, in its order. */
const FIELDS: { field: 'name' | 'uae_id' | 'role' | 'nationality'; label: string; required?: PersonField }[] = [
  { field: 'name', label: 'permits.person.name', required: 'name' },
  { field: 'uae_id', label: 'permits.person.uaeId', required: 'uaeId' },
  { field: 'nationality', label: 'permits.person.nationality' },
  { field: 'role', label: 'permits.person.role', required: 'role' },
]

export function PeopleEditor({ rows, onRows }: { rows: PersonRow[]; onRows: RowsUpdate<PersonRow> }): React.JSX.Element {
  const { t } = useTranslation()
  const [pasting, setPasting] = useState(false)
  const [pasted, setPasted] = useState('')
  const pasteId = useId()

  const patch = (key: string, change: (row: PersonRow) => PersonRow): void =>
    onRows((current) => current.map((row) => (row.key === key ? change(row) : row)))

  const read = async (key: string, file: File): Promise<void> => {
    patch(key, (row) => ({ ...row, file, scan: 'reading' }))
    // A scan replaced while it was being read must not fill the row.
    const patchScan = (change: (row: PersonRow) => PersonRow): void =>
      patch(key, (row) => (row.file === file ? change(row) : row))
    try {
      const result = await api.scanEmiratesId(file)
      const found = [result.name, result.uae_id].filter(Boolean).length
      patchScan((row) => ({
        ...withScan(row, { name: result.name, uae_id: result.uae_id, nationality: result.nationality }),
        scan: found === 2 ? 'read' : found === 1 ? 'partial' : 'failed',
      }))
    } catch {
      // The scan is still attached; only the reading failed.
      patchScan((row) => ({ ...row, scan: 'failed' }))
    }
  }

  const readMany = (files: File[]): void => {
    // Each row holds its scan from the start, so a waiting row is never taken for a blank one.
    const added = files.map((file) => newPerson({ file, scan: 'reading' }))
    onRows((current) => [...current.filter((row) => !isBlankPerson(row)), ...added])
    // One at a time: the server reads two scans at once for everyone.
    void added.reduce((queue, row, index) => queue.then(() => read(row.key, files[index])), Promise.resolve())
  }

  const applyPaste = (): void => {
    const people = parsePastedPeople(pasted)
    if (people.length) onRows((current) => [...current.filter((row) => !isBlankPerson(row)), ...people])
    setPasted('')
    setPasting(false)
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-2">
        <label
          className={cn(
            buttonVariants({ variant: 'outline', size: 'sm' }),
            actionCls,
            'relative cursor-pointer focus-within:ring-2 focus-within:ring-ring',
          )}
        >
          <ScanLine className="me-1.5 h-4 w-4" aria-hidden />
          {t('permits.roster.scanMany')}
          <input
            type="file"
            multiple
            accept="image/*,application/pdf"
            className={scanInputCls}
            onChange={(e) => {
              readMany(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={actionCls}
          aria-expanded={pasting}
          onClick={() => setPasting((open) => !open)}
        >
          <ClipboardPaste className="me-1.5 h-4 w-4" aria-hidden />
          {t('permits.roster.paste')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={actionCls}
          onClick={() => onRows((current) => [...current, newPerson()])}
        >
          <Plus className="me-1.5 h-4 w-4" aria-hidden />
          {t('permits.form.addRow')}
        </Button>
      </div>

      {pasting && (
        <div className="flex flex-col gap-2 rounded-lg bg-surface-tinted p-3">
          <label htmlFor={pasteId} className="text-xs text-muted-foreground">
            {t('permits.roster.pasteHelp')}
          </label>
          <textarea
            id={pasteId}
            dir="auto"
            rows={4}
            autoFocus
            value={pasted}
            onChange={(e) => setPasted(e.target.value)}
            className="w-full rounded-md border border-input bg-surface px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <Button type="button" size="sm" className={cn(actionCls, 'self-end')} disabled={!pasted.trim()} onClick={applyPaste}>
            {t('permits.roster.pasteAdd')}
          </Button>
        </div>
      )}

      <ul className="flex flex-col gap-2.5">
        {rows.map((row) => {
          const missing = missingFields(row)
          return (
            <li key={row.key} className="rounded-lg border border-border p-2.5">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-[1.4fr_1.2fr_1fr_1fr_auto]">
                {FIELDS.map(({ field, label, required }) => {
                  const isMissing = required !== undefined && missing.includes(required)
                  return (
                    <label key={field} className="flex min-w-0 flex-col gap-1">
                      <span className="text-xs text-muted-foreground">{t(label)}</span>
                      <input
                        className={cn(rosterInputCls, isMissing && 'border-warning')}
                        placeholder={t(label)}
                        aria-label={t(label)}
                        aria-invalid={isMissing || undefined}
                        dir={field === 'uae_id' ? 'ltr' : 'auto'}
                        inputMode={field === 'uae_id' ? 'numeric' : undefined}
                        value={row[field]}
                        onChange={(e) => patch(row.key, (current) => ({ ...current, [field]: e.target.value }))}
                      />
                    </label>
                  )
                })}
                <button
                  type="button"
                  aria-label={t('permits.roster.removeRow')}
                  className="inline-flex h-11 w-11 items-center justify-center self-end rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:w-9"
                  onClick={() => onRows((current) => current.filter((other) => other.key !== row.key))}
                >
                  <Trash2 className="h-4 w-4" aria-hidden />
                </button>
              </div>
              <ScanSlot
                file={row.file}
                state={row.scan}
                document={t('permits.person.idDoc')}
                action={t('permits.person.scanId')}
                needed={!isBlankPerson(row)}
                onFile={(file) => void read(row.key, file)}
              />
            </li>
          )
        })}
      </ul>
    </div>
  )
}
