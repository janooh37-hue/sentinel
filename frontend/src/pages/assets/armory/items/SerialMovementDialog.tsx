import { useState, type RefObject } from 'react'

import type { ArmorySafeRead, ArmorySerialRead } from '@/lib/api'
import { isolateBidi } from '@/lib/useCapabilityCatalog'

import { safeLabel, serialStateKey, useArmoryLocale } from '../armoryFormat'
import { useMoveArmorySerial } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { ArmorySelect, NoteField } from '../dialogs/ArmoryFields'
import { SERIAL_ACTIONS, type SerialAction } from './serialActions'

interface Props {
  serial: ArmorySerialRead
  safes: ArmorySafeRead[]
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(): void
}

/** `serial` follows the live register, so a conflict re-renders the choices that still apply. */
export function SerialMovementDialog({ serial, safes, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const move = useMoveArmorySerial()
  const [chosen, setAction] = useState<SerialAction | ''>('')
  const [destinationId, setDestinationId] = useState<number | null>(null)
  const [reason, setReason] = useState('')
  const destinations = safes.filter(safe => safe.id !== serial.safe?.id)
  const actions = (serial.state ? SERIAL_ACTIONS[serial.state] : []).filter(action => action !== 'transfer' || destinations.length > 0)
  const action = actions.find(value => value === chosen)
  const destination = destinations.find(safe => safe.id === destinationId)
  const blocked = !action ? 'chooseState' : action === 'transfer' && !destination ? 'chooseSafe' : null

  return <ArmoryDialog size="md" title={t('assets.armory.changeState')}
    description={[isolateBidi(serial.item.name), `\u2066${serial.serial_code}\u2069`, serial.safe && isolateBidi(safeLabel(serial.safe)), serial.state && t(serialStateKey(serial.state))].filter(Boolean).join(' · ')}
    dirty={chosen !== '' || reason !== ''} busy={move.isPending} error={move.error} blocked={blocked && t(`assets.armory.${blocked}`)}
    submitLabel={t('assets.armory.save')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => {
      if (!action || !serial.state || !serial.safe) return
      move.mutate({ serialId: serial.id, body: {
        action, expected_state: serial.state, expected_safe_id: serial.safe.id, expected_posting_id: serial.last_posting_id,
        destination_safe_id: action === 'transfer' ? destination?.id ?? null : null, reason: reason.trim() || null,
      } }, { onSuccess: onSaved })
    }}>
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
