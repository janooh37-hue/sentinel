import { Button } from '@/components/ui/button'

import { useArmoryLocale } from '../armoryFormat'

/** Another keeper saved this record while the form was open: saving now would undo that change unseen. */
export function SavedMeanwhile({ now, onKeep, onUseSaved }: { now: string; onKeep(): void; onUseSaved(): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  return <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-sm">
    <p className="min-w-0 flex-1 basis-48 wrap-anywhere">{t('assets.armory.savedMeanwhile')} <strong><bdi>{now}</bdi></strong></p>
    <Button type="button" variant="secondary" className="min-h-11" onClick={onKeep}>{t('assets.armory.guardsPane.keepChanges')}</Button>
    <Button type="button" variant="secondary" className="min-h-11" onClick={onUseSaved}>{t('assets.armory.guardsPane.useSaved')}</Button>
  </div>
}
