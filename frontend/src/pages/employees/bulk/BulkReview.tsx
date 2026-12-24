import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Pencil, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { api, type EmployeeBulkRow } from '@/lib/api'
import { BulkPlacePanel, type BulkPlace } from './BulkPlacePanel'
import { BulkRowEditor } from './BulkRowEditor'
import { FIX_FIELDS, PLACE_FIELDS, allCorrections, bulkRowName, changesUnit, isolate, keepHomeSite, placeInSiteBox, shownValue, type BulkDraft, type BulkField } from './bulkModel'
import { QuickPlace } from './QuickPlace'

const CELL = 'px-3 py-2 text-start max-md:block max-md:px-0 max-md:py-0.5'

function RowNotes({ row }: { row: EmployeeBulkRow }): React.JSX.Element | null {
  const { t } = useTranslation()
  if (row.notes.length === 0) return null
  return (
    <ul className="mt-1 text-xs text-warning">
      {row.notes.map((note) => <li key={note.code}>{t(`employees.bulk.note.${note.code}`, { id: note.detail, status: isolate(note.detail ?? ''), site: note.code === 'loaned_from' ? t(`employees.site.${note.detail}`) : undefined })}</li>)}
    </ul>
  )
}

const DETAILS = ['position', 'contact', 'nationality', 'doj', 'uae_id_no', 'uae_id_expiry', 'passport_no', 'passport_expiry', 'dob'] as const

