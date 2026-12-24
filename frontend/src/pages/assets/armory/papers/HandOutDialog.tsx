import { ChevronDown, Search } from 'lucide-react'
import { useId, useState, type RefObject } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { ArmoryHandingCreate, ArmoryItemDetailRead, ArmoryItemRead, ArmoryPaperRead, ArmoryPersonCandidateRead, ArmorySafeRead } from '@/lib/api'
import { newFeedbackId } from '@/lib/feedback'
import { cn } from '@/lib/utils'

import { Ltr } from '../ArmoryLtr'
import { ArmoryReadFailure } from '../ArmoryReadFailure'
import { displayDate, ITEM_CATEGORIES, licenceStatusKey, licenceStatusOn, nameKey, orgToday, useArmoryLocale, validPaperDate, wholeNumber } from '../armoryFormat'
import { isArmoryAccessError, isArmoryOutcomeUnknown, useArmoryItemDetails, useArmoryItems, useCreateArmoryHanding } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { NoteField, PaperDateField, QuantityField, SafeSelect } from '../dialogs/ArmoryFields'
import { ArmoryPersonPicker } from '../dialogs/ArmoryPersonPicker'
import { ArmoryArt } from '../items/ArmoryArt'

type HandingLine = ArmoryHandingCreate['lines'][number]
/** What was ticked or typed for one item; batches are keyed by batch id. */
interface Pick { qty: string; serials: readonly number[]; batches: Readonly<Record<number, string>> }
const NOTHING: Pick = { qty: '', serials: [], batches: {} }

interface Props {
  safes: ArmorySafeRead[]
  safeId: number | null
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(paper: ArmoryPaperRead): void
}

function isSerialized(item: ArmoryItemRead): boolean {
  return item.kind === 'firearm' || item.kind === 'serial'
}

/** Read one item's picks against current stock: what can be saved, and whether something picked is gone. */
function readPick(item: ArmoryItemRead, pick: Pick, detail: ArmoryItemDetailRead | undefined, handedOn: string): { lines: HandingLine[]; units: number; valid: boolean } {
  if (isSerialized(item)) {
    const available = new Set(detail?.serials.filter(serial => serial.state === 'in_safe').map(serial => serial.id))
    const lines = pick.serials.filter(id => available.has(id)).map(id => ({ item_id: item.id, qty: 1, serial_id: id }))
    return { lines, units: pick.serials.length, valid: lines.length === pick.serials.length }
  }
  if (item.kind !== 'expiry') {
    const qty = wholeNumber(pick.qty)
    return { lines: qty ? [{ item_id: item.id, qty }] : [], units: qty ?? 0, valid: qty !== null && qty <= item.totals.available_qty }
  }
  let units = 0
  let valid = true
  const lines: HandingLine[] = []
  for (const [key, raw] of Object.entries(pick.batches)) {
    const qty = wholeNumber(raw)
    if (qty === 0) continue
    const batch = detail?.batches.find(row => row.batch.id === Number(key) && row.batch.expires_on >= handedOn)
    if (qty === null || !batch || qty > batch.on_hand) { valid = false; continue }
    units += qty
    lines.push({ item_id: item.id, qty, batch_id: batch.batch.id })
  }
  return { lines, units, valid }
}

/** The picks that can still be saved, after stock changed under the others. */
function keepAvailable(lines: HandingLine[]): Pick {
  return {
    ...NOTHING,
    serials: lines.flatMap(line => line.serial_id ?? []),
    batches: Object.fromEntries(lines.flatMap(line => line.batch_id ? [[line.batch_id, String(line.qty)]] : [])),
  }
}

