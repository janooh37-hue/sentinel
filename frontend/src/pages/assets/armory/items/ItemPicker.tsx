import { Search } from 'lucide-react'
import { useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import type { ArmoryItemRef } from '@/lib/api'

import { nameKey, useArmoryLocale } from '../armoryFormat'
import { ArmoryArt } from './ArmoryArt'

interface Props {
  /** The items still free to choose. */
  items: readonly ArmoryItemRef[]
  value: ArmoryItemRef | null
  onChange(item: ArmoryItemRef): void
}

/** Choose one item: type part of its name, or scroll the whole list. The chosen item stays until another replaces it. */
export function ItemPicker({ items, value, onChange }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const changeRef = useRef<HTMLButtonElement>(null)
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [query, setQuery] = useState('')
  const [changing, setChanging] = useState(false)
  const needle = nameKey(query)
  const shown = needle ? items.filter(item => nameKey(item.name).includes(needle)) : items

  function choose(item: ArmoryItemRef) {
    setQuery('')
    setChanging(false)
    onChange(item)
    requestAnimationFrame(() => changeRef.current?.focus())
  }
  function focusResult(index: number) {
    resultRefs.current[Math.min(shown.length - 1, index)]?.focus()
  }

  const chosen = value && <div className="flex min-w-0 items-center gap-3">
    <ArmoryArt drawing={value.drawing} className="h-9 w-11 shrink-0" />
    <p className="min-w-0 flex-1 font-semibold wrap-anywhere"><bdi>{value.name}</bdi></p>
    <Button ref={changeRef} type="button" variant="secondary" className="min-h-11" aria-label={`${t('assets.armory.change')}: ${value.name}`} aria-expanded={changing}
      onClick={() => {
        setQuery('')
        setChanging(!changing)
        if (!changing) requestAnimationFrame(() => inputRef.current?.focus())
      }}>{t('assets.armory.change')}</Button>
  </div>
  if (chosen && !changing) return <div className="min-w-0 flex-1">{chosen}</div>

  return <div className="min-w-0 flex-1 space-y-2">
    {chosen}
    <Label htmlFor={id}>{t('assets.armory.item')}</Label>
    <div className="relative">
      <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input ref={inputRef} id={id} type="search" autoComplete="off" className="min-h-11 ps-9" placeholder={t('assets.armory.filterItems')}
        value={query} aria-controls={`${id}-results`} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'ArrowDown') { event.preventDefault(); focusResult(0) }
          else if (event.key === 'Enter' && shown.length === 1) { event.preventDefault(); choose(shown[0]) }
        }} />
    </div>
    <div id={`${id}-results`} className="max-h-56 overflow-y-auto rounded-md border border-border empty:hidden">
      {items.length > 0 && shown.length === 0 && <p role="status" className="p-3 text-sm text-muted-foreground">{t('assets.armory.noItemsFound')}</p>}
      {shown.length > 0 && <ul className="divide-y divide-hairline">
        {shown.map((item, index) => <li key={item.id}>
          <button type="button" ref={button => { resultRefs.current[index] = button }} onClick={() => choose(item)}
            className="flex min-h-11 w-full items-center gap-3 px-3 py-1 text-start text-sm hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onKeyDown={event => {
              if (event.key === 'ArrowDown') { event.preventDefault(); focusResult(index + 1) }
              else if (event.key === 'ArrowUp') { event.preventDefault(); if (index === 0) inputRef.current?.focus(); else focusResult(index - 1) }
            }}>
            <ArmoryArt drawing={item.drawing} className="h-8 w-10 shrink-0" /><bdi className="min-w-0 font-medium wrap-anywhere">{item.name}</bdi>
          </button>
        </li>)}
      </ul>}
    </div>
  </div>
}
