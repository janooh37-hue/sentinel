import { useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowUpFromLine, Search } from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Input } from '@/components/ui/input'
import { api, type StoreMovementRead } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { MovementDetailDialog, MovementRow } from './components/MovementRow'
import { StoreQueryState } from './StoreQueryState'
import { StoreShell } from './StoreShell'
import { storeKeys } from './storeUtils'

const KINDS = ['all', 'in', 'out', 'disposed'] as const
// Native date fields carry an intrinsic width in WebKit. Size the box, not
// the picker, and allow the range to reflow before that content can collide.
const DATE_FIELD = 'block h-auto min-h-11 min-w-0 appearance-none px-2 py-[8px] text-[max(16px,0.875rem)] leading-tight tabular-nums [&::-webkit-calendar-picker-indicator]:m-0 [&::-webkit-calendar-picker-indicator]:px-0 [&::-webkit-date-and-time-value]:text-start'

export function StoreMovementsPage() {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const [kind, setKind] = useState<(typeof KINDS)[number]>('all')
  const [search, setSearch] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [selected, setSelected] = useState<StoreMovementRead | null>(null)
  const fromInput = useRef<HTMLInputElement>(null)
  const query = useQuery({
    queryKey: from || to ? [...storeKeys.movements, { from, to }] : storeKeys.movements,
    queryFn: () => api.listStoreMovements({ from: from || undefined, to: to || undefined }),
  })
  const rows = useMemo(() => query.data ?? [], [query.data])
  const counts = useMemo(() => {
    const counts = { all: rows.length, in: 0, out: 0, disposed: 0 }
    for (const row of rows) counts[row.kind]++
    return counts
  }, [rows])
  const groups = useMemo(() => {
    const grouped = new Map<string, StoreMovementRead[]>()
    const q = search.trim().toLocaleLowerCase()
    for (const row of rows) {
      if (kind !== 'all' && row.kind !== kind) continue
      if (q && ![row.taken_by, row.note, row.recorded_by_name, row.recorded_by_name_ar, ...row.lines.flatMap(line => [line.item_code, line.item_name_en, line.item_name_ar])].some(value => value?.toLocaleLowerCase().includes(q))) continue
      const month = row.on.slice(0, 7)
      const group = grouped.get(month)
      if (group) group.push(row)
      else grouped.set(month, [row])
    }
    return grouped
  }, [rows, kind, search])
  const resultCount = [...groups.values()].reduce((total, group) => total + group.length, 0)
  const hasDates = Boolean(from || to)
  const filtered = kind !== 'all' || !!search.trim() || hasDates
  const emptyMessage = t(`assets.store.movements.${filtered ? 'empty' : 'trueEmpty'}`)
  return <StoreShell title={t('assets.store.movements.title')} description={t('assets.store.movements.description')} actions={has('store.edit') ? (
    <Link className={cn(buttonVariants(), 'h-auto min-h-[44px] whitespace-normal py-2 leading-tight')} to="/holdings/store?pick=1">
      <ArrowUpFromLine aria-hidden className="size-4 shrink-0" />{t('assets.store.movements.handOut')}
    </Link>
  ) : undefined}>
    <div className="@container">
      <div className="store-movement-filters grid gap-2 @min-[37rem]:grid-cols-[minmax(0,1fr)_16rem]">
        <div className="store-movement-kinds grid min-w-0 grid-cols-2 gap-1.5 @min-[18rem]:grid-cols-[minmax(0,0.8fr)_minmax(0,1.05fr)_minmax(0,1.1fr)_minmax(0,1.05fr)] @min-[37rem]:flex">
          {KINDS.map(value => (
            <button
              type="button"
              key={value}
              aria-pressed={kind === value}
              onClick={() => setKind(value)}
              className={cn(
                'inline-flex min-h-[44px] min-w-0 items-center justify-center gap-1 rounded-md border px-1 py-1.5 text-[0.8125rem] leading-tight @min-[18rem]:@max-[22rem]:flex-col @min-[37rem]:gap-2 @min-[37rem]:px-3 @min-[37rem]:text-sm',
                kind === value ? 'border-primary bg-primary/10 font-semibold text-primary-text' : 'border-border text-muted-foreground hover:bg-muted',
              )}
            >
              <span className="min-w-0 text-balance [overflow-wrap:anywhere]">{t(`assets.store.movements.filter.${value}`)}</span>
              <bdi dir="ltr" className="shrink-0 text-xs tabular-nums">{query.isSuccess ? counts[value] : '–'}</bdi>
            </button>
          ))}
        </div>
        <label className="relative block min-w-0">
          <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <span className="sr-only">{t('assets.store.movements.search')}</span>
          <Input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={t('assets.store.movements.search')} className="min-h-11 ps-9" />
        </label>

        <fieldset className="store-movement-dates col-span-full flex min-w-0 flex-col gap-1 @min-[33rem]:flex-row @min-[33rem]:items-end @min-[33rem]:gap-2">
          <legend className="sr-only">{t('assets.store.movements.dateRange')}</legend>
          <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,calc(3.5rem+84px)),1fr))] gap-[8px] @min-[33rem]:w-80">
            <label className="grid min-w-0 content-end gap-1 text-sm leading-tight [overflow-wrap:anywhere]">
              {t('assets.store.movements.fromDate')}
              <Input ref={fromInput} dir="ltr" type="date" value={from} max={to || undefined} onChange={event => setFrom(event.target.value)} className={cn(DATE_FIELD, from && 'border-primary')} />
            </label>
            <label className="grid min-w-0 content-end gap-1 text-sm leading-tight [overflow-wrap:anywhere]">
              {t('assets.store.movements.toDate')}
              <Input dir="ltr" type="date" value={to} min={from || undefined} onChange={event => setTo(event.target.value)} className={cn(DATE_FIELD, to && 'border-primary')} />
            </label>
          </div>
          {hasDates && (
            <Button type="button" variant="ghost" className="h-auto min-h-[44px] self-start whitespace-normal py-2 text-primary-text underline @min-[33rem]:self-end" onClick={event => {
              // The reset control disappears. Return keyboard focus without opening a touch picker.
              if (event.detail === 0) fromInput.current?.focus({ preventScroll: true })
              setFrom('')
              setTo('')
            }}>
              {t('assets.store.movements.clearDates')}
            </Button>
          )}
        </fieldset>
      </div>
    </div>
    <p role="status" aria-live="polite" aria-atomic="true" className="sr-only">{query.isSuccess && (resultCount ? <Trans i18nKey="assets.store.movements.recordCount" count={resultCount} components={{ count: <bdi dir="ltr" /> }} /> : emptyMessage)}</p>
    <StoreQueryState isPending={query.isPending} error={query.error} onRetry={() => { void query.refetch() }} isEmpty={groups.size === 0} emptyMessage={emptyMessage} emptyDescription={t(`assets.store.movements.${filtered ? 'filteredEmptyDescription' : 'trueEmptyDescription'}`)}>
      {[...groups].map(([month, movements]) => <section key={month}><h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:tracking-normal"><bdi dir="ltr">{new Intl.DateTimeFormat(i18n.language, { month: 'long', year: 'numeric', numberingSystem: 'latn' }).format(new Date(`${month}-01T12:00:00`))}</bdi></h2><div className="overflow-hidden rounded-xl border border-border bg-card">{movements.map(movement => <MovementRow key={`${movement.kind}-${movement.id}`} movement={movement} onSelect={setSelected} />)}</div></section>)}
    </StoreQueryState><MovementDetailDialog movement={selected} open={selected !== null} onOpenChange={open => { if (!open) setSelected(null) }} />
  </StoreShell>
}
