import { useState, type RefObject } from 'react'

import { Button } from '@/components/ui/button'
import type { ArmoryPaperRead, ArmoryReturnCreate } from '@/lib/api'
import { newFeedbackId } from '@/lib/feedback'

import { Ltr } from '../ArmoryLtr'
import { orgToday, useArmoryLocale, validPaperDate, wholeNumber } from '../armoryFormat'
import { isArmoryOutcomeUnknown, useCreateArmoryReturn } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { NoteField, PaperDateField, QuantityField } from '../dialogs/ArmoryFields'

interface Entry { qty: string; closeRest: boolean }
/** `out` is what was still out when the keeper filled the line: the entry means that much and no more. */
interface Draft extends Entry { out: number }
const BLANK: Entry = { qty: '', closeRest: false }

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
  const [requestId] = useState(newFeedbackId)
  const [today] = useState(orgToday)
  const [returnedOn, setReturnedOn] = useState(today)
  const [note, setNote] = useState('')
  const [drafts, setDrafts] = useState<Readonly<Record<number, Draft>>>({})
  // Saving refreshes the Handing before it answers; that change is this form's own.
  const sent = receive.isPending || receive.isSuccess || isArmoryOutcomeUnknown(receive.error)
  const rows = paper.lines.flatMap(line => {
    const out = line.remaining_qty ?? 0
    const draft: Draft | undefined = drafts[line.id]
    return out > 0 || draft ? [{ line, out, draft: draft ?? { ...BLANK, out }, changed: draft !== undefined && draft.out !== out && !sent }] : []
  })

  const lines: ArmoryReturnCreate['lines'] = []
  let invalid = false
  for (const { line, draft } of rows) {
    const qty = wholeNumber(draft.qty)
    if (qty === null || qty > draft.out) invalid = true
    else if (qty > 0 || draft.closeRest) lines.push({ line_id: line.id, expected_remaining_qty: draft.out, qty, close_rest: draft.closeRest && qty < draft.out })
  }
  const blocked = !validPaperDate(returnedOn, paper.paper_date) ? 'needReturnDate' : rows.some(row => row.changed) ? 'returnChanged'
    : invalid ? 'needQuantity' : lines.length === 0 ? 'needItems' : null

  function patch(lineId: number, draft: Draft, change: Partial<Entry>) {
    const next = { ...draft, ...change }
    setDrafts(previous => {
      const drafts = { ...previous, [lineId]: next }
      if (!next.qty && !next.closeRest) delete drafts[lineId]
      return drafts
    })
  }
  const send = (variables: { handingId: number; body: ArmoryReturnCreate }) => receive.mutate(variables, { onSuccess: onSaved })

  return <ArmoryDialog size="lg" title={t('assets.armory.receiveBack')} description={[paper.person && name(paper.person), `\u2066${paper.record_ref}\u2069`].filter(Boolean).join(' · ')}
    dirty={returnedOn !== today || note !== '' || Object.keys(drafts).length > 0} busy={receive.isPending} error={receive.error} blocked={blocked && t(`assets.armory.${blocked}`)}
    submitLabel={t('assets.armory.receiveBack')} returnFocusRef={returnFocusRef} onClose={onClose}
    onResend={() => { if (receive.variables) send(receive.variables) }}
    onSubmit={() => send({ handingId: paper.id, body: { request_id: requestId, returned_on: returnedOn, note: note.trim() || null, lines } })}>
    <PaperDateField label={t('assets.armory.returnedOn')} min={paper.paper_date} value={returnedOn} onChange={setReturnedOn} />
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold">{t('assets.armory.stillOut')}</h3>
      <Button type="button" variant="secondary" className="min-h-11" onClick={() => setDrafts(previous => ({
        // Lines already filled, or marked lost, stay as they are.
        ...Object.fromEntries(rows.map(({ line, out }) => [line.id, { qty: String(out), closeRest: false, out }])), ...previous,
      }))}>
        {t('assets.armory.allBack')}
      </Button>
    </div>
    <ul className="divide-y divide-hairline rounded-lg border border-border empty:hidden">
      {rows.map(({ line, out, draft, changed }) => {
        const qty = wholeNumber(draft.qty)
        const label = line.serial_code ? `${line.item.name} ${line.serial_code}` : line.item.name
        return <li key={line.id} className="space-y-1 px-3 py-2">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-3">
            <span className="min-w-0 flex-1">
              <span className="block font-medium wrap-anywhere"><bdi>{line.item.name}</bdi></span>
              <span className="text-xs text-muted-foreground">
                {line.serial_code ? <Ltr className="font-mono">{line.serial_code}</Ltr> : <>{t('assets.armory.stillOut')}: <Ltr className="tabular-nums">{draft.out}</Ltr></>}
                {line.batch && <> · <Ltr className="font-mono">{line.batch.batch_ref}</Ltr></>}
              </span>
            </span>
            {line.serial_code ? <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input type="checkbox" className="size-4 accent-primary" aria-label={`${t('assets.armory.cameBack')}: ${label}`} checked={qty === 1} onChange={event => patch(line.id, draft, { qty: event.target.checked ? '1' : '', closeRest: false })} />
              {t('assets.armory.cameBack')}
            </label> : <QuantityField label={label} value={draft.qty} max={draft.out} onChange={next => patch(line.id, draft, { qty: next })} />}
          </div>
          {qty !== null && qty < draft.out && <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-muted-foreground">
            <input type="checkbox" className="size-4 accent-primary" aria-label={line.serial_code ? `${t('assets.armory.serialLost')}: ${label}` : undefined} checked={draft.closeRest} onChange={event => patch(line.id, draft, { closeRest: event.target.checked })} />
            {t(line.serial_code ? 'assets.armory.serialLost' : 'assets.armory.closeRest')}
          </label>}
          {changed && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive-text">
            {t('assets.armory.lineChanged', { count: out })}
            <Button type="button" variant="ghost" className="min-h-11" onClick={() => patch(line.id, draft, BLANK)}>{t('assets.armory.clear')}</Button>
          </div>}
        </li>
      })}
    </ul>
    <NoteField value={note} onChange={setNote} />
  </ArmoryDialog>
}
