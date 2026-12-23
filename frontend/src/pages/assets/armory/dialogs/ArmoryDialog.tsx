import { useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'

import { DialogBody, DialogFooter, DialogShell, FormAlert } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

import { useArmoryLocale } from '../armoryFormat'
import { armoryErrorMessage, isArmoryAccessError } from '../armoryQueries'

interface Props {
  title: string
  description: string
  size?: 'md' | 'lg' | 'xl'
  /** Unsaved entries: closing asks first. */
  dirty: boolean
  busy: boolean
  /** The write error, or a 401/403 from any read the form depends on. */
  error: unknown
  /** Why the form cannot be saved yet; `null` when it can. */
  blocked: string | null
  submitLabel: string
  destructive?: boolean
  returnFocusRef: RefObject<HTMLElement | null>
  onSubmit(): void
  onClose(): void
  children: ReactNode
}

/** Shared Armory form frame: guarded close, one submit reason, and no draft left on screen after access is lost. */
export function ArmoryDialog({ title, description, size, dirty, busy, error, blocked, submitLabel, destructive, returnFocusRef, onSubmit, onClose, children }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [confirming, setConfirming] = useState(false)
  const denied = isArmoryAccessError(error)

  function requestClose() {
    if (busy) return
    if (dirty && !denied) setConfirming(true)
    else onClose()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    // A dialog opened from this form is a React child, so its submit bubbles here.
    event.stopPropagation()
    if (!busy && !denied && blocked === null) onSubmit()
  }

  return <>
    <DialogShell open onOpenChange={open => { if (!open) requestClose() }} title={title} description={description} size={size} busy={busy} returnFocusRef={returnFocusRef}>
      <form noValidate className="flex min-h-0 flex-1 flex-col" aria-busy={busy} onSubmit={submit}>
        <DialogBody>
          {!denied && <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">{children}</fieldset>}
          <FormAlert id={`${id}-error`} message={error ? armoryErrorMessage(error) : null} />
        </DialogBody>
        <DialogFooter>
          {!denied && <p id={`${id}-blocked`} role="status" className="me-auto text-xs text-muted-foreground">{busy ? t('common.saving') : blocked}</p>}
          <Button ref={cancelRef} type="button" variant="secondary" className="min-h-11" disabled={busy} onClick={requestClose}>{t('assets.armory.cancel')}</Button>
          {!denied && <Button type="submit" variant={destructive ? 'destructive' : 'default'} className="min-h-11" disabled={busy || blocked !== null} aria-describedby={`${id}-blocked`}>{submitLabel}</Button>}
        </DialogFooter>
      </form>
    </DialogShell>
    <ConfirmDialog open={confirming} onOpenChange={setConfirming} title={t('assets.armory.discardTitle')} description={t('assets.armory.discardHint')}
      confirmLabel={t('assets.armory.discard')} destructive returnFocusRef={cancelRef} onConfirm={onClose} />
  </>
}
