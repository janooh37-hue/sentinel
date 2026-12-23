import { useId, useState, type RefObject } from 'react'

import { Field } from '@/components/forms/DialogShell'
import { Input } from '@/components/ui/input'
import type { ArmoryItemCreate, ArmoryItemRef } from '@/lib/api'

import { useArmoryLocale } from '../armoryFormat'
import { isArmoryAccessError, isArmoryOutcomeUnknown, useCreateArmoryItem, useUpdateArmoryItem } from '../armoryQueries'
import { ArmoryDialog } from '../dialogs/ArmoryDialog'
import { ArmorySelect } from '../dialogs/ArmoryFields'
import { SavedMeanwhile } from '../dialogs/SavedMeanwhile'
import { ArmoryArt } from './ArmoryArt'
import { KIND_DEFAULTS } from './intakeEntry'

type Kind = ArmoryItemCreate['kind']
const KINDS: readonly Kind[] = ['firearm', 'ammunition', 'serial', 'quantity', 'expiry']
const EQUIPMENT_CATEGORIES = ['accessories', 'nonlethal', 'restraints', 'riot', 'comms'] as const
const DRAWINGS = [
  'rifle', 'pistol', 'magazine', 'rounds', 'sling', 'holster', 'tool', 'rod', 'scabbard', 'grip', 'adapter', 'case',
  'taser', 'spray', 'cartridge', 'cuffs', 'leg-irons', 'plastic', 'key', 'baton', 'helmet', 'shield', 'riot-suit', 'radio', 'bodycam', 'wand',
] as const satisfies readonly ArmoryItemCreate['drawing'][]

interface Props {
  /** The live item to rename, or `null` to add one. */
  item: ArmoryItemRef | null
  /** A 401/403 met by the form under this one. */
  accessError?: unknown
  onDenied?(error: unknown): void
  returnFocusRef: RefObject<HTMLElement | null>
  onClose(): void
  onSaved(item: ArmoryItemRef): void
}

export function ItemDialog({ item, accessError, onDenied, returnFocusRef, onClose, onSaved }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  const create = useCreateArmoryItem()
  const update = useUpdateArmoryItem()
  const [name, setName] = useState(item?.name ?? '')
  const [kind, setKind] = useState<Kind>(item?.kind ?? 'quantity')
  const [category, setCategory] = useState(item?.category ?? KIND_DEFAULTS.quantity.category)
  const [drawing, setDrawing] = useState(item?.drawing ?? KIND_DEFAULTS.quantity.drawing)
  const controlled = kind === 'firearm' || kind === 'ammunition'
  const [opened, setOpened] = useState(item)
  const start = opened ?? { name: '', kind: 'quantity', ...KIND_DEFAULTS.quantity }
  const saving = create.isPending || update.isPending
  const changed = !saving && !update.isSuccess && !isArmoryOutcomeUnknown(update.error) && item !== null && (item.name !== start.name || item.category !== start.category || item.drawing !== start.drawing)
  const body = { name: name.trim(), category, drawing }

  /** Keeping my changes still takes over what I did not touch. */
  function review(keep: boolean) {
    if (!item) return
    if (!keep || name === start.name) setName(item.name)
    if (!keep || category === start.category) setCategory(item.category)
    if (!keep || drawing === start.drawing) setDrawing(item.drawing)
    setOpened(item)
    update.reset()
  }

  return <ArmoryDialog size="lg" title={t(item ? 'assets.armory.editItem' : 'assets.armory.addItem')} description={t('assets.armory.itemHint')}
    dirty={name !== start.name || kind !== start.kind || category !== start.category || drawing !== start.drawing}
    busy={saving} error={accessError ?? create.error ?? update.error} blocked={changed ? t('assets.armory.reviewChange') : body.name ? null : t('assets.armory.needName')}
    submitLabel={t('assets.armory.save')} returnFocusRef={returnFocusRef} onClose={onClose}
    onSubmit={() => {
      const onError = (error: unknown) => { if (isArmoryAccessError(error)) onDenied?.(error) }
      if (item) update.mutate({ itemId: item.id, body: { ...body, seen: { name: start.name, category: start.category, drawing: start.drawing } } }, { onSuccess: onSaved, onError })
      else create.mutate({ ...body, kind }, { onSuccess: onSaved, onError })
    }}>
    {changed && <SavedMeanwhile now={`${item.name} · ${t(`assets.armory.categoryName.${item.category}`)} · ${t(`assets.armory.intake.drawingLabels.${item.drawing}`)}`} onKeep={() => review(true)} onUseSaved={() => review(false)} />}
    <Field id={`${id}-name`} label={t('assets.armory.itemName')} required>
      <Input id={`${id}-name`} dir="auto" className="min-h-11" required maxLength={120} value={name} onChange={event => setName(event.target.value)} />
    </Field>
    {!item && <fieldset className="min-w-0">
      <legend className="mb-2 text-sm font-medium">{t('assets.armory.trackedBy')}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {KINDS.map(value => <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-2 has-checked:border-primary has-checked:bg-primary-soft has-focus-visible:ring-2 has-focus-visible:ring-ring">
          <input type="radio" name={`${id}-kind`} className="size-4 accent-primary" checked={kind === value} onChange={() => {
            setKind(value)
            setCategory(KIND_DEFAULTS[value].category)
            setDrawing(KIND_DEFAULTS[value].drawing)
          }} />
          <span className="min-w-0 text-sm">
            <span className="block font-semibold">{t(`assets.armory.kind_${value}`)}</span>
            <span className="block text-xs text-muted-foreground">{t(`assets.armory.kind_${value}_hint`)}</span>
          </span>
        </label>)}
      </div>
    </fieldset>}
    <div className="grid items-end gap-3 sm:grid-cols-2">
      {!controlled && <ArmorySelect label={t('assets.armory.category')} value={category} onChange={event => {
        const next = EQUIPMENT_CATEGORIES.find(value => value === event.target.value)
        if (next) setCategory(next)
      }}>
        {EQUIPMENT_CATEGORIES.map(value => <option key={value} value={value}>{t(`assets.armory.categoryName.${value}`)}</option>)}
      </ArmorySelect>}
      <div className="flex items-end gap-2">
        <ArmorySelect className="flex-1" label={t('assets.armory.drawing')} value={drawing} onChange={event => {
          const next = DRAWINGS.find(value => value === event.target.value)
          if (next) setDrawing(next)
        }}>
          {DRAWINGS.map(value => <option key={value} value={value}>{t(`assets.armory.intake.drawingLabels.${value}`)}</option>)}
        </ArmorySelect>
        <ArmoryArt drawing={drawing} className="h-11 w-16 shrink-0" />
      </div>
    </div>
  </ArmoryDialog>
}
