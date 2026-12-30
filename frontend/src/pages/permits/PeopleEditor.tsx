/**
 * PeopleEditor — the people being added to a permit: typed, pasted from a spreadsheet,
 * or read from several ID cards at once. Each row says which fields and which ID scan
 * it still needs. Used by the permit form and by "add people" in the detail dialog.
 */
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'

import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { accessGuard } from '@/lib/lostAccess'
import { RosterSuggestions, RosterTools } from './RosterTools'
import { ScanSlot } from './ScanSlot'
import {
  PERSON_SCAN_FIELDS,
  acceptOffered,
  finishScan,
  isBlankPerson,
  missingFields,
  newPerson,
  offeredBy,
  parsePastedPeople,
  startScan,
  type PersonField,
  type PersonRow,
  type RowsUpdate,
} from './rosterRows'
import { useScanQueue } from './useScanQueue'

export const rosterInputCls =
  'h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9'

const SUGGESTED = ['nationality', 'role'] as const

async function readId(qc: QueryClient, file: File): Promise<(row: PersonRow) => PersonRow> {
  const refused = accessGuard(qc)
  try {
    const result = await api.scanEmiratesId(file)
    const found = [result.name, result.uae_id].filter(Boolean).length
    const state = found === 2 ? 'read' : found === 1 ? 'partial' : 'failed'
    return (row) => finishScan(row, file, state, PERSON_SCAN_FIELDS, result)
  } catch (err) {
    if (refused(err)) throw err
    // The scan is still attached; only the reading failed.
    return (row) => finishScan(row, file, 'failed', PERSON_SCAN_FIELDS)
  }
}

/** The columns of the letter's people table, in its order. */
const FIELDS: { field: 'name' | 'uae_id' | 'role' | 'nationality'; label: string; required?: PersonField }[] = [
  { field: 'name', label: 'permits.person.name', required: 'name' },
  { field: 'uae_id', label: 'permits.person.uaeId', required: 'uaeId' },
  { field: 'nationality', label: 'permits.person.nationality' },
  { field: 'role', label: 'permits.person.role', required: 'role' },
]

export function PeopleEditor({
  rows,
  onRows,
  pasted,
  onPasted,
  locked,
}: {
  rows: PersonRow[]
  onRows: RowsUpdate<PersonRow>
  /** Text pasted but not added yet. The parent holds it, so it can say it is still there. */
  pasted: string
  onPasted: (text: string) => void
  /** Rows being saved: they leave the list once saved, so they cannot be changed now. */
  locked?: readonly PersonRow[]
}): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const suggestId = useId()
  const queue = useScanQueue<PersonRow>({
    onRows,
    blank: newPerson,
    isBlank: isBlankPerson,
    start: (row, file) => startScan(row, file, PERSON_SCAN_FIELDS),
    read: (file) => readId(qc, file),
  })
  const patch = (key: string, field: 'name' | 'uae_id' | 'role' | 'nationality', value: string): void =>
    onRows((current) => current.map((row) => (row.key === key ? { ...row, [field]: value } : row)))

  return (
    <RosterTools
      labels={{
        scan: t('permits.roster.scanMany'),
        paste: t('permits.roster.paste'),
        pasteHelp: t('permits.roster.pasteHelp'),
        pasteAdd: t('permits.roster.pasteAdd'),
        add: t('permits.form.addRow'),
      }}
      pasted={pasted}
      onPasted={onPasted}
      onPaste={() => {
        const people = parsePastedPeople(pasted)
        if (people.length) onRows((current) => [...current.filter((row) => !isBlankPerson(row)), ...people])
      }}
      onFiles={queue.readMany}
      onAdd={() => onRows((current) => [...current, newPerson()])}
    >
      <RosterSuggestions id={suggestId} fields={SUGGESTED} />
      <ul className="flex flex-col gap-2.5">
        {rows.map((row) => {
          const missing = missingFields(row)
          return (
            <li key={row.key} className="rounded-lg border border-border p-2.5">
              <fieldset disabled={locked?.some((other) => other.key === row.key)} className="min-w-0">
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
                          list={field === 'role' || field === 'nationality' ? `${suggestId}-${field}` : undefined}
                          onChange={(e) => patch(row.key, field, e.target.value)}
                        />
                      </label>
                    )
                  })}
                  <button
                    type="button"
                    aria-label={t('permits.roster.removeRow')}
                    className="inline-flex h-11 w-11 items-center justify-center self-end rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:h-9 md:w-9"
                    onClick={() => {
                      queue.drop(row.key)
                      onRows((current) => current.filter((other) => other.key !== row.key))
                    }}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden />
                  </button>
                </div>
                <ScanSlot
                  file={row.file}
                  attached={Boolean(row.docName)}
                  state={row.scan}
                  document={t('permits.person.idDoc')}
                  action={t('permits.person.scanId')}
                  needed={!isBlankPerson(row)}
                  offered={offeredBy(row).map(([, value]) => value)}
                  onAccept={() => onRows((current) => current.map((other) => (other.key === row.key ? acceptOffered(other) : other)))}
                  onFile={(file) => queue.pick(row.key, file)}
                />
              </fieldset>
            </li>
          )
        })}
      </ul>
    </RosterTools>
  )
}
