import { useState, type RefObject } from 'react'

import type { ArmoryItemRef, ArmoryStockRead } from '@/lib/api'
import { isolateBidi } from '@/lib/useCapabilityCatalog'

import { safeLabel, useArmoryLocale } from '../armoryFormat'
import { useRegisterArmorySerials } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { BLANK_ENTRY, inspectIntakeEntries } from './intakeEntry'
import { IntakeEntryFields } from './intakeFields'

/** Numbers units that opening stock counted without their serials. */
export function RecordSerialsDialog({ item, stock, returnFocusRef, onClose }: {
  item: ArmoryItemRef
  stock: ArmoryStockRead
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
}): React.JSX.Element {
  const { t } = useArmoryLocale()
  const register = useRegisterArmorySerials()
  const [draft, setDraft] = useState(BLANK_ENTRY)
  const [inspection] = inspectIntakeEntries([{ itemId: item.id, kind: item.kind, draft }])
  const codes = inspection.entry?.type === 'serial' ? inspection.entry.serial_codes : []
  const blocked = inspection.error ? t(`assets.armory.${inspection.error}`)
    : codes.length === 0 ? t('assets.armory.needSerialEntry')
      : codes.length > stock.unnumbered_qty ? t('assets.armory.onlyUnnumbered', { count: stock.unnumbered_qty }) : null

  return <ArmoryDialog size="md" title={t('assets.armory.recordSerials')} description={`${isolateBidi(item.name)} · ${isolateBidi(safeLabel(stock.safe))}`}
    dirty={draft.serialText !== ''} busy={register.isPending} error={register.error} blocked={blocked}
    submitLabel={t('assets.armory.save')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => register.mutate({ itemId: item.id, body: { safe_id: stock.safe.id, serial_codes: codes } }, { onSuccess: onClose })}>
    <p className="text-sm">{t('assets.armory.recordSerialsHint')}</p>
    <IntakeEntryFields kind={item.kind} draft={draft} inspection={inspection} onChange={setDraft} />
  </ArmoryDialog>
}
