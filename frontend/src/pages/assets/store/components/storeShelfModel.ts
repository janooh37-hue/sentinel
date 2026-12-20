import { STORE_ART_KINDS } from '@/components/storeArtCatalog'
import type { StoreBatchRead, StoreDashboard, StoreItemRead } from '@/lib/api'
import { itemName } from '../storeUtils'

export type ShelfFilter = 'all' | 'expired' | 'expiring' | 'low'

export function stockByItem(batches: Pick<StoreBatchRead, 'item_id' | 'days_to_expiry' | 'on_hand'>[]) {
  const stock = new Map<number, number>()
  for (const { item_id, on_hand, days_to_expiry } of batches) {
    if (on_hand <= 0 || (days_to_expiry != null && days_to_expiry < 0)) continue
    stock.set(item_id, (stock.get(item_id) ?? 0) + on_hand)
  }
  return stock
}

export type ShelfStatus = {
  flags: Exclude<ShelfFilter, 'all'>[]
  soonest?: { batch: StoreDashboard['expiring_soon'][number]; days: number; quantity: number }
}

export function statusByItem(dashboard: Pick<StoreDashboard, 'expired' | 'expiring_soon' | 'low_stock'>) {
  const statuses = new Map<number, ShelfStatus>()
  function flagItem(id: number, flag: ShelfStatus['flags'][number]) {
    let status = statuses.get(id)
    if (!status) {
      status = { flags: [] }
      statuses.set(id, status)
    }
    if (!status.flags.includes(flag)) status.flags.push(flag)
    return status
  }

  // The first flag is the shelf badge. The drawer shows every flag in this order.
  for (const batch of dashboard.expired) flagItem(batch.item_id, 'expired')
  for (const batch of dashboard.expiring_soon) {
    const status = flagItem(batch.item_id, 'expiring')
    const days = batch.days_left ?? 0
    if (!status.soonest || days < status.soonest.days) {
      status.soonest = { batch, days, quantity: batch.on_hand }
    } else if (days === status.soonest.days) {
      status.soonest.quantity += batch.on_hand
    }
  }
  for (const item of dashboard.low_stock) flagItem(item.item_id, 'low')
  return statuses
}

/**
 * Shelf order: grouped by what the item is (its drawing: coffee jars, then tea
 * boxes, milk tins, water, cups, tissues, gloves, masks), then by name in the
 * reader's language. Items with the plain carton drawing, or none, come last.
 */
export function sortForShelf(items: StoreItemRead[], language: string): StoreItemRead[] {
  const collator = new Intl.Collator(language, { numeric: true, sensitivity: 'base' })
  const rank = (kind: string | null) => {
    const index = STORE_ART_KINDS.indexOf(kind as (typeof STORE_ART_KINDS)[number])
    return index <= 0 ? STORE_ART_KINDS.length : index
  }
  return [...items].sort((a, b) => rank(a.art_kind) - rank(b.art_kind) || collator.compare(itemName(a, language), itemName(b, language)))
}