export function HandOutDialog({ safes, safeId: initialSafe, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const filterId = useId()
  const [firstSafe] = useState(initialSafe ?? (safes.length === 1 ? safes[0].id : null))
  const [today] = useState(orgToday)
  const [safeId, setSafeId] = useState(firstSafe)
  const [person, setPerson] = useState<ArmoryPersonCandidateRead | null>(null)
  const [handedOn, setHandedOn] = useState(today)
  const [note, setNote] = useState('')
  const [filter, setFilter] = useState('')
  const [picks, setPicks] = useState<Readonly<Record<number, Pick>>>({})
  const [expandedId, setExpandedId] = useState<number | null>(null)
  // Every row opened so far: its serials or batches stay loaded behind the picks.
  const [openedIds, setOpenedIds] = useState<readonly number[]>([])
  const [denied, setDenied] = useState<unknown>(null)
  const hand = useCreateArmoryHanding()
  const [requestId] = useState(newFeedbackId)
  const stock = useArmoryItems(safeId === null ? {} : { safe_id: safeId })
  const details = useArmoryItemDetails(openedIds, safeId)

  // An item picked before a stock refresh stays listed, so the keeper sees what changed.
  const items = safeId === null ? [] : (stock.data ?? []).filter(item => item.totals.available_qty > 0 || picks[item.id] || (handedOn < today && item.kind === 'expiry' && item.totals.in_safe > 0))
    .sort((a, b) => ITEM_CATEGORIES.indexOf(a.category) - ITEM_CATEGORIES.indexOf(b.category))
  const detailOf = (itemId: number) => details[openedIds.indexOf(itemId)]
  const reads = items.map(item => ({ item, ...readPick(item, picks[item.id] ?? NOTHING, detailOf(item.id)?.data, handedOn) }))
  const lines = reads.flatMap(read => read.lines)
  const units = reads.reduce((total, read) => total + read.units, 0)
  const needle = nameKey(filter)
  const shown = reads.filter(({ item, units, valid }) => !needle || units > 0 || !valid || nameKey(item.name).includes(needle))
  const licence = person && licenceStatusOn(person.licence_expires_on, handedOn)
  const takesFirearm = reads.some(({ item, units }) => item.kind === 'firearm' && units > 0)
  const blocked = safeId === null ? 'chooseSafe' : !person ? 'choosePerson' : !validPaperDate(handedOn) ? 'needDate'
    : reads.some(read => !read.valid) ? 'pickChanged' : lines.length === 0 ? 'needItems' : null

  function patch(itemId: number, change: Partial<Pick>) {
    setPicks(previous => ({ ...previous, [itemId]: { ...(previous[itemId] ?? NOTHING), ...change } }))
  }
  function toggle(itemId: number) {
    setExpandedId(previous => previous === itemId ? null : itemId)
    setOpenedIds(previous => previous.includes(itemId) ? previous : [...previous, itemId])
  }

  const send = (body: ArmoryHandingCreate) => hand.mutate(body, { onSuccess: onSaved })
  // Saving refreshes the stock before it answers; what left the safe is this form's own.
  const sent = hand.isPending || hand.isSuccess || isArmoryOutcomeUnknown(hand.error)
  const readDenial = [stock, ...details].find(query => isArmoryAccessError(query.error))?.error

  return <ArmoryDialog size="xl" title={t('assets.armory.handOut')} description={t('assets.armory.handOutHint')}
    dirty={safeId !== firstSafe || handedOn !== today || person !== null || note !== '' || Object.keys(picks).length > 0} busy={hand.isPending}
    error={denied ?? readDenial ?? hand.error}
    blocked={blocked && t(`assets.armory.${blocked}`)} submitLabel={t('assets.armory.handOut')} returnFocusRef={returnFocusRef} onClose={onClose}
    onResend={() => { if (hand.variables) send(hand.variables) }}
    onSubmit={() => {
      if (safeId === null || !person) return
      send({ request_id: requestId, safe_id: safeId, employee_id: person.person.employee_id, handed_on: handedOn, note: note.trim() || null, lines })
    }}>
    <div className="grid gap-3 sm:grid-cols-2">
      <SafeSelect safes={safes} value={safeId} onChange={next => { setSafeId(next); setPicks({}); setFilter(''); setExpandedId(null); setOpenedIds([]) }} />
      <PaperDateField label={t('assets.armory.handedOn')} value={handedOn} onChange={setHandedOn} />
    </div>
    <ArmoryPersonPicker purpose="holder" label={t('assets.armory.takenBy')} value={person} onChange={setPerson} onDenied={setDenied} />
    {person && licence && takesFirearm && (licence !== 'valid' || person.course_round === null) && <p role="status" className="rounded-md bg-warning-soft px-3 py-2 text-sm">
      {licence !== 'valid' && <>{t('assets.armory.licenceState')}: <strong>{t(licenceStatusKey(licence))}</strong>. </>}
      {person.course_round === null && <><strong>{t('assets.armory.noCourse')}</strong>. </>}
      {t('assets.armory.licenceNoted')}
    </p>}
    {safeId !== null && <section className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t('assets.armory.itemsToHand')}{units > 0 && <> · <Ltr className="tabular-nums">{units}</Ltr></>}</h3>
        {(items.length > 0 || filter !== '') && <div className="relative w-full sm:w-64">
          <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input id={filterId} type="search" className="min-h-11 ps-9" aria-label={t('assets.armory.filterItems')} placeholder={t('assets.armory.filterItems')}
            value={filter} onChange={event => setFilter(event.target.value)} />
        </div>}
      </div>
      {stock.isPending && <p role="status" className="text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>}
      <ArmoryReadFailure query={stock} />
      {stock.data && items.length === 0 && <p className="text-sm text-muted-foreground">{t('assets.armory.nothingToHand')}</p>}
      {items.length > 0 && shown.length === 0 && <p role="status" className="text-sm text-muted-foreground">{t('assets.armory.noItemsFound')}</p>}
      <ul className="divide-y divide-hairline rounded-lg border border-border empty:hidden">
        {shown.map(({ item, units, valid, lines }) => {
          const open = expandedId === item.id
          const pick = picks[item.id] ?? NOTHING
          const listed = isSerialized(item) || item.kind === 'expiry'
          return <li key={item.id} className="px-3 py-2">
            <div className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2">
              <ArmoryArt drawing={item.drawing} className="h-9 w-11 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium wrap-anywhere"><bdi>{item.name}</bdi></span>
                <span className="text-xs text-muted-foreground">{t('assets.armory.inSafe')}: <Ltr className="tabular-nums">{item.kind === 'expiry' && handedOn < today ? item.totals.in_safe : item.totals.available_qty}</Ltr></span>
              </span>
              {listed ? <Button type="button" variant={units > 0 ? 'default' : 'secondary'} className="min-h-11" aria-expanded={open} onClick={() => toggle(item.id)}>
                {units > 0 ? <Ltr className="tabular-nums">{units}</Ltr> : t('assets.armory.choose')}
                <ChevronDown aria-hidden className={cn('size-4', open && 'rotate-180')} />
              </Button> : <QuantityField label={item.name} value={pick.qty} max={item.totals.available_qty} onChange={qty => patch(item.id, { qty })} />}
            </div>
            {open && <PickDetail item={item} query={detailOf(item.id)} pick={pick} handedOn={handedOn} onChange={change => patch(item.id, change)} />}
            {!valid && !sent && <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-destructive-text">
              {t('assets.armory.pickChanged')}
              <Button type="button" variant="ghost" className="min-h-11" onClick={() => patch(item.id, keepAvailable(lines))}>{t('assets.armory.removeUnavailable')}</Button>
            </div>}
          </li>
        })}
      </ul>
    </section>}
    <NoteField value={note} onChange={setNote} />
  </ArmoryDialog>
}

type DetailQuery = ReturnType<typeof useArmoryItemDetails>[number]

function PickDetail({ item, query, pick, handedOn, onChange }: { item: ArmoryItemRead; query: DetailQuery | undefined; pick: Pick; handedOn: string; onChange(change: Partial<Pick>): void }) {
  const { t } = useArmoryLocale()
  if (query?.isError) return <>
    <ArmoryReadFailure query={query} className="py-2" />
    {query.data && <PickList item={item} detail={query.data} pick={pick} handedOn={handedOn} onChange={onChange} />}
  </>
  if (!query?.data) return <p role="status" className="py-2 text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>
  return <PickList item={item} detail={query.data} pick={pick} handedOn={handedOn} onChange={onChange} />
}

function PickList({ item, detail, pick, handedOn, onChange }: { item: ArmoryItemRead; detail: ArmoryItemDetailRead; pick: Pick; handedOn: string; onChange(change: Partial<Pick>): void }) {
  const { t } = useArmoryLocale()
  const [find, setFind] = useState('')
  if (item.kind === 'expiry') {
    return <ul className="space-y-2 py-2">
      {detail.batches.filter(row => row.batch.expires_on >= handedOn).map(({ batch, on_hand, status }) => <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm"><Ltr className="font-mono">{batch.batch_ref}</Ltr>
          <span className={cn('block text-xs', status === 'expiring' ? 'text-warning' : 'text-muted-foreground')}>{t('assets.armory.batchExpiry')}: <Ltr>{displayDate(batch.expires_on)}</Ltr> · {t('assets.armory.inSafe')}: <Ltr>{on_hand}</Ltr></span>
        </span>
        <QuantityField label={`${item.name} ${batch.batch_ref}`} value={pick.batches[batch.id] ?? ''} max={on_hand} onChange={qty => onChange({ batches: { ...pick.batches, [batch.id]: qty } })} />
      </li>)}
    </ul>
  }
  const serials = detail.serials.filter(serial => serial.state === 'in_safe')
  const needle = nameKey(find)
  // A ticked serial stays in view, so nothing leaves the safe unseen.
  const shown = needle ? serials.filter(serial => pick.serials.includes(serial.id) || nameKey(serial.serial_code).includes(needle)) : serials
  const all = serials.length > 0 && serials.every(serial => pick.serials.includes(serial.id))
  return <fieldset className="py-2">
    <legend className="sr-only">{t('assets.armory.serialNumber')}: {item.name}</legend>
    {(serials.length > 8 || find !== '') && <Input type="search" autoComplete="off" className="mb-2 min-h-11 sm:max-w-64" aria-label={t('assets.armory.filterSerials')} placeholder={t('assets.armory.filterSerials')}
      value={find} onChange={event => setFind(event.target.value)} />}
    <div className="flex max-h-56 flex-wrap gap-2 overflow-y-auto p-0.5">
      {needle === '' && serials.length > 1 && <Button type="button" variant="ghost" className="min-h-11" onClick={() => onChange({ serials: all ? [] : serials.map(serial => serial.id) })}>
        {t(all ? 'assets.armory.clear' : 'assets.armory.chooseAll')}
      </Button>}
      {shown.length === 0 && serials.length > 0 && <p role="status" className="text-sm text-muted-foreground">{t('assets.armory.noSerialsFound')}</p>}
      {shown.map(serial => <label key={serial.id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 has-checked:border-primary has-checked:bg-primary-soft has-focus-visible:ring-2 has-focus-visible:ring-ring">
        <input type="checkbox" className="size-4 accent-primary" checked={pick.serials.includes(serial.id)}
          onChange={event => onChange({ serials: event.target.checked ? [...pick.serials, serial.id] : pick.serials.filter(id => id !== serial.id) })} />
        <Ltr className="font-mono text-sm">{serial.serial_code}</Ltr>
      </label>)}
    </div>
  </fieldset>
}
