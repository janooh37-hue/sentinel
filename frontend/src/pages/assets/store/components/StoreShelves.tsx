import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { StoreItemArt } from '@/components/StoreItemArt'
import type { StoreCategoryRead, StoreItemRead } from '@/lib/api'
import { categoryName, formatQuantity } from '../storeUtils'
import { StorePackDescription, StoreQuantity } from './RecordParts'
import { storeDisplayName } from '../storePresentation'

import { sortForShelf, type ShelfFilter, type ShelfStatus } from './storeShelfModel'

export function ItemStatus({ status, all = false }: { status?: ShelfStatus; all?: boolean }) {
  const { t, i18n } = useTranslation()
  const { flags = [], soonest } = status ?? {}
  return <>{(all ? flags : flags.slice(0, 1)).map(flag => <span key={flag} className={`rounded-full px-2 py-0.5 text-xs font-medium ${flag === 'expired' ? 'bg-accent-soft text-accent' : 'bg-warning-soft text-warning'}`}>
    {flag === 'expiring' && soonest
      ? t('assets.store.presentation.expiring', { count: soonest.days, quantity: formatQuantity(soonest.quantity, soonest.batch, i18n.language) })
      : t(`assets.store.dashboard.${flag === 'low' ? 'shortLow' : 'expiredStatus'}`)}
  </span>)}{all && !flags.length && <span className="rounded-full bg-success-soft px-2 py-0.5 text-xs text-success">{t('assets.store.dashboard.inStock')}</span>}</>
}

export function StoreShelves({ items, categories, stock, statuses, filter, picking, picked, busy, onSelect, onAdd }: {
  items: StoreItemRead[]
  categories: StoreCategoryRead[]
  stock: ReadonlyMap<number, number>
  statuses: ReadonlyMap<number, ShelfStatus>
  filter: ShelfFilter
  picking: boolean
  picked: Record<number, number>
  busy: boolean
  onSelect: (item: StoreItemRead, opener: HTMLButtonElement) => void
  onAdd: (item: StoreItemRead) => void
}) {
  const { t, i18n } = useTranslation()
  const shelved = useMemo(() => sortForShelf(items, i18n.language), [items, i18n.language])
  const matching = filter === 'all' ? shelved : shelved.filter(item => statuses.get(item.id)?.flags.includes(filter))
  if (!matching.length) return <p role="status" className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">{t(`assets.store.dashboard.${{ all: 'empty', expired: 'noExpiredItems', expiring: 'noExpiringItems', low: 'noLowStock' }[filter]}`)}</p>
  return <div className="space-y-4">{categories.map(category => {
    const list = matching.filter(item => item.category_id === category.id)
    if (!list.length) return null
    const attention = list.reduce((count, item) => count + Number(statuses.has(item.id)), 0)
    return <section key={category.id} aria-label={categoryName(category, i18n.language)} className="rounded-lg border border-border bg-surface p-3 md:p-4">
      <header className="mb-3 flex flex-wrap items-baseline justify-between gap-2"><h2 className="font-semibold">{categoryName(category, i18n.language)}</h2><span className="text-xs text-muted-foreground">{t('assets.store.dashboard.shelfItems', { count: list.length })}{attention > 0 && ` · ${t('assets.store.dashboard.attention', { count: attention })}`}</span></header>
      <div className="grid grid-cols-2 gap-x-2 gap-y-5 md:grid-cols-[repeat(auto-fill,minmax(148px,1fr))]">{list.map(item => {
        const available = picking ? stock.get(item.id) ?? 0 : item.on_hand
        const disabled = picking && (busy || available === 0)
        // Named by its own visible content (name, quantity, then the status
        // badge, which CSS order draws above the picture but is read last), so
        // the accessible name always contains the visible label (WCAG 2.5.3).
        return <button key={item.id} type="button" disabled={disabled} onClick={event => picking ? onAdd(item) : onSelect(item, event.currentTarget)}
          className={`flex min-w-0 flex-col items-center justify-end gap-1 rounded-md px-1 py-2 text-center hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-ring ${picking && picked[item.id] ? 'bg-primary-soft' : ''}`}>
          <StoreItemArt kind={item.art_kind} color={item.art_color} categoryId={item.category_id} brandLabel={item.brand_label} labelEn={item.generic_label_en} labelAr={item.generic_label_ar} size={104} className="max-w-full" />
          <span dir="auto" className="text-sm leading-snug [overflow-wrap:anywhere]">{storeDisplayName(item, i18n.language)}</span>{' '}
          <StorePackDescription item={item} />{' '}
          <span className="text-balance text-sm font-semibold [&_bdi]:whitespace-normal"><StoreQuantity value={available} item={item} /></span>{' '}
          <span className="order-first flex justify-center text-balance empty:hidden">
            {!picking ? <ItemStatus status={statuses.get(item.id)} /> : available === 0
              ? <span className="text-xs text-muted-foreground">{t('assets.store.handovers.noStock')}</span>
              : <span className="flex min-h-7 min-w-7 items-center justify-center rounded-md bg-primary px-2 py-1 text-xs font-semibold text-primary-foreground">
                  {picked[item.id] ? t('assets.store.handovers.picked', { quantity: formatQuantity(picked[item.id], item, i18n.language) }) : <span aria-hidden>+</span>}
                </span>}
          </span>
        </button>
      })}</div>
    </section>
  })}</div>
}
