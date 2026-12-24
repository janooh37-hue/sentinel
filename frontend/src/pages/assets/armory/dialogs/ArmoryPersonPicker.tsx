import { useEffect, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { isolateBidi } from '@/lib/useCapabilityCatalog'
import type { ArmoryPersonCandidateRead, ArmoryPeopleFilters } from '@/lib/api'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { Ltr } from '../ArmoryLtr'
import { licenceStatusKey, useArmoryLocale } from '../armoryFormat'
import { isArmoryAccessError, useArmoryPeople } from '../armoryQueries'

export type ArmoryPickerPurpose = ArmoryPeopleFilters['purpose']

interface Props {
  purpose: ArmoryPickerPurpose
  label: string
  value: ArmoryPersonCandidateRead | null
  onChange: (person: ArmoryPersonCandidateRead | null) => void
  inputRef?: React.RefObject<HTMLInputElement | null>
  disabled?: boolean
  /** Extra state shown under a selected person (warnings live in the caller). */
  describeSelected?: (person: ArmoryPersonCandidateRead) => React.ReactNode
  /** Receives a 401/403 on the people read, also while a person is selected, so the caller drops its draft. Required: every caller holds a draft. */
  onDenied: (error: unknown) => void
}

/** Editor-only employee picker over `GET /armory/people`. The server filters and orders the candidates. */
export function ArmoryPersonPicker({ purpose, label, value, onChange, inputRef, disabled = false, describeSelected, onDenied }: Props): React.JSX.Element {
  const { t, name } = useArmoryLocale()
  const id = useId()
  const ownRef = useRef<HTMLInputElement>(null)
  const ref = inputRef ?? ownRef
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [query, setQuery] = useState('')
  const debounced = useDebouncedValue(query, 250).trim()
  const filters: ArmoryPeopleFilters = { purpose, ...(debounced ? { q: debounced } : {}) }
  const people = useArmoryPeople(filters, !value && !disabled && debounced !== '')
  const denied = isArmoryAccessError(people.error) ? people.error : null
  useEffect(() => { if (denied) onDenied(denied) }, [denied, onDenied])
  const ordered = people.data ?? []
  // Results answer the debounced query. While the typed text is ahead of it,
  // they describe another search: no key or click may choose one of them.
  const stale = query.trim() !== debounced

  function choose(person: ArmoryPersonCandidateRead) {
    if (stale) return
    setQuery('')
    onChange(person)
  }
  function focusResult(index: number) {
    resultRefs.current[Math.max(0, Math.min(ordered.length - 1, index))]?.focus()
  }

  if (value) {
    return <div className="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border bg-surface-raised p-3">
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="break-words font-semibold"><bdi>{name(value.person)}</bdi></p>
        <Ltr className="text-sm text-muted-foreground">{value.person.employee_id}</Ltr>
        {describeSelected?.(value)}
      </div>
      <Button type="button" variant="secondary" className="min-h-11" disabled={disabled}
        aria-label={`${t('assets.armory.change')}: ${label}`}
        onClick={() => { onChange(null); requestAnimationFrame(() => ref.current?.focus()) }}>{t('assets.armory.change')}</Button>
    </div>
  }

  return <div className="min-w-0 space-y-2">
    <Label htmlFor={id}>{label}</Label>
    <Input ref={ref} id={id} type="search" dir="auto" autoComplete="off" disabled={disabled} className="min-h-11"
      placeholder={t('assets.armory.searchGuard')} value={query} aria-controls={`${id}-results`}
      onChange={event => setQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' && ordered.length && !stale) { event.preventDefault(); focusResult(0) }
        else if (event.key === 'Enter') { event.preventDefault(); if (ordered.length === 1) choose(ordered[0]) }
      }} />
    {query.trim() !== '' && <div id={`${id}-results`} aria-busy={stale || undefined} className="max-h-72 overflow-y-auto rounded-md border border-border">
      {(people.isPending || stale) && <p role="status" className="p-3 text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>}
      {people.isError && <div className="flex flex-wrap items-center gap-2 p-3">
        <p role="alert" className="text-sm text-destructive-text">{t('assets.armory.loadFailed')}</p>
        <Button type="button" variant="ghost" className="min-h-11" onClick={() => void people.refetch()}>{t('assets.armory.retry')}</Button>
      </div>}
      {people.data && !stale && ordered.length === 0 && <p className="p-3 text-sm text-muted-foreground">
        {debounced ? t('assets.armory.noGuardFound', { query: isolateBidi(debounced) }) : t('assets.armory.noGuardsMatch')}
      </p>}
      <ul>
        {ordered.map((row, index) => <li key={row.person.employee_id} className="border-b border-hairline last:border-0">
              <button type="button" ref={button => { resultRefs.current[index] = button }} disabled={disabled || stale}
                className="flex min-h-11 w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-start hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => choose(row)}
                onKeyDown={event => {
                  if (event.key === 'ArrowDown') { event.preventDefault(); focusResult(index + 1) }
                  else if (event.key === 'ArrowUp') { event.preventDefault(); if (index === 0) ref.current?.focus(); else focusResult(index - 1) }
                }}>
                <span className="font-medium"><bdi>{name(row.person)}</bdi></span>
                <Ltr className="text-sm text-muted-foreground">{row.person.employee_id}</Ltr>
                {purpose === 'holder' && row.licence_status !== 'valid' && <span className="text-xs text-muted-foreground">{t('assets.armory.licenceState')}: {t(licenceStatusKey(row.licence_status))}</span>}
                {purpose === 'holder' && row.course_round === null && <span className="text-xs text-muted-foreground">{t('assets.armory.noCourse')}</span>}
              </button>
        </li>)}
      </ul>
    </div>}
  </div>
}
