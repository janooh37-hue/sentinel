import { useId, useState, type RefObject } from 'react'

import { Field } from '@/components/forms/DialogShell'
import { Input } from '@/components/ui/input'
import type { ArmorySafeRead } from '@/lib/api'

import { safeLabel, useArmoryLocale } from '../armoryFormat'
import { isArmoryOutcomeUnknown, useSaveArmorySafe } from '../armoryQueries'
import { ArmoryDialog } from './ArmoryDialog'
import { SavedMeanwhile } from './SavedMeanwhile'

interface Props {
  /** The safe to rename, or `null` to add one. */
  safe: ArmorySafeRead | null
  /** The same safe in the live list. */
  live: ArmorySafeRead | undefined
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(safe: ArmorySafeRead): void
}

export function ArmorySafeDialog({ safe: clicked, live, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  const save = useSaveArmorySafe()
  const [safe, setSafe] = useState(clicked)
  const [name, setName] = useState(safe?.name ?? '')
  const [workSite, setWorkSite] = useState(safe?.work_site ?? '')
  const changed = !save.isPending && !save.isSuccess && !isArmoryOutcomeUnknown(save.error) && safe !== null && live !== undefined && (live.name !== safe.name || live.work_site !== safe.work_site)
  /** Keeping my changes still takes over what I did not touch. */
  function review(keep: boolean) {
    if (!safe || !live) return
    if (!keep || name === safe.name) setName(live.name)
    if (!keep || workSite === (safe.work_site ?? '')) setWorkSite(live.work_site ?? '')
    setSafe(live)
    save.reset()
  }
  return <ArmoryDialog size="md" title={t(safe ? 'assets.armory.editSafe' : 'assets.armory.addSafe')} description={t('assets.armory.safeHint')}
    dirty={name !== (safe?.name ?? '') || workSite !== (safe?.work_site ?? '')} busy={save.isPending} error={save.error}
    blocked={changed ? t('assets.armory.reviewChange') : name.trim() ? null : t('assets.armory.needName')} submitLabel={t('assets.armory.save')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => save.mutate({ safe: safe && { id: safe.id, seen: { name: safe.name, work_site: safe.work_site } }, body: { name: name.trim(), work_site: workSite.trim() || null } }, { onSuccess: onSaved })}>
    {changed && <SavedMeanwhile now={safeLabel(live)} onKeep={() => review(true)} onUseSaved={() => review(false)} />}
    <Field id={`${id}-name`} label={t('assets.armory.safeName')} required>
      <Input id={`${id}-name`} dir="auto" className="min-h-11" required maxLength={120} value={name} onChange={event => setName(event.target.value)} />
    </Field>
    <Field id={`${id}-site`} label={t('assets.armory.workSite')}>
      <Input id={`${id}-site`} dir="auto" className="min-h-11" maxLength={120} value={workSite} onChange={event => setWorkSite(event.target.value)} />
    </Field>
  </ArmoryDialog>
}
