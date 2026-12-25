import { Search } from 'lucide-react'
import { useId, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'

import { Input } from '@/components/ui/input'
import type { ArmorySafeRead, ArmoryStockTotals } from '@/lib/api'
import { useDebouncedValue } from '@/lib/useDebouncedValue'

import { Ltr } from '../ArmoryLtr'
import { ArmoryReadFailure } from '../ArmoryReadFailure'
import { ITEM_CATEGORIES, useArmoryLocale } from '../armoryFormat'
import { useArmoryItems } from '../armoryQueries'
import { patchArmoryParams, readArmoryId } from '../armoryUrl'
import { ArmoryArt } from './ArmoryArt'
import { ItemDetail } from './ItemDetail'

function hasStock({ in_safe, handed_out, in_repair, lost }: ArmoryStockTotals): boolean {
  return in_safe + handed_out + in_repair + lost > 0
}

export function ItemsPane({ safeId, safes }: { safeId: number | null; safes: ArmorySafeRead[] }): React.JSX.Element {
  const [params] = useSearchParams()
  const itemId = readArmoryId(params, 'item')
  // Kept here, so the way back from an item finds the same list.
  const [search, setSearch] = useState('')
  const [everything, setEverything] = useState(false)
  return itemId === null ? <Shelves safeId={safeId} search={search} onSearch={setSearch} everything={everything} onEverything={setEverything} /> : <ItemDetail key={`${itemId}:${safeId}`} itemId={itemId} safeId={safeId} safes={safes} />
}

function Shelves({ safeId, search, onSearch, everything, onEverything }: {
  safeId: number | null; search: string; onSearch(value: string): void; everything: boolean; onEverything(value: boolean): void
}) {
  const { t } = useArmoryLocale()
  const [params] = useSearchParams()
  const headingId = useId()
  const q = useDebouncedValue(search.trim(), 250)
  const query = useArmoryItems({ ...(safeId === null ? {} : { safe_id: safeId }), ...(q ? { q } : {}) })
  // A search answers over the whole catalogue; browsing shows what the safe holds.
  const items = query.data?.filter(item => everything || q !== '' || hasStock(item.totals))
  const number = (value: number) => <Ltr className={value === 0 ? 'tabular-nums text-muted-foreground' : 'tabular-nums'}>{value}</Ltr>

  return <section aria-labelledby={headingId} className="min-w-0 overflow-hidden rounded-lg border border-border bg-surface">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline p-3 sm:px-4">
      <h2 id={headingId} className="sr-only">{t('assets.armory.items')}</h2>
      <div className="relative min-w-0 flex-1 basis-56">
        <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input type="search" maxLength={120} className="min-h-11 ps-9" aria-label={t('assets.armory.searchItems')} placeholder={t('assets.armory.searchItems')}
          value={search} onChange={event => onSearch(event.target.value)} />
      </div>
      <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 accent-primary" checked={everything} onChange={event => onEverything(event.target.checked)} />{t('assets.armory.showEmpty')}
      </label>
    </div>
    <ArmoryReadFailure query={query} className="p-4" />
    {!items ? !query.isError && <p role="status" className="p-4 text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>
      : items.length === 0 ? <p className="p-4 text-sm text-muted-foreground">{t(q ? 'assets.armory.noItemsFound' : 'assets.armory.safeEmpty')}</p>
        : <table aria-labelledby={headingId} className="w-full text-sm">
          <thead className="border-b border-hairline text-xs text-muted-foreground"><tr>
            <th scope="col" className="px-3 py-2 text-start font-medium sm:px-4">{t('assets.armory.item')}</th>
            <th scope="col" className="w-20 px-2 py-2 text-end font-medium sm:w-28">{t('assets.armory.inSafe')}</th>
            <th scope="col" className="w-20 px-2 py-2 text-end font-medium sm:w-28 sm:pe-4">{t('assets.armory.handedOut')}</th>
          </tr></thead>
          {ITEM_CATEGORIES.map(category => {
            const rows = items.filter(item => item.category === category)
            return rows.length > 0 && <tbody key={category}>
              <tr className="bg-surface-raised"><th scope="rowgroup" colSpan={3} className="px-3 py-1.5 text-start text-xs font-semibold sm:px-4">{t(`assets.armory.categoryName.${category}`)}</th></tr>
              {rows.map(item => <tr key={item.id} className="border-b border-hairline last:border-b-0 hover:bg-surface-raised">
                <th scope="row" className="px-3 py-1 text-start font-normal sm:px-4">
                  <div className="flex items-center gap-2 sm:gap-3">
                    <ArmoryArt drawing={item.drawing} className="h-9 w-11 shrink-0" />
                    <div className="min-w-0">
                      <Link to={{ search: patchArmoryParams(params, { item: item.id }).toString() }}
                        className="flex min-h-11 items-center rounded font-semibold text-primary-text hover:underline focus-visible:outline-2 focus-visible:outline-ring"><bdi className="wrap-anywhere">{item.name}</bdi></Link>
                      <StockNotes stock={item.totals} />
                    </div>
                  </div>
                </th>
                <td className="px-2 text-end text-base font-semibold">{number(item.totals.in_safe)}</td>
                <td className="px-2 text-end text-base sm:pe-4">{number(item.totals.handed_out)}</td>
              </tr>)}
            </tbody>
          })}
        </table>}
  </section>
}

export function StockNotes({ stock }: { stock: ArmoryStockTotals }): React.JSX.Element | null {
  const { t } = useArmoryLocale()
  const notes = ([['unnumberedN', stock.unnumbered_qty], ['inRepairN', stock.in_repair], ['lostN', stock.lost], ['expiredN', stock.expired_qty]] as const).filter(([, count]) => count > 0)
  return notes.length === 0 ? null : <p className="pb-1 text-xs text-warning">{notes.map(([key, count]) => t(`assets.armory.${key}`, { count })).join(' · ')}</p>
}
