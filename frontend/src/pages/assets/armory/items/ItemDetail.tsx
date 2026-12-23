import { ArrowLeft, Hash, Pencil } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import type { ArmorySafeRead, ArmorySerialRead } from '@/lib/api'
import { cn } from '@/lib/utils'

import { Ltr } from '../ArmoryLtr'
import { ArmoryReadFailure } from '../ArmoryReadFailure'
import { displayDate, safeLabel, serialStateKey, useArmoryLocale } from '../armoryFormat'
import { useArmoryAccess, useArmoryItem } from '../armoryQueries'
import { ARMORY_NO_DETAIL, patchArmoryParams } from '../armoryUrl'
import { ArmoryArt } from './ArmoryArt'
import { ItemDialog } from './ItemDialog'
import { StockNotes } from './ItemsPane'
import { RecordSerialsDialog } from './RecordSerialsDialog'
import { canMoveSerial } from './serialActions'
import { SerialMovementDialog } from './SerialMovementDialog'

const card = 'min-w-0 overflow-hidden rounded-lg border border-border bg-surface'

export function ItemDetail({ itemId, safeId, safes }: { itemId: number; safeId: number | null; safes: ArmorySafeRead[] }): React.JSX.Element {
  const { t, name } = useArmoryLocale()
  const { canEdit } = useArmoryAccess()
  const [params] = useSearchParams()
  const headingId = useId()
  const query = useArmoryItem(itemId, safeId)
  const [editing, setEditing] = useState(false)
  const [moving, setMoving] = useState<ArmorySerialRead | null>(null)
  const [numberingSafeId, setNumberingSafeId] = useState<number | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const editRef = useRef<HTMLButtonElement>(null)
  const moveRef = useRef<HTMLButtonElement>(null)
  const numberRef = useRef<HTMLButtonElement>(null)
  const item = query.data
  const loaded = item !== undefined
  useEffect(() => { if (loaded) heading.current?.focus() }, [loaded])
  // A form closed by lost access does not come back by itself.
  if ((!item || !canEdit) && (editing || moving || numberingSafeId !== null)) {
    setEditing(false)
    setMoving(null)
    setNumberingSafeId(null)
  }
  const numbering = item?.stock.find(row => row.safe.id === numberingSafeId)

  return <div className="space-y-3">
    <Link to={{ search: patchArmoryParams(params, { item: null }).toString() }} replace className="inline-flex min-h-11 items-center gap-2 rounded px-1 text-sm font-semibold text-primary-text hover:underline focus-visible:outline-2 focus-visible:outline-ring">
      <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden />{t('assets.armory.back')}
    </Link>
    {!item ? <div className={cn(card, 'space-y-2 p-4')}>
      {query.isError ? <ArmoryReadFailure query={query} />
        : <p role="status" className="text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>}
    </div> : <>
      <ArmoryReadFailure query={query} className={cn(card, 'p-4')} />
      <section aria-labelledby={headingId} className={card}>
        <header className="flex flex-wrap items-center gap-3 p-4">
          <ArmoryArt drawing={item.drawing} className="h-12 w-16 shrink-0" />
          <div className="min-w-0 flex-1">
            <h2 id={headingId} ref={heading} tabIndex={-1} className="text-lg font-semibold outline-none wrap-anywhere"><bdi>{item.name}</bdi></h2>
            <p className="text-xs text-muted-foreground">{t(`assets.armory.kind_${item.kind}`)}</p>
          </div>
          {canEdit && <Button ref={editRef} type="button" variant="secondary" className="min-h-11" onClick={() => setEditing(true)}><Pencil aria-hidden className="size-4" />{t('assets.armory.editItem')}</Button>}
        </header>
        <table className="w-full border-t border-hairline text-sm">
          <thead className="text-xs text-muted-foreground"><tr>
            <th scope="col" className="px-4 py-2 text-start font-medium">{t('assets.armory.safe')}</th>
            <th scope="col" className="w-20 px-2 py-2 text-end font-medium sm:w-28">{t('assets.armory.inSafe')}</th>
            <th scope="col" className="w-20 px-2 py-2 pe-4 text-end font-medium sm:w-28">{t('assets.armory.handedOut')}</th>
          </tr></thead>
          <tbody>{item.stock.map(row => <tr key={row.safe.id} className="border-t border-hairline">
            <th scope="row" className="px-4 py-2.5 text-start font-medium wrap-anywhere"><bdi>{safeLabel(row.safe)}</bdi><StockNotes stock={row} />
              {canEdit && row.unnumbered_qty > 0 && <Button type="button" variant="secondary" className="mt-1 min-h-11" onClick={event => { numberRef.current = event.currentTarget; setNumberingSafeId(row.safe.id) }}>
                <Hash aria-hidden className="size-4" />{t('assets.armory.recordSerials')}
              </Button>}
            </th>
            <td className="px-2 text-end font-semibold"><Ltr className="tabular-nums">{row.in_safe}</Ltr></td>
            <td className="px-2 pe-4 text-end"><Ltr className="tabular-nums">{row.handed_out}</Ltr></td>
          </tr>)}</tbody>
        </table>
      </section>
      {item.serials.length > 0 && <section aria-label={t('assets.armory.serialList')} className={card}>
        <h3 className="border-b border-hairline px-4 py-3 font-semibold">{t('assets.armory.serialList')} · <Ltr className="tabular-nums">{item.serials.length}</Ltr></h3>
        <ul className="divide-y divide-hairline">
          {item.serials.map(serial => <li key={serial.id} className="flex min-h-14 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-1.5 text-sm">
            <Ltr className="min-w-28 font-mono font-medium">{serial.serial_code}</Ltr>
            <span className="min-w-0 flex-1 basis-40 wrap-anywhere">
              {serial.state && <span className={serial.state === 'in_safe' ? '' : 'font-medium text-warning'}>{t(serialStateKey(serial.state))}</span>}
              {serial.handing_id !== null && <> · <Link className="text-primary-text underline underline-offset-4"
                to={{ search: patchArmoryParams(params, { ...ARMORY_NO_DETAIL, tab: 'papers', paper: serial.handing_id }).toString() }}><bdi>{serial.holder ? name(serial.holder) : t('assets.armory.openHanding')}</bdi></Link></>}
              {safeId === null && serial.safe && <span className="block text-xs text-muted-foreground"><bdi>{safeLabel(serial.safe)}</bdi></span>}
            </span>
            {canEdit && canMoveSerial(serial) && <Button type="button" variant="ghost" className="min-h-11" aria-label={`${t('assets.armory.changeState')}: \u2066${serial.serial_code}\u2069`}
              onClick={event => { moveRef.current = event.currentTarget; setMoving(serial) }}>{t('assets.armory.change')}</Button>}
          </li>)}
        </ul>
      </section>}
      {item.batches.length > 0 && <section aria-label={t('assets.armory.batches')} className={card}>
        <h3 className="border-b border-hairline px-4 py-3 font-semibold">{t('assets.armory.batches')}</h3>
        <ul className="divide-y divide-hairline">
          {item.batches.map(row => <li key={`${row.batch.id}:${row.safe.id}`} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
            <span><Ltr className="font-mono font-medium">{row.batch.batch_ref}</Ltr>{safeId === null && <span className="block text-xs text-muted-foreground"><bdi>{safeLabel(row.safe)}</bdi></span>}</span>
            <span className={row.status === 'valid' ? 'text-muted-foreground' : 'font-medium text-warning'}>{t(`assets.armory.batchStatus.${row.status}`)}: <Ltr>{displayDate(row.batch.expires_on)}</Ltr></span>
            <Ltr className="font-semibold tabular-nums">{row.on_hand}</Ltr>
          </li>)}
        </ul>
      </section>}
      {canEdit && editing && <ItemDialog item={item} returnFocusRef={editRef} onClose={() => setEditing(false)} onSaved={() => setEditing(false)} />}
      {canEdit && moving && <SerialMovementDialog serial={moving} live={item.serials.find(serial => serial.id === moving.id)} safes={safes} returnFocusRef={moveRef} onClose={() => setMoving(null)} onSaved={() => setMoving(null)} />}
      {canEdit && numbering && <RecordSerialsDialog item={item} stock={numbering} returnFocusRef={numberRef} onClose={() => setNumberingSafeId(null)} />}
    </>}
  </div>
}
