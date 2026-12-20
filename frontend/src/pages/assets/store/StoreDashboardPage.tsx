import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowDownToLine, Boxes, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { api, type StoreItemRead, type StoreMovementRead } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { StoreShell } from './StoreShell'
import { StoreItemDialog } from './components/StoreItemDialog'
import { StoreQueryState } from './StoreQueryState'
import { canOpenHqMaterialRequest, openHqMaterialRequest } from './hqRequest'
import { itemName, storeKeys } from './storeUtils'
import { StoreQuantity } from './components/RecordParts'
import { StoreShelves } from './components/StoreShelves'
import { statusByItem, stockByItem, type ShelfFilter, type ShelfStatus } from './components/storeShelfModel'
import { HandoverTray, type HandoverDraft } from './components/HandoverTray'
import { ItemDrawer } from './components/ItemDrawer'
import { MovementRow, MovementDetailDialog } from './components/MovementRow'
import { DisposalDialog } from './components/DisposalDialog'

const ns = 'assets.store.dashboard.'

function Run({ children }: { children: ReactNode }) {
  return <bdi dir="ltr" className="font-mono tabular-nums">{children}</bdi>
}

/** The same labelled values become cards on phones and columns on desktops. */
function Records({ title, headers, rows, empty, mobile }: {
  title: string
  headers: string[]
  rows: { key: string | number; cells: ReactNode[] }[]
  empty: string
  mobile: boolean
}) {
  return <section aria-label={title} className="space-y-3">
    <h2 className="text-lg font-semibold">{title}</h2>
    {rows.length === 0 ? <p className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">{empty}</p>
      : mobile ? <div className="space-y-3">{rows.map(row => <dl key={row.key} className="space-y-3 rounded-xl border border-border bg-surface p-4">{row.cells.map((cell, index) => <div key={headers[index]} className="flex flex-wrap items-baseline justify-between gap-2"><dt className="text-sm text-muted-foreground">{/^\d{4}-\d{2}$/.test(headers[index]) ? <Run>{headers[index]}</Run> : headers[index]}</dt><dd className="text-sm">{cell}</dd></div>)}</dl>)}</div>
        : <Table aria-label={title}><TableHeader><TableRow className="motion-reduce:transition-none">{headers.map(header => <TableHead key={header} scope="col">{/^\d{4}-\d{2}$/.test(header) ? <Run>{header}</Run> : header}</TableHead>)}</TableRow></TableHeader><TableBody>{rows.map(row => <TableRow key={row.key} className="motion-reduce:transition-none">{row.cells.map((cell, index) => <TableCell key={headers[index]}>{cell}</TableCell>)}</TableRow>)}</TableBody></Table>}
  </section>
}

