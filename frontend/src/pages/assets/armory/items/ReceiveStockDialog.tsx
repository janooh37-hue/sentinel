import { Plus, X } from 'lucide-react'
import { useId, useRef, useState, type RefObject } from 'react'

import { Field } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { ArmoryItemRef, ArmoryPaperRead, ArmoryReceiptCreate, ArmorySafeRead } from '@/lib/api'
import { newFeedbackId } from '@/lib/feedback'

import { ArmoryReadFailure } from '../ArmoryReadFailure'
import { orgToday, useArmoryLocale, validPaperDate } from '../armoryFormat'
import { isArmoryAccessError, useArmoryItems, useCreateArmoryReceipt } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { ArmorySelect, NoteField, PaperDateField, SafeSelect } from '../dialogs/ArmoryFields'
import { BLANK_ENTRY, inspectIntakeEntries, type IntakeEntryDraft } from './intakeEntry'
import { IntakeEntryFields } from './intakeFields'
import { ItemDialog } from './ItemDialog'

const SOURCES = ['head_office', 'supplier', 'other'] as const satisfies readonly ArmoryReceiptCreate['source'][]

interface Line { key: number; itemId: number | null; draft: IntakeEntryDraft }

interface Props {
  safes: ArmorySafeRead[]
  safeId: number | null
  itemId: number | null
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(paper: ArmoryPaperRead): void
}

export function ReceiveStockDialog({ safes, safeId: initialSafe, itemId, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  const catalogue = useArmoryItems()
  const receive = useCreateArmoryReceipt()
  const [requestId] = useState(newFeedbackId)
  const [firstSafe] = useState(initialSafe ?? (safes.length === 1 ? safes[0].id : null))
  const [today] = useState(orgToday)
  const [safeId, setSafeId] = useState(firstSafe)
  const [receivedOn, setReceivedOn] = useState(today)
  const [source, setSource] = useState<ArmoryReceiptCreate['source']>('head_office')
  const [reference, setReference] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<Line[]>([{ key: 0, itemId, draft: BLANK_ENTRY }])
  // Items added from this form are usable before the catalogue refetch lands.
  const [added, setAdded] = useState<ArmoryItemRef[]>([])
  const [adding, setAdding] = useState(false)
  const [denied, setDenied] = useState<unknown>(null)
  if (denied === null && isArmoryAccessError(catalogue.error)) setDenied(catalogue.error)
  const newItemRef = useRef<HTMLButtonElement>(null)

  const known: ArmoryItemRef[] = catalogue.data ?? []
  const items = [...known, ...added.filter(item => !known.some(row => row.id === item.id))]
  const rows = lines.map(line => ({ ...line, item: items.find(item => item.id === line.itemId) ?? null }))
  const inspections = inspectIntakeEntries(rows.map(({ item, draft }) => ({ itemId: item?.id ?? null, kind: item?.kind ?? null, draft })))
  const filled = rows.flatMap(({ item }, index) => {
    const { entry } = inspections[index]
    return item && entry ? [{ item_id: item.id, entry }] : []
  })
  const lineError = inspections.find(inspection => inspection.error)?.error
  const blocked = safeId === null ? 'chooseSafe'
    : !validPaperDate(receivedOn) ? 'needDate'
      : rows.some(row => row.item === null) ? 'chooseItem'
        : lineError ?? (filled.length < rows.length ? 'enterStock' : null)

  function patchLine(key: number, patch: Partial<Line>) {
    setLines(previous => previous.map(line => line.key === key ? { ...line, ...patch } : line))
  }
  function addLine(newItemId: number | null) {
    setLines(previous => {
      const blank = previous.find(line => line.itemId === null)
      if (newItemId !== null && blank) return previous.map(line => line === blank ? { ...line, itemId: newItemId } : line)
      return [...previous, { key: (previous.at(-1)?.key ?? -1) + 1, itemId: newItemId, draft: BLANK_ENTRY }]
    })
  }

  const send = (body: ArmoryReceiptCreate) => receive.mutate(body, { onSuccess: onSaved })

  return <>
    <ArmoryDialog size="xl" title={t('assets.armory.receiveStock')} description={t('assets.armory.receiveHint')}
      dirty={safeId !== firstSafe || receivedOn !== today || source !== 'head_office' || note !== '' || reference !== '' || lines.length > 1 || lines.some(line => line.itemId !== itemId || line.draft !== BLANK_ENTRY)}
      busy={receive.isPending} error={denied ?? receive.error}
      blocked={blocked && t(`assets.armory.${blocked}`)} submitLabel={t('assets.armory.receiveStock')} returnFocusRef={returnFocusRef} covered={adding} onClose={onClose}
      onResend={() => { if (receive.variables) send(receive.variables) }}
      onSubmit={() => {
        if (safeId === null) return
        send({ request_id: requestId, safe_id: safeId, received_on: receivedOn, source, reference: reference.trim() || null, note: note.trim() || null, lines: filled })
      }}>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <SafeSelect safes={safes} value={safeId} onChange={setSafeId} />
        <PaperDateField label={t('assets.armory.receivedOn')} value={receivedOn} onChange={setReceivedOn} />
        <ArmorySelect label={t('assets.armory.receivedFrom')} value={source} onChange={event => setSource(SOURCES.find(value => value === event.target.value) ?? 'other')}>
          {SOURCES.map(value => <option key={value} value={value}>{t(`assets.armory.source.${value}`)}</option>)}
        </ArmorySelect>
        <Field id={`${id}-reference`} label={t('assets.armory.referenceOptional')}>
          <Input id={`${id}-reference`} dir="auto" className="min-h-11" maxLength={80} value={reference} onChange={event => setReference(event.target.value)} />
        </Field>
      </div>
      <ArmoryReadFailure query={catalogue} />
      {catalogue.isPending && <p role="status" className="text-sm text-muted-foreground">{t('assets.armory.loadingText')}</p>}
      <ul className="space-y-3">
        {rows.map(({ key, item, draft }, index) => <li key={key} className="rounded-lg border border-border p-3">
          <div className="mb-3 flex items-end gap-2">
            <ArmorySelect className="flex-1" label={t('assets.armory.item')} value={item?.id ?? ''} onChange={event => patchLine(key, { itemId: Number(event.target.value) || null, draft: BLANK_ENTRY })}>
              <option value="">{t('assets.armory.chooseItem')}</option>
              {items.filter(option => option.id === item?.id || !lines.some(line => line.itemId === option.id))
                .map(option => <option key={option.id} value={option.id} dir="auto">{option.name}</option>)}
            </ArmorySelect>
            {rows.length > 1 && <Button type="button" variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label={t('assets.armory.removeLine')}
              onClick={() => setLines(previous => previous.filter(line => line.key !== key))}><X aria-hidden className="size-4" /></Button>}
          </div>
          {item && <IntakeEntryFields kind={item.kind} draft={draft} inspection={inspections[index]} onChange={next => patchLine(key, { draft: next })} />}
        </li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" className="min-h-11" onClick={() => addLine(null)}><Plus aria-hidden className="size-4" />{t('assets.armory.addLine')}</Button>
        <Button ref={newItemRef} type="button" variant="ghost" className="min-h-11" onClick={() => setAdding(true)}>{t('assets.armory.notListed')}</Button>
      </div>
      <NoteField value={note} onChange={setNote} />
    </ArmoryDialog>
    {adding && <ItemDialog item={null} accessError={denied} onDenied={setDenied} returnFocusRef={newItemRef} onClose={() => setAdding(false)} onSaved={item => {
      setAdded(previous => [...previous, item])
      addLine(item.id)
      setAdding(false)
    }} />}
  </>
}
