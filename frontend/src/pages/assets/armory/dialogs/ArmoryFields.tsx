import { useId, type ComponentPropsWithRef } from 'react'

import { Field } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import type { ArmorySafeRead } from '@/lib/api'
import { cn, normalizeDigits } from '@/lib/utils'

import { orgToday, safeLabel, useArmoryLocale, wholeNumber } from '../armoryFormat'

type SelectProps = ComponentPropsWithRef<'select'> & { label: string }
export function ArmorySelect({ label, className, children, ...props }: SelectProps): React.JSX.Element {
  const id = useId()
  return <div className={cn('min-w-0', className)}><Field id={id} label={label}>
    <select {...props} id={id} className={cn(NATIVE_SELECT, 'min-h-11 w-full')}>{children}</select>
  </Field></div>
}

export function SafeSelect({ safes, value, onChange }: { safes: ArmorySafeRead[]; value: number | null; onChange(safeId: number | null): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  return <ArmorySelect label={t('assets.armory.safe')} value={value ?? ''} onChange={event => onChange(Number(event.target.value) || null)}>
    <option value="">{t('assets.armory.chooseSafe')}</option>
    {safes.map(safe => <option key={safe.id} value={safe.id} dir="auto">{safeLabel(safe)}</option>)}
  </ArmorySelect>
}

/** The date written on the paper: never later than today. */
export function PaperDateField({ label, value, min, onChange }: { label: string; value: string; min?: string; onChange(value: string): void }): React.JSX.Element {
  const id = useId()
  return <Field id={id} label={label} required>
    <Input id={id} type="date" dir="ltr" className="min-h-11" required min={min} max={orgToday()} value={value} onChange={event => onChange(event.target.value)} />
  </Field>
}

export function NoteField({ label, value, onChange }: { label?: string; value: string; onChange(value: string): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  return <Field id={id} label={label ?? t('assets.armory.note')}>
    <Textarea id={id} dir="auto" rows={2} maxLength={500} value={value} onChange={event => onChange(event.target.value)} />
  </Field>
}

export function QuantityField({ label, value, max, onChange }: { label: string; value: string; max: number; onChange(value: string): void }): React.JSX.Element {
  const { t } = useArmoryLocale()
  const amount = wholeNumber(value)
  const over = amount !== null && amount > max
  const step = (delta: number) => onChange(String(Math.max(0, Math.min(max, (amount ?? 0) + delta))))
  return <div className="flex flex-col items-end gap-1">
    <div role="group" aria-label={label} className="flex w-fit items-center rounded-md border border-border bg-surface">
      <Button type="button" variant="ghost" className="min-h-11 min-w-11 px-0" aria-label={t('assets.armory.decrease', { item: label })} disabled={!amount} onClick={() => step(-1)}>−</Button>
      <Input inputMode="numeric" dir="ltr" autoComplete="off" aria-label={`${t('assets.armory.quantity')}: ${label}`} aria-invalid={over || amount === null || undefined}
        className="min-h-11 w-16 border-0 px-1 text-center tabular-nums shadow-none" placeholder="0" value={value} onChange={event => onChange(normalizeDigits(event.target.value))} />
      <Button type="button" variant="ghost" className="min-h-11 min-w-11 px-0" aria-label={t('assets.armory.increase', { item: label })} disabled={(amount ?? 0) >= max} onClick={() => step(1)}>+</Button>
    </div>
    {over && <p role="status" className="text-xs text-warning">{t('assets.armory.onlyLeft', { count: max })}</p>}
  </div>
}
