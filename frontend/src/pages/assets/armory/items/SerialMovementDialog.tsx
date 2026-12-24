import { useState, type RefObject } from 'react'

import { Button } from '@/components/ui/button'
import type { ArmorySafeRead, ArmorySerialRead } from '@/lib/api'
import { isolateBidi } from '@/lib/useCapabilityCatalog'

import { safeLabel, serialStateKey, useArmoryLocale } from '../armoryFormat'
import { useMoveArmorySerial } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { ArmorySelect, NoteField } from '../dialogs/ArmoryFields'
import { SERIAL_ACTIONS, type SerialAction } from './serialActions'

interface Props {
  /** The serial as it was when the keeper opened this form. */
  serial: ArmorySerialRead
  /** The same serial in the live register; missing once it left the open safe. */
  live: ArmorySerialRead | undefined
  safes: ArmorySafeRead[]
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(): void
}

/** The action applies to the state the keeper saw. When the register moves on, it is reviewed and chosen again. */
export function SerialMovementDialog({ serial: opened, live, safes, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const move = useMoveArmorySerial()
  const [serial, setSerial] = useState(opened)
  const [chosen, setAction] = useState<SerialAction | ''>('')
  const [destinationId, setDestinationId] = useState<number | null>(null)
  const [reason, setReason] = useState('')
  const destinations = safes.filter(safe => safe.id !== serial.safe?.id)
  const actions = (serial.state ? SERIAL_ACTIONS[serial.state] : []).filter(action => action !== 'transfer' || destinations.length > 0)
  const action = actions.find(value => value === chosen)
  const destination = destinations.find(safe => safe.id === destinationId)
  // Saving refreshes the register before it answers; that change is this form's own.
  const changed = !move.isPending && !move.isSuccess
    && (live?.last_posting_id !== serial.last_posting_id || live.state !== serial.state || live.safe?.id !== serial.safe?.id)
  const place = (row: ArmorySerialRead) => [row.safe && isolateBidi(safeLabel(row.safe)), row.state && t(serialStateKey(row.state))].filter(Boolean).join(' · ')
  const blocked = changed ? 'reviewChange' : !action ? 'chooseState' : action === 'transfer' && !destination ? 'chooseSafe' : null

  return <ArmoryDialog size="md" title={t('assets.armory.changeState')}
    description={[isolateBidi(serial.item.name), `\u2066${serial.serial_code}\u2069`, place(serial)].filter(Boolean).join(' · ')}
    dirty={chosen !== '' || reason !== ''} busy={move.isPending} error={move.error} blocked={blocked && t(`assets.armory.${blocked}`)}
    submitLabel={t('assets.armory.save')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => {
      if (!action || !serial.state || !serial.safe) return
      move.mutate({ serialId: serial.id, body: {
        action, expected_state: serial.state, expected_safe_id: serial.safe.id, expected_posting_id: serial.last_posting_id,
        destination_safe_id: action === 'transfer' ? destination?.id ?? null : null, reason: reason.trim() || null,
      } }, { onSuccess: onSaved })
    }}>
    {changed && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-sm">
      <p className="min-w-0 flex-1 basis-48">{live ? <>{t('assets.armory.serialChanged')} <strong>{place(live)}</strong></> : t('assets.armory.serialLeft')}</p>
      {live && <Button type="button" variant="secondary" className="min-h-11" onClick={() => { setSerial(live); setAction(''); setDestinationId(null); move.reset() }}>{t('assets.armory.chooseAgain')}</Button>}
    </div>}
    <ArmorySelect label={t('assets.armory.action')} value={action ?? ''} onChange={event => setAction(actions.find(value => value === event.target.value) ?? '')}>
      <option value="">{t('assets.armory.chooseState')}</option>
      {actions.map(value => <option key={value} value={value}>{t(`assets.armory.serialAction.${value}`)}</option>)}
    </ArmorySelect>
    {action === 'transfer' && <ArmorySelect label={t('assets.armory.destination')} value={destination?.id ?? ''} onChange={event => setDestinationId(Number(event.target.value) || null)}>
      <option value="">{t('assets.armory.chooseSafe')}</option>
      {destinations.map(safe => <option key={safe.id} value={safe.id} dir="auto">{safeLabel(safe)}</option>)}
    </ArmorySelect>}
    <NoteField label={t('assets.armory.reasonOptional')} value={reason} onChange={setReason} />
  </ArmoryDialog>
}
