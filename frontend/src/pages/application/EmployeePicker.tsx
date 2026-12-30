/**
 * EmployeePicker — searchable combobox for the form-card Employee field.
 *
 * Calls GET /api/v1/employees/lookup?q=... for restricted service lookup by
 * default; a caller with its own narrower lookup passes it as `source`.
 * On select, propagates the employee id upward.
 *
 * Visual vocabulary is TAMM (spec §6.8): 10px×14px input padding, 10px
 * radius, hairline border, primary-soft focus ring.
 *
 * Keyboard: ArrowDown/ArrowUp move a visually-highlighted option (tracked via
 * `aria-activedescendant`, not real DOM focus — focus stays in the input).
 * Enter selects the highlighted option (or the only result when nothing is
 * highlighted) and blocks form submission while the popup is open. Escape
 * closes without changing the selection. Clicking or typing in the focused
 * input reopens the popup after a pick, so multi-add callers can keep adding.
 * Pointer and keyboard selection both funnel through `selectRow` so behavior
 * stays identical either way.
 */

import { useEffect, useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { User } from 'lucide-react'

import { useRecordEmployee } from '@/components/application/recordEmployees'
import { api } from '@/lib/api'
import { Skeleton } from '@/components/ui/skeleton'
import { pickEmployeeName } from '@/lib/employeeName'
import { cn } from '@/lib/utils'

/** What a picker row shows: the G number, names, and the department when the source has it. */
export interface EmployeePickerRow {
  id: string
  name_en: string
  name_ar?: string | null
  department?: string | null
}

const NO_ROWS: readonly EmployeePickerRow[] = []

type PickerKeyPrefix = string | readonly [string, ...(string | number)[]]

/** Where the picker searches and how it resolves the selected id. */
export interface EmployeePickerSource {
  /** Query-key prefixes; scoped sources can include a session partition. */
  searchKey: PickerKeyPrefix
  selectedKey: PickerKeyPrefix
  /** Optional interval in milliseconds while the search is open. */
  refetchInterval?: number
  search: (q: string | undefined) => Promise<{ items: EmployeePickerRow[] }>
  get: (id: string) => Promise<EmployeePickerRow>
}

const SERVICE_LOOKUP: EmployeePickerSource = {
  searchKey: 'employees-picker',
  selectedKey: 'employee-lookup',
  search: (q) => api.lookupEmployees({ q, limit: 50 }),
  get: api.getEmployeeLookup,
}

interface EmployeePickerProps {
  selectedId: string | null
  onSelect: (id: string | null) => void
  /** Accessible name for the combobox input. Defaults to a translated
   * generic label — pass one when a field needs a more specific name
   * (e.g. "Link to employee" vs. just "Employee"). */
  ariaLabel?: string
  inputId?: string
  ariaDescribedBy?: string
  ariaInvalid?: boolean
  required?: boolean
  autoFocus?: boolean
  clearSelectionOnSearch?: boolean
  /** Employees a multi-add caller already holds; they are left out of results. */
  excludeIds?: ReadonlySet<string>
  source?: EmployeePickerSource
}

export function EmployeePicker({
  selectedId,
  onSelect,
  ariaLabel,
  inputId,
  ariaDescribedBy,
  ariaInvalid,
  required,
  autoFocus,
  clearSelectionOnSearch,
  excludeIds,
  source = SERVICE_LOOKUP,
}: EmployeePickerProps): React.JSX.Element {
  const { searchKey, selectedKey, search, get, refetchInterval } = source
  const { t, i18n } = useTranslation()
  const listboxId = useId()

  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  const {
    data,
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: typeof searchKey === 'string' ? [searchKey, query] : [...searchKey, query],
    queryFn: () => search(query.trim() || undefined),
    enabled: open,
    refetchInterval: open ? refetchInterval : false,
    staleTime: 15_000,
  })

  const { data: selectedData, isError: selectedError } = useQuery({
    queryKey: typeof selectedKey === 'string' ? [selectedKey, selectedId] : [...selectedKey, selectedId],
    queryFn: () => get(selectedId!),
    enabled: !!selectedId,
    staleTime: 30_000,
  })

  const recorded = useRecordEmployee(selectedId)
  const selected = selectedError ? recorded : selectedData ?? recorded

  const found = isLoading || isError ? NO_ROWS : data?.items ?? NO_ROWS
  const rows = excludeIds?.size ? found.filter((row) => !excludeIds.has(row.id)) : found
  const activeIndex = activeId === null ? -1 : rows.findIndex((row) => row.id === activeId)

  useEffect(() => {
    if (open && activeIndex >= 0) {
      document.getElementById(`${listboxId}-opt-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' })
    }
  }, [activeIndex, listboxId, open])

  function selectRow(id: string | null): void {
    inputRef.current?.focus()
    onSelect(id)
    setOpen(false)
    setQuery('')
    setActiveId(null)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const down = e.key === 'ArrowDown'
      if (!open) {
        if (down) setOpen(true)
        return
      }
      if (rows.length > 0) {
        const next = down ? (activeIndex + 1) % rows.length : activeIndex <= 0 ? rows.length - 1 : activeIndex - 1
        setActiveId(rows[next]!.id)
      }
      return
    }
    if (e.key === 'Enter') {
      if (!open) return
      // Block accidental form submission while the popup is open, whether
      // or not an option is currently highlighted.
      e.preventDefault()
      const row = activeId !== null ? rows[activeIndex] : rows.length === 1 ? rows[0] : undefined
      if (row) selectRow(row.id)
      return
    }
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        setOpen(false)
        setActiveId(null)
      }
    }
  }

  function openList(): void {
    setOpen(true)
    setQuery('')
    setActiveId(null)
  }

  const selectedLabel = selected
    ? `${pickEmployeeName(selected, i18n.language)} — ${selected.id}`
    : selectedError
      ? `${selectedId} — ${t('application.employeePicker.selectedLoadError')}`
      : ''

  return (
    <div
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false)
          setActiveId(null)
        }
      }}
    >
      <div data-employee-picker-field="" className="flex items-center gap-2 rounded-lg border border-hairline bg-surface px-3.5 py-2 focus-within:border-primary focus-within:ring-[3px] focus-within:ring-primary/15">
        <User className="h-4 w-4 shrink-0 text-muted-foreground" />
        <input
          ref={inputRef}
          autoFocus={autoFocus}
          id={inputId}
          type="text"
          dir="auto"
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={
            open && rows[activeIndex] ? `${listboxId}-opt-${activeIndex}` : undefined
          }
          aria-label={ariaLabel ?? t('application.employeePicker.defaultAriaLabel')}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
          aria-required={required}
          autoComplete="off"
          placeholder={t('application.employeePicker.placeholder')}
          value={open ? query : selectedLabel}
          onFocus={() => {
            if (!open) openList()
          }}
          onClick={() => {
            if (!open) openList()
          }}
          onChange={(e) => {
            // Typing while closed reopens the list; the closed input shows the
            // selected label, so search only what was typed after it.
            const value = e.target.value
            const typed =
              !open && selectedLabel && value.startsWith(selectedLabel)
                ? value.slice(selectedLabel.length)
                : value
            if (clearSelectionOnSearch && selectedId !== null) onSelect(null)
            setQuery(typed)
            setOpen(true)
            setActiveId(null)
          }}
          onKeyDown={onKeyDown}
          data-employee-picker-input=""
          className="min-w-0 flex-1 bg-transparent text-[0.86em] text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        {selectedId && !open && (
          <button
            type="button"
            onClick={() => selectRow(null)}
            className="text-[0.86em] text-muted-foreground hover:text-foreground"
            aria-label={t('application.employeePicker.clearSelection')}
          >
            ×
          </button>
        )}
      </div>

      {open && (
        <div
          className="absolute z-50 mt-1 max-h-60 w-full overflow-auto rounded-lg border border-hairline bg-surface py-1 shadow-lg"
        >
          <div id={listboxId} role="listbox">
            {rows.map((row, index) => (
              <button
                key={row.id}
                id={`${listboxId}-opt-${index}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={row.id === selectedId}
                dir="auto"
                className={cn(
                  'flex w-full cursor-pointer flex-col px-3 py-2 text-start text-[0.86em] hover:bg-surface-tinted',
                  row.id === selectedId && 'bg-primary-soft text-primary',
                  row.id === activeId && 'bg-surface-tinted',
                )}
                onMouseEnter={() => setActiveId(row.id)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectRow(row.id)}
              >
                <span className="font-medium">{pickEmployeeName(row, i18n.language)}</span>
                <span className="font-mono text-[0.72em] text-muted-foreground">
                  {row.id}
                  {row.department ? ` · ${row.department}` : ''}
                </span>
              </button>
            ))}
          </div>
          {isLoading ? (
            <div className="flex flex-col gap-1 px-3 py-2">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex flex-col gap-1 py-1">
                  <Skeleton className="h-3 w-32" />
                  <Skeleton className="h-2.5 w-20" />
                </div>
              ))}
            </div>
          ) : isError ? (
            <div className="flex items-center justify-between gap-2 px-3 py-2 text-[0.86em] text-destructive" role="alert">
              <span>{t('application.employeePicker.error')}</span>
              <button
                type="button"
                onClick={() => {
                  inputRef.current?.focus()
                  void refetch()
                }}
                className="shrink-0 font-medium underline"
              >
                {t('common.retry')}
              </button>
            </div>
          ) : rows.length === 0 ? (
            <div className="px-3 py-2 text-[0.86em] text-muted-foreground">
              {t('common.noResults')}
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
