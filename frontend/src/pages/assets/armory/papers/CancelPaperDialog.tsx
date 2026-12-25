import { useState, type RefObject } from 'react'

import type { ArmoryPaperRead } from '@/lib/api'

import { useArmoryLocale } from '../armoryFormat'
import { useCancelArmoryPaper } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { NoteField } from '../dialogs/ArmoryFields'

export function CancelPaperDialog({ paper, returnFocusRef, onClose, onSaved }: {
  paper: ArmoryPaperRead
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(): void
}): React.JSX.Element {
  const { t } = useArmoryLocale()
  const cancel = useCancelArmoryPaper()
  const [reason, setReason] = useState('')
  return <ArmoryDialog size="md" title={t('assets.armory.cancelPaper')} description={`\u2066${paper.record_ref}\u2069 · ${t('assets.armory.cancelHint')}`}
    dirty={reason !== ''} busy={cancel.isPending} error={cancel.error} blocked={reason.trim() ? null : t('assets.armory.needReason')} destructive
    submitLabel={t('assets.armory.cancelPaper')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => cancel.mutate({ paperId: paper.id, reason: reason.trim() }, { onSuccess: onSaved })}>
    <NoteField label={t('assets.armory.reason')} value={reason} onChange={setReason} />
  </ArmoryDialog>
}
