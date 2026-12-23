import { useState, type RefObject } from 'react'

import { Button } from '@/components/ui/button'
import type { ArmoryPaperRead, ArmoryReturnCreate } from '@/lib/api'

import { Ltr } from '../ArmoryLtr'
import { orgToday, useArmoryLocale, validPaperDate, wholeNumber } from '../armoryFormat'
import { useCreateArmoryReturn } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { NoteField, PaperDateField, QuantityField } from '../dialogs/ArmoryFields'

interface Draft { qty: string; closeRest: boolean }
const BLANK: Draft = { qty: '', closeRest: false }

interface Props {
  /** The Handing, following the live record so a conflict shows what is still out. */
  paper: ArmoryPaperRead
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(paper: ArmoryPaperRead): void
}

export function ReceiveBackDialog({ paper, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t, name } = useArmoryLocale()
  const receive = useCreateArmoryReturn()
  const [returnedOn, setReturnedOn] = useState(orgToday)
  const [note, setNote] = useState('')
  const [drafts, setDrafts] = useState<Readonly<Record<number, Draft>>>({})
  const outstanding = paper.lines.flatMap(line => line.remaining_qty ? [{ ...line, remaining: line.remaining_qty }] : [])

  const lines: ArmoryReturnCreate['lines'] = []
  let invalid = false
  for (const line of outstanding) {
    const { qty: raw, closeRest } = drafts[line.id] ?? BLANK
    const qty = wholeNumber(raw)
    if (qty === null || qty > line.remaining) invalid = true
    else if (qty > 0 || closeRest) lines.push({ line_id: line.id, expected_remaining_qty: line.remaining, qty, close_rest: closeRest && qty < line.remaining })
  }
  const blocked = !validPaperDate(returnedOn, paper.paper_date) ? 'needReturnDate' : invalid ? 'needQuantity' : lines.length === 0 ? 'needItems' : null

  function patch(lineId: number, change: Partial<Draft>) {
    setDrafts(previous => ({ ...previous, [lineId]: { ...(previous[lineId] ?? BLANK), ...change } }))
  }

  return <ArmoryDialog size="lg" title={t('assets.armory.receiveBack')} description={[paper.person && name(paper.person), `\u2066${paper.record_ref}\u2069`].filter(Boolean).join(' · ')}
    dirty={note !== '' || Object.keys(drafts).length > 0} busy={receive.isPending} error={receive.error} blocked={blocked && t(`assets.armory.${blocked}`)}
    submitLabel={t('assets.armory.receiveBack')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => receive.mutate({ handingId: paper.id, body: { returned_on: returnedOn, note: note.trim() || null, lines } }, { onSuccess: onSaved })}>
    <PaperDateField label={t('assets.armory.returnedOn')} min={paper.paper_date} value={returnedOn} onChange={setReturnedOn} />
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{t('assets.armory.stillOut')}</h3>
      <Button type="button" variant="secondary" className="min-h-11" onClick={() => setDrafts(Object.fromEntries(outstanding.map(line => [line.id, { qty: String(line.remaining), closeRest: false }])))}>
        {t('assets.armory.allBack')}
      </Button>
    </div>
    <ul className="divide-y divide-hairline rounded-lg border border-border">
      {outstanding.map(line => {
        const draft = drafts[line.id] ?? BLANK
        const qty = wholeNumber(draft.qty)
        const label = line.serial_code ? `${line.item.name} ${line.serial_code}` : line.item.name
        return <li key={line.id} className="space-y-1 px-3 py-2">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 flex-1">
              <span className="block font-medium wrap-anywhere"><bdi>{line.item.name}</bdi></span>
              <span className="text-xs text-muted-foreground">
                {line.serial_code ? <Ltr className="font-mono">{line.serial_code}</Ltr> : <>{t('assets.armory.stillOut')}: <Ltr className="tabular-nums">{line.remaining}</Ltr></>}
                {line.batch && <> · <Ltr className="font-mono">{line.batch.batch_ref}</Ltr></>}
              </span>
            </span>
            {line.serial_code ? <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-primary" aria-label={`${t('assets.armory.cameBack')}: ${label}`} checked={qty === 1} onChange={event => patch(line.id, { qty: event.target.checked ? '1' : '' })} />
              {t('assets.armory.cameBack')}
            </label> : <QuantityField label={label} value={draft.qty} max={line.remaining} onChange={next => patch(line.id, { qty: next })} />}
          </div>
          {!line.serial_code && qty !== null && qty < line.remaining && <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
            <input type="checkbox" className="size-4 accent-primary" checked={draft.closeRest} onChange={event => patch(line.id, { closeRest: event.target.checked })} />
            {t('assets.armory.closeRest')}
          </label>}
        </li>
      })}
    </ul>
    <NoteField value={note} onChange={setNote} />
  </ArmoryDialog>
}
