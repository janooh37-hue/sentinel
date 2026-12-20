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
import { useCompactStore } from './useCompactStore'

const KINDS = ['all', 'in', 'out', 'disposed'] as const
// Native date fields carry an intrinsic width in WebKit. Size the box, not
// the picker, and allow the range to reflow before that content can collide.
const DATE_FIELD = 'block h-auto min-h-11 min-w-0 appearance-none px-2 py-[8px] text-[max(16px,0.875rem)] leading-tight tabular-nums [&::-webkit-calendar-picker-indicator]:m-0 [&::-webkit-calendar-picker-indicator]:px-0 [&::-webkit-date-and-time-value]:text-start'

export function StoreMovementsPage() {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const compact = useCompactStore()
  const monthLabel = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    month: 'long', year: 'numeric', numberingSystem: compact ? 'latn' : undefined,
  }), [compact, i18n.language])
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
  const dateLabel = compact
    ? 'grid min-w-0 content-end gap-1 text-sm leading-tight [overflow-wrap:anywhere]'
    : 'flex min-w-0 flex-col gap-1 text-sm'
  return <StoreShell title={t('assets.store.movements.title')} description={t('assets.store.movements.description')} actions={has('store.edit') ? (
    <Link className={compact
      ? cn(buttonVariants(), 'h-auto min-h-[44px] whitespace-normal py-2 leading-tight')
      : buttonVariants({ className: 'min-h-11' })} to="/holdings/store?pick=1">
      <ArrowUpFromLine aria-hidden className={compact ? 'size-4 shrink-0' : 'me-2 size-4'} />{t('assets.store.movements.handOut')}
    </Link>
  ) : undefined}>
    <div className={compact ? '@container' : 'contents'}>
      <div className={compact ? 'store-movement-filters grid gap-2 @min-[37rem]:grid-cols-[minmax(0,1fr)_16rem]' : 'contents'}>
        <div className={compact ? 'contents' : 'flex flex-wrap items-center justify-between gap-3'}>
          <div className={compact
            ? 'store-movement-kinds grid min-w-0 grid-cols-2 gap-1.5 @min-[18rem]:grid-cols-[minmax(0,0.8fr)_minmax(0,1.05fr)_minmax(0,1.1fr)_minmax(0,1.05fr)] @min-[37rem]:flex'
            : 'flex flex-wrap gap-2'}>
            {KINDS.map(value => (
              <button
                type="button"
                key={value}
                aria-pressed={kind === value}
                onClick={() => setKind(value)}
                className={cn(
                  compact
                    ? 'inline-flex min-h-[44px] min-w-0 items-center justify-center gap-1 rounded-md border px-1 py-1.5 text-[0.8125rem] leading-tight @min-[18rem]:@max-[22rem]:flex-col @min-[37rem]:gap-2 @min-[37rem]:px-3 @min-[37rem]:text-sm'
                    : 'inline-flex min-h-11 items-center gap-2 rounded-full border px-4 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  kind === value ? 'border-primary bg-primary/10 font-semibold text-primary-text' : 'border-border text-muted-foreground hover:bg-muted',
                )}
              >
                <span className={compact ? 'min-w-0 text-balance [overflow-wrap:anywhere]' : undefined}>{t(`assets.store.movements.filter.${value}`)}</span>
                <bdi dir="ltr" className={cn('text-xs tabular-nums', compact && 'shrink-0')}>{query.isSuccess ? counts[value] : '–'}</bdi>
              </button>
            ))}
          </div>
          <label className={compact ? 'relative block min-w-0' : 'relative w-full sm:w-64'}>
            <Search aria-hidden className={cn('pointer-events-none absolute start-3 size-4 text-muted-foreground', compact ? 'top-1/2 -translate-y-1/2' : 'top-3')} />
            <span className="sr-only">{t('assets.store.movements.search')}</span>
            <Input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={t('assets.store.movements.search')} className="min-h-11 ps-9" />
          </label>
        </div>

        <fieldset className={compact
          ? 'store-movement-dates col-span-full flex min-w-0 flex-col gap-1 @min-[33rem]:flex-row @min-[33rem]:items-end @min-[33rem]:gap-2'
          : 'mt-3 flex flex-wrap items-end gap-3'}>
          <legend className={compact ? 'sr-only' : 'mb-2 text-sm font-medium'}>{t('assets.store.movements.dateRange')}</legend>
          <div className={compact ? 'grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,calc(3.5rem+84px)),1fr))] gap-[8px] @min-[33rem]:w-80' : 'contents'}>
            <label className={dateLabel}>
              {t('assets.store.movements.fromDate')}
              <bdi dir="ltr" className={compact ? 'block min-w-0' : undefined}>
                <Input ref={fromInput} dir={compact ? 'ltr' : undefined} type="date" value={from} max={to || undefined} onChange={event => setFrom(event.target.value)} className={compact ? cn(DATE_FIELD, from && 'border-primary') : 'min-h-11'} />
              </bdi>
            </label>
            <label className={dateLabel}>
              {t('assets.store.movements.toDate')}
              <bdi dir="ltr" className={compact ? 'block min-w-0' : undefined}>
                <Input dir={compact ? 'ltr' : undefined} type="date" value={to} min={from || undefined} onChange={event => setTo(event.target.value)} className={compact ? cn(DATE_FIELD, to && 'border-primary') : 'min-h-11'} />
              </bdi>
            </label>
          </div>
          {(!compact || hasDates) && (
            <Button type="button" variant="ghost" disabled={!hasDates} className={compact
              ? 'h-auto min-h-[44px] self-start whitespace-normal py-2 text-primary-text underline @min-[33rem]:self-end'
              : 'min-h-11'} onClick={event => {
              // On phones the reset control disappears. Return keyboard focus without opening a touch picker.
              if (compact && event.detail === 0) fromInput.current?.focus({ preventScroll: true })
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
      {[...groups].map(([month, movements]) => <section key={month}><h2 className={cn('mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:tracking-normal', !compact && 'mt-3')}><bdi dir="ltr">{monthLabel.format(new Date(`${month}-01T12:00:00`))}</bdi></h2><div className="overflow-hidden rounded-xl border border-border bg-card">{movements.map(movement => <MovementRow key={`${movement.kind}-${movement.id}`} movement={movement} onSelect={setSelected} />)}</div></section>)}
    </StoreQueryState><MovementDetailDialog movement={selected} open={selected !== null} onOpenChange={open => { if (!open) setSelected(null) }} />
  </StoreShell>
}