/** What else the list says about a person: only what it has. */
function RowDetails({ row }: { row: EmployeeBulkRow }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <dl className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {DETAILS.filter((field) => row[field]).map((field) => (
        <div key={field} className="flex gap-1.5">
          <dt className="shrink-0 text-muted-foreground">{t(`employees.bulk.fields.${field}`)}</dt>
          <dd>{field === 'position' || field === 'nationality' ? <bdi>{row[field]}</bdi> : <bdi dir="ltr" className="whitespace-nowrap font-mono">{shownValue(row, field)}</bdi>}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Step 2: fix what is wrong, look over what will be added. */
export function BulkReview({ rows, unsettled, unchecked, drafts, place, adding, editing, opened, onEdit, onDraft, onPlace, onChange }: {
  rows: readonly EmployeeBulkRow[]
  /** Already in Sentinel, and still open to correct: perhaps someone else's number. */
  unsettled: (row: EmployeeBulkRow) => boolean
  /** Rows changed since the last answer: what it said about them no longer holds. */
  unchecked: ReadonlySet<number>
  drafts: ReadonlyMap<number, BulkDraft>
  /** Chosen in the panel and not applied yet. */
  place: BulkPlace
  /** Being saved. A check alone leaves everything open, to go on working. */
  adding: boolean
  /** The ready row whose editor is open, held by the page so Add can wait for it. */
  editing: number | null
  /** The one opened with its button; an editor can also open for text still to be saved. */
  opened: number | null
  onEdit: (row: number | null) => void
  onDraft: (row: number, draft: BulkDraft) => void
  onPlace: (place: BulkPlace) => void
  /** `sent` are the rows whose drafts are now part of `rows`. */
  onChange: (rows: EmployeeBulkRow[], sent?: readonly number[]) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set())
  // The duty roster's own query: it only feeds the place suggestions.
  const { data } = useQuery({
    queryKey: ['employees', 'lookup', { limit: 500 }],
    queryFn: () => api.lookupEmployees({ limit: 500 }),
  })
  const roster = data?.items ?? []
  const fix = rows.filter((row) => row.state === 'fix')
  const ready = rows.filter((row) => row.state === 'ready')
  const existing = rows.filter((row) => row.state === 'exists')
  // Most likely a mistyped number: it can be corrected here, or the person removed.
  const otherName = existing.filter(unsettled)
  // Someone ticked who then needs fixing is still meant, or the change would go to everyone.
  const selected = [...fix, ...ready].filter((row) => ticked.has(row.row))
  const allTicked = ready.every((row) => ticked.has(row.row))
  const corrections = new Map(fix.flatMap((row) => {
    const change = unchecked.has(row.row) ? null : allCorrections(row, drafts.get(row.row))
    return change ? [[row, change] as const] : []
  }))

  // Closing an editor returns to the button that opened it.
  const editorOf = useRef(editing)
  const table = useRef<HTMLTableElement>(null)
  useEffect(() => {
    const closed = editorOf.current
    editorOf.current = editing
    if (closed !== null && editing === null && document.activeElement === document.body) {
      table.current?.querySelector<HTMLElement>(`[data-edit-row="${closed}"]`)?.focus()
    }
  }, [editing])

  // A check can move a row between the two sections while someone types in it. The box is
  // drawn again there with the same id: stay in it. Leaving a box forgets it.
  const typingIn = useRef<string | null>(null)
  useEffect(() => {
    if (typingIn.current && document.activeElement === document.body) document.getElementById(typingIn.current)?.focus()
  })

  function save(next: EmployeeBulkRow): void {
    if (next.row === editing) onEdit(null)
    onChange(rows.map((row) => row.row === next.row ? keepHomeSite(row, next) : row), [next.row])
  }
  /** A place in the site box, unless a change already moved it. */
  const carried = (row: EmployeeBulkRow): BulkDraft => unchecked.has(row.row) ? {} : placeInSiteBox(row)
  /** The row with what was typed in its boxes, so that a change to many people keeps it. */
  function withDraft(row: EmployeeBulkRow, site?: string): EmployeeBulkRow {
    const draft = drafts.get(row.row)
    return keepHomeSite(row, { ...row, ...((site || draft?.site) && carried(row)), ...draft })
  }
  /** The boxes to show: those needed, and any with typed text, which is sent with the row. */
  const boxes = (row: EmployeeBulkRow, needed: (field: BulkField) => boolean): readonly BulkField[] =>
    FIX_FIELDS.filter((field) => needed(field) || drafts.get(row.row)?.[field] !== undefined)
  const editorProps = (row: EmployeeBulkRow) => ({
    row, roster, unchecked: unchecked.has(row.row), typed: drafts.get(row.row) ?? {}, disabled: adding,
    onType: (draft: BulkDraft) => onDraft(row.row, draft), onSave: save,
  })
  /** Ticked people, else everyone not in Sentinel yet, those still to fix included. */
  function applyPlace(): void {
    const chosen: BulkPlace = Object.fromEntries(Object.entries(place).map(([key, value]) => [key, value.trim()]).filter(([, value]) => value))
    const targets = new Set(selected.length > 0 ? selected : [...fix, ...ready, ...otherName])
    setTicked(new Set())
    onPlace({})
    onChange(rows.map((item) => {
      if (!targets.has(item)) return item
      const row = withDraft(item, chosen.site)
      // A post belongs to its unit: someone moved to another unit leaves the old post.
      return keepHomeSite(row, { ...row, ...(changesUnit(row, chosen.duty_unit) && { duty_post: '' }), ...chosen })
    }), [...targets].map(({ row }) => row))
  }
  function tick(row: number, on: boolean): void {
    const next = new Set(ticked)
    if (on) next.add(row)
    else next.delete(row)
    setTicked(next)
  }
  const remove = (row: EmployeeBulkRow): void => onChange(rows.filter((item) => item !== row))
  const removeButton = (row: EmployeeBulkRow): React.JSX.Element => {
    const name = bulkRowName(row, i18n.language)
    return (
    <Button type="button" variant="ghost" className="size-11 shrink-0 p-0" disabled={adding} onClick={() => remove(row)}
      aria-label={name ? t('employees.bulk.remove', { name }) : t('employees.bulk.removeRow', { row: row.row })}>
      <X className="size-4" aria-hidden />
    </Button>
    )
  }

  return (
    <div className="space-y-6"
      onFocus={(event) => { typingIn.current = event.target.id || null }}
      onBlur={(event) => { if (document.activeElement !== event.target) typingIn.current = null }}
    >
      {fix.length + ready.length + otherName.length > 0 && (
        <BulkPlacePanel place={place} onPlace={onPlace} selected={selected.length} total={fix.length + ready.length + otherName.length} roster={roster} disabled={adding || editing !== null} onApply={applyPlace} onClear={() => setTicked(new Set())} />
      )}
      {fix.length > 0 && (
        <section aria-labelledby="bulk-fix-heading">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 id="bulk-fix-heading" className="text-base font-bold">{t('employees.bulk.fixTitle', { count: fix.length })}</h2>
            {corrections.size > 1 && (
              <Button type="button" variant="secondary" className="min-h-11" disabled={adding || editing !== null}
                onClick={() => onChange(rows.map((row) => corrections.has(row) ? { ...withDraft(row), ...corrections.get(row) } : row), [...corrections.keys()].map(({ row }) => row))}>
                {t('employees.bulk.move.all', { total: corrections.size })}
              </Button>
            )}
          </div>
          <ul className="divide-y divide-hairline rounded-lg border border-border bg-surface">
            {fix.map((row) => (
              <li key={row.row} className="p-4">
                <div className="mb-2 flex items-start justify-between gap-2">
                  <div className="min-w-0 wrap-anywhere">
                    <p className="flex flex-wrap items-baseline gap-x-2 font-semibold"><bdi>{bulkRowName(row, i18n.language) || t('employees.bulk.noName')}</bdi>{row.id && <bdi dir="ltr" className="font-mono text-sm font-normal text-muted-foreground">{row.id}</bdi>}</p>
                    <p className="text-xs text-muted-foreground">{t('employees.bulk.rowNumber', { row: row.row })}</p>
                    <RowNotes row={row} />
                  </div>
                  {removeButton(row)}
                </div>
                <BulkRowEditor {...editorProps(row)} fields={boxes(row, (field) => row.issues.some((issue) => issue.field === field || issue.belongs === field))} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {ready.length > 0 && (
        <section aria-labelledby="bulk-ready-heading">
          <h2 id="bulk-ready-heading" className="mb-2 text-base font-bold">{t('employees.bulk.readyTitle', { count: ready.length })}</h2>
          <label className="mb-2 flex min-h-11 w-fit items-center gap-3 px-3 text-sm md:hidden">
            <input type="checkbox" className="size-5 accent-primary" checked={allTicked} disabled={adding} onChange={(event) => setTicked(new Set(event.target.checked ? ready.map(({ row }) => row) : []))} />
            {t('employees.bulk.selectAll')}
          </label>
          <div className="overflow-x-auto rounded-lg border border-border bg-surface">
            <table ref={table} className="w-full text-sm max-md:block">
              <thead className="border-b border-border text-xs text-muted-foreground max-md:sr-only">
                <tr>
                  <th scope="col" className="w-11 ps-1 max-md:hidden">
                    <label className="grid size-11 place-items-center"><input type="checkbox" className="size-4 accent-primary" aria-label={t('employees.bulk.selectAll')} checked={allTicked} disabled={adding} onChange={(event) => setTicked(new Set(event.target.checked ? ready.map(({ row }) => row) : []))} /></label>
                  </th>
                  {(['id', 'name', 'site'] as const).map((field) => (
                    <th key={field} scope="col" className="px-3 py-2 text-start font-semibold">{t(`employees.bulk.fields.${field}`)}</th>
                  ))}
                  <th scope="col" className="w-[60%] min-w-[26rem] px-3 py-2 text-start font-semibold">
                    <span className="grid grid-cols-3 gap-2">{PLACE_FIELDS.map((field) => <span key={field}>{t(`employees.bulk.fields.${field}`)}</span>)}</span>
                  </th>
                  <th scope="col"><span className="sr-only">{t('employees.bulk.actions')}</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hairline max-md:block">
                {ready.map((row) => editing === row.row ? (
                  <tr key={row.row} className="max-md:block"><td colSpan={6} className="p-4 max-md:block"><BulkRowEditor {...editorProps(row)} focusFirst={opened === row.row} onCancel={() => { onDraft(row.row, {}); onEdit(null) }} /></td></tr>
                ) : (
                  <tr key={row.row} className="align-top wrap-anywhere max-md:relative max-md:block max-md:p-4 max-md:pe-28 max-md:ps-14">
                    <td className="ps-1 max-md:absolute max-md:start-1 max-md:top-2">
                      <label className="grid size-11 place-items-center"><input type="checkbox" className="size-4 accent-primary max-md:size-5" aria-label={t('employees.bulk.select', { name: bulkRowName(row, i18n.language) })} checked={ticked.has(row.row)} disabled={adding} onChange={(event) => tick(row.row, event.target.checked)} /></label>
                    </td>
                    <td className={`${CELL} whitespace-nowrap font-mono`}><bdi dir="ltr">{row.id}</bdi></td>
                    <td className={CELL}>
                      <span className="block font-semibold"><bdi>{bulkRowName(row, i18n.language)}</bdi></span>
                      {row.name_ar && <span className="block text-xs text-muted-foreground"><bdi>{i18n.language.startsWith('ar') ? row.name_en : row.name_ar}</bdi></span>}
                      <RowNotes row={row} />
                    </td>
                    <td className={`${CELL} font-medium md:whitespace-nowrap`}>{t(`employees.site.${row.site}`)}</td>
                    <td className={`${CELL} max-md:-me-24 max-md:py-2`}><QuickPlace row={row} roster={roster} disabled={adding || editing !== null} onSave={save} onLeft={(typed) => onDraft(row.row, typed)} /><RowDetails row={row} /></td>
                    <td className="py-1 pe-1 max-md:absolute max-md:end-2 max-md:top-2">
                      <div className="flex justify-end">
                        <Button type="button" variant="ghost" className="size-11 shrink-0 p-0" disabled={adding || editing !== null} onClick={() => onEdit(row.row)} data-edit-row={row.row}
                          aria-label={t('employees.bulk.edit', { name: bulkRowName(row, i18n.language) })}>
                          <Pencil className="size-4" aria-hidden />
                        </Button>
                        {removeButton(row)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {existing.length > 0 && (
        <details className="rounded-lg border border-border bg-surface" open={otherName.length > 0 || undefined}>
          <summary className="min-h-11 cursor-pointer content-center px-4 py-2 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">{t('employees.bulk.existingTitle', { count: existing.length })}</summary>
          {otherName.length > 0 && (
            <ul className="divide-y divide-hairline border-t border-hairline">
              {otherName.map((row) => (
                <li key={row.row} className="p-4">
                  <div className="mb-2 flex items-start justify-between gap-2">
                    <div className="min-w-0 wrap-anywhere"><p className="font-semibold"><bdi>{bulkRowName(row, i18n.language) || t('employees.bulk.noName')}</bdi></p><RowNotes row={row} /></div>
                    {removeButton(row)}
                  </div>
                  <BulkRowEditor {...editorProps(row)} fields={boxes(row, (field) => field === 'id')} />
                </li>
              ))}
            </ul>
          )}
          <ul className="grid gap-x-6 gap-y-1 border-t border-hairline px-4 py-3 text-sm text-muted-foreground sm:grid-cols-2 lg:grid-cols-3">
            {existing.filter((row) => !unsettled(row)).map((row) => <li key={row.row} className="flex min-w-0 gap-2 wrap-anywhere"><bdi dir="ltr" className="shrink-0 font-mono">{row.id}</bdi><div className="min-w-0"><bdi>{bulkRowName(row, i18n.language)}</bdi><RowNotes row={row} /></div></li>)}
          </ul>
        </details>
      )}
    </div>
  )
}