export function StoreDashboardPage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { has } = useCapabilities()
  const mobile = useIsMobile()
  const [search, setSearch] = useSearchParams()
  const editable = has('store.edit')
  const picking = editable && search.get('pick') === '1'
  const [picked, setPicked] = useState<Record<number, number>>({})
  const [filter, setFilter] = useState<ShelfFilter>('all')
  const [selected, setSelected] = useState<StoreItemRead | null>(null)
  const itemOpener = useRef<HTMLButtonElement>(null)
  const handOutOpener = useRef<HTMLButtonElement>(null)
  const wasPicking = useRef(picking)
  useEffect(() => {
    if (wasPicking.current && !picking) handOutOpener.current?.focus()
    wasPicking.current = picking
  }, [picking])
  const [handoverDraft, setHandoverDraft] = useState<HandoverDraft>({ takenBy: '', note: '' })
  const [movement, setMovement] = useState<StoreMovementRead | null>(null)
  const [disposal, setDisposal] = useState(false)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const query = useQuery({ queryKey: storeKeys.dashboard, queryFn: api.getStoreDashboard })
  // The dashboard omits healthy items without usage; only the catalogue can establish an empty store.
  const items = useQuery({ queryKey: storeKeys.items(false), queryFn: () => api.listStoreItems() })
  const categories = useQuery({ queryKey: storeKeys.categories, queryFn: api.listStoreCategories })
  const batches = useQuery({ queryKey: storeKeys.batches(), queryFn: () => api.listStoreBatches() })
  const handovers = useQuery({
    queryKey: [...storeKeys.movements, { kind: 'out', limit: 4 }],
    queryFn: () => api.listStoreMovements({ kind: 'out', limit: 4 }),
    enabled: !picking,
  })
  const stock = useMemo(() => stockByItem(batches.data ?? []), [batches.data])
  const maximum = (id: number) => stock.get(id) ?? 0
  const effectivePicked = Object.fromEntries(Object.entries(picked).map(([id, quantity]) => [id, Math.min(quantity, maximum(Number(id)))]))
  const changeQuantity = (id: number, quantity: number) => setPicked(previous => ({ ...previous, [id]: Math.max(0, Math.min(quantity, maximum(id))) }))
  const startPicking = () => { setSearch(previous => { const next = new URLSearchParams(previous); next.set('pick', '1'); return next }) }
  const stopPicking = () => { setPicked({}); setHandoverDraft({ takenBy: '', note: '' }); setSearch(previous => { const next = new URLSearchParams(previous); next.delete('pick'); return next }) }
  const data = query.data
  const statuses = useMemo(() => data ? statusByItem(data) : new Map<number, ShelfStatus>(), [data])
  const empty = items.data?.length === 0
  const pending = query.isPending || items.isPending || categories.isPending || batches.isPending
  const error = query.error || items.error || categories.error || batches.error
  const showTray = picking && !pending && !error && !empty
  const hasStock = !picking || items.data?.some(item => maximum(item.id) > 0)
  const label = (key: string) => t(ns + key)
  const name = (row: { item_code: string; item_name_en: string; item_name_ar?: string | null }) => <span className="inline-flex flex-wrap gap-2"><Run>{row.item_code}</Run><span dir="auto">{itemName(row, i18n.language)}</span></span>
  const report = picking ? undefined : data
  const requestRows = report?.suggestions.filter(row => row.suggested_units > 0).map(row => ({ code: row.item_code, description: row.item_name_en, unit: row.counting_unit_en, qty: row.suggested_units })) ?? []
  const months = report?.usage.months.slice(-6) ?? []
  const offset = (report?.usage.months.length ?? 0) - months.length
  const negative = report?.usage.rows.some(row => row.values.some((value, index) => index >= offset && value != null && value < 0))
  const average = report?.suggestions.length ? new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 2, numberingSystem: 'latn' }) : null

  const actions = <>
    {picking && !showTray && <Button variant="secondary" className="min-h-11" disabled={busy} onClick={stopPicking}>
      {t('common.cancel')}
    </Button>}
    {!picking && !empty && !error && canOpenHqMaterialRequest(has) && requestRows.length > 0 &&
      <Button variant="secondary" className="min-h-11" onClick={() => openHqMaterialRequest(navigate, requestRows)}>{label('createRequest')}</Button>}
    {editable && empty && !error && <Button ref={handOutOpener} className="min-h-11" onClick={() => setAdding(true)}>
      <Plus aria-hidden className="size-4" />{t('assets.store.items.add')}
    </Button>}
    {editable && !picking && !empty && <Button ref={handOutOpener} className="min-h-11" onClick={startPicking}>
      <ArrowDownToLine aria-hidden className="size-4" />{t('assets.store.handovers.handOut')}
    </Button>}
  </>
  return <StoreShell title={picking ? t('assets.store.handovers.handOut') : label('title')}
    description={!picking && editable && !empty ? label('description') : undefined} actions={actions}>
    {editable && adding && <StoreItemDialog open onOpenChange={setAdding} />}
    <StoreQueryState isPending={pending} error={error}
      onRetry={() => { void query.refetch(); void items.refetch(); void categories.refetch(); void batches.refetch() }}
      isEmpty={empty} emptyIcon={Boxes} emptyMessage={label('empty')}
      emptyDescription={t(editable ? 'assets.store.items.emptyDescription' : 'assets.store.items.emptyReadOnly')}>
      {data && <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">{(['all', 'expired', 'expiring', 'low'] as const).map(key => {
          const count = key === 'all' ? items.data?.length ?? 0 : items.data?.reduce(
            (total, item) => statuses.get(item.id)?.flags.includes(key) ? total + 1 : total, 0,
          ) ?? 0
          return <Button key={key} variant="ghost" aria-pressed={filter === key} onClick={() => setFilter(key)}
            className="min-h-11 px-2.5 text-sm hover:bg-surface aria-pressed:bg-primary-soft aria-pressed:font-semibold aria-pressed:text-primary-text">
            <Run>{count}</Run>{' '}{label({ all: 'allItems', expired: 'expiredStatus', expiring: 'soonStatus', low: 'belowMinimum' }[key])}
          </Button>
        })}<span className="text-xs text-muted-foreground sm:ms-auto">{t(ns + 'soonWindow', { count: data.expiring_soon_days })}</span></div>
        {picking && <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium">
          {t(hasStock ? 'assets.store.handovers.pickingHint' : 'assets.store.handovers.noStock')}
          {!hasStock && <Link to="/holdings/store/deliveries" className="inline-flex min-h-11 items-center text-primary-text underline">{t('assets.store.deliveries.title')}</Link>}
        </div>}
        <StoreShelves items={items.data ?? []} categories={categories.data ?? []} stock={stock} statuses={statuses} filter={filter} picking={picking} picked={effectivePicked} busy={busy} onSelect={(item, opener) => { itemOpener.current = opener; setSelected(item); setHandoverDraft({ takenBy: '', note: '' }) }} onAdd={item => changeQuantity(item.id, (effectivePicked[item.id] ?? 0) + 1)} />
        {!picking && <>
        <section aria-label={label('recentHandovers')} className="rounded-lg border border-border bg-surface p-4"><header className="mb-3 flex flex-wrap items-start justify-between gap-2"><h2 className="font-semibold">{label('recentHandovers')}</h2><Link to="/holdings/store/movements" className="inline-flex min-h-11 items-center text-sm text-primary-text underline">{label('seeAll')}</Link></header>
          <StoreQueryState isPending={handovers.isPending} error={handovers.error} onRetry={() => { void handovers.refetch() }} isEmpty={handovers.data?.length === 0} emptyMessage={t('assets.store.handovers.noneYet')} emptyDescription={label('recentHint')}>
            {handovers.data?.map(record => <MovementRow key={record.id} movement={record} showLineUnits onSelect={setMovement} />)}
          </StoreQueryState>
        </section>
        <dl aria-label={label('monthStrip')} className="grid grid-cols-2 gap-4 border-y py-4 md:grid-cols-4">
          {[
            { key: 'monthlyDelivery', value: data.last_delivery_on, hint: editable && !data.last_delivery_on ? label('deliveryHint') : '' },
            { key: 'stockCount', value: data.last_count_on, hint: data.counts_recorded < 2 ? t(ns + 'countsRecorded', { count: data.counts_recorded }) : '' },
            { key: 'monthlyUsage', value: label(data.usage_ready ? 'calculated' : 'needsSecondCount') },
            { key: 'hqRequest', value: data.suggestion_count ? t(ns + 'itemsSuggested', { count: data.suggestion_count }) : label('noSuggestionsYet') },
          ].map(({ key, value, hint }) => <div key={key}>
            <dt className="text-xs text-muted-foreground">{label(key)}</dt>
            <dd className="mt-1 text-sm font-semibold">{value ? /^\d{4}-/.test(value) ? <Run>{value}</Run> : value : label('noneYet')}</dd>
            {hint && <dd className="mt-1 text-xs text-muted-foreground">{hint}</dd>}
          </div>)}
        </dl>
        <section className="space-y-3" aria-label={label('usageSection')}>
          <Records title={label('usage')} headers={[label('item'), ...months]} rows={data.usage.rows.map(row => ({ key: row.item_id, cells: [name(row), ...row.values.slice(offset).map(value => value == null ? <><span aria-hidden>—</span><span className="sr-only">{label('noData')}</span></> : <span className="inline-flex flex-wrap gap-2"><StoreQuantity value={value} item={row} />{value < 0 && <span className="font-medium text-warning">{label('negativeFlag')}</span>}</span>)] }))} empty={label('noUsage')} mobile={mobile} />
          {negative && <p className="text-sm text-muted-foreground">{label('negativeNote')}</p>}
        </section>
        <Records title={label('suggestions')} headers={['item', 'average', 'onHand', 'suggested', 'wholeUnits'].map(label)} rows={data.suggestions.map(row => ({ key: row.item_id, cells: [name(row), <Run>{average?.format(row.average_usage)}</Run>, <StoreQuantity value={row.on_hand} item={row} />, <StoreQuantity value={row.suggested} item={row} />, <StoreQuantity value={row.suggested_units} item={{ ...row, contains_qty: null }} />] }))} empty={label('noSuggestions')} mobile={mobile} />
        {data.suggestions.length > 0 && <p className="text-sm text-muted-foreground">{label('averageNote')}</p>}
        </>}
      </div>}
      {data && selected && <ItemDrawer key={selected.id} item={items.data?.find(item => item.id === selected.id) ?? selected} batches={batches.data ?? []} dashboard={data} maximum={maximum(selected.id)} status={statuses.get(selected.id)} editable={editable} open={!disposal} returnFocusRef={itemOpener} draft={handoverDraft} onDraftChange={setHandoverDraft} onClose={() => { setSelected(null); setHandoverDraft({ takenBy: '', note: '' }) }} onAddMulti={(item, quantity) => { changeQuantity(item.id, quantity); setSelected(null); startPicking() }} onMovement={record => { setSelected(null); setMovement(record) }} onDisposal={() => setDisposal(true)} />}
      {showTray && <HandoverTray items={items.data ?? []} picked={effectivePicked} maximum={maximum} draft={handoverDraft} onDraftChange={setHandoverDraft} onChange={changeQuantity} onCancel={stopPicking} onSuccess={stopPicking} busy={busy} busyChanged={setBusy} />}
      <MovementDetailDialog movement={movement} open={movement != null} onOpenChange={open => { if (!open) setMovement(null) }} />
      {editable && disposal && <DisposalDialog open={disposal} itemId={selected?.id} onOpenChange={setDisposal} />}
    </StoreQueryState>
  </StoreShell>
}
