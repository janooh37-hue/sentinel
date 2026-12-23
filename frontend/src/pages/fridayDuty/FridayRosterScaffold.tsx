import { useId } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { fridayErrorMessage } from '@/lib/fridayDutyApi'

export const rosterFieldClass = 'min-h-11 w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm text-foreground'
export const rosterButtonClass = 'h-auto min-h-9 whitespace-normal py-2 text-start leading-snug max-sm:min-h-11'

export function RosterSelect<T extends string>({ label, name, value, options, disabled, onChange }: {
  label: string
  /** Full accessible name when the visible label repeats on every row. */
  name?: string
  value: T
  options: readonly { value: T; label: string }[]
  disabled?: boolean
  onChange: (value: T) => void
}) {
  const id = useId()
  return (
    <div className="grid min-w-0 gap-1 self-start text-sm font-medium">
      <label htmlFor={id}>{label}</label>
      <Select value={value} disabled={disabled} onValueChange={(next) => {
        const option = options.find((item) => item.value === next)
        if (option) onChange(option.value)
      }}>
        <SelectTrigger id={id} aria-label={name} className="h-auto min-h-11 min-w-0 bg-background py-2 text-start font-normal">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  )
}

export function RosterError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border bg-surface px-3 py-2 text-sm">
      <p role="alert" className="min-w-0 flex-1 wrap-anywhere text-destructive-text">{fridayErrorMessage(error)}</p>
      {onRetry && <Button size="sm" variant="outline" onClick={onRetry}>{t('fridayDuty.reload')}</Button>}
    </div>
  )
}

export function RosterDialogBody({ title, description, children, footer, wide, returnFocusRef }: {
  title: string
  description: string
  children: React.ReactNode
  footer?: React.ReactNode
  wide?: boolean
  returnFocusRef?: React.RefObject<HTMLElement | null>
}) {
  return (
    <DialogContent className={wide ? 'max-w-4xl' : undefined} returnFocusRef={returnFocusRef}>
      <DialogHeader className="shrink-0 border-b px-4 py-4 pe-16 sm:px-5 sm:pe-16">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 overflow-auto overscroll-contain px-4 py-4 sm:px-5">{children}</div>
      {footer && <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t px-4 py-3 sm:px-5">{footer}</div>}
    </DialogContent>
  )
}
