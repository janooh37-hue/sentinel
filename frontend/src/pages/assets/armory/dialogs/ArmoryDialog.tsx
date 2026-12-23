import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react'
import { useBlocker } from 'react-router-dom'

import { DialogBody, DialogFooter, DialogShell, FormAlert } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'

import { useArmoryLocale } from '../armoryFormat'
import { armoryErrorMessage, isArmoryAccessError, isArmoryOutcomeUnknown } from '../armoryQueries'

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
  /** Another dialog is open over this one and handles browser Back. */
  covered?: boolean
  onSubmit(): void
  /** Sends the last request again, unchanged. The server answers a repeat with the paper it already saved. */
  onResend?(): void
  onClose(): void
  children: ReactNode
}

/** Shared Armory form frame: guarded close, one submit reason, and no draft left on screen after access is lost. */
export function ArmoryDialog({ title, description, size, dirty, busy, error, blocked, submitLabel, destructive, returnFocusRef, covered = false, onSubmit, onResend, onClose, children }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  const id = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const [confirming, setConfirming] = useState(false)
  // A denied read is evicted and would then look unread, so the first denial stays.
  const [denial, setDenial] = useState<unknown>(null)
  if (denial === null && isArmoryAccessError(error)) setDenial(error)
  const denied = denial !== null
  const unsure = !denied && isArmoryOutcomeUnknown(error)
  // The entries may be saved: they stay as sent until the server says which.
  const locked = unsure && onResend !== undefined
  const reason = locked ? null : blocked

  function requestClose() {
    if (busy) return
    if (dirty && !denied) setConfirming(true)
    else onClose()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    // A dialog opened from this form is a React child, so its submit bubbles here.
    event.stopPropagation()
    if (busy || denied || reason !== null) return
    if (locked) onResend()
    else onSubmit()
  }

  return <>
    <DialogShell open onOpenChange={open => { if (!open) requestClose() }} title={title} description={description} size={size} busy={busy} returnFocusRef={returnFocusRef}>
      <form noValidate className="flex min-h-0 flex-1 flex-col" aria-busy={busy} onSubmit={submit}>
        <DialogBody>
          {!denied && <fieldset disabled={busy || locked} className="flex min-w-0 flex-col gap-4">{children}</fieldset>}
          <FormAlert id={`${id}-error`} message={locked ? t('assets.armory.errors.unsure') : denied || error ? armoryErrorMessage(denial ?? error) : null} />
        </DialogBody>
        <DialogFooter>
          {!denied && <p id={`${id}-blocked`} role="status" className="me-auto text-xs text-muted-foreground">{busy ? t('common.saving') : reason}</p>}
          <Button ref={cancelRef} type="button" variant="secondary" className="min-h-11" disabled={busy} onClick={requestClose}>{t('assets.armory.cancel')}</Button>
          {!denied && <Button type="submit" variant={destructive ? 'destructive' : 'default'} className="min-h-11" disabled={busy || reason !== null} aria-describedby={`${id}-blocked`}>{submitLabel}</Button>}
        </DialogFooter>
      </form>
    </DialogShell>
    <ConfirmDialog open={confirming} onOpenChange={setConfirming} title={t('assets.armory.discardTitle')} description={t(unsure ? 'assets.armory.discardUnsure' : 'assets.armory.discardHint')}
      confirmLabel={t('assets.armory.discard')} destructive returnFocusRef={cancelRef} onConfirm={onClose} />
    {!covered && <BackCloses onBack={requestClose} />}
  </>
}

/** Browser or phone Back closes the open form, with its question, instead of changing the page under it. */
function BackCloses({ onBack }: { onBack(): void }) {
  const blocker = useBlocker(({ historyAction }) => historyAction === 'POP')
  useEffect(() => {
    if (blocker.state !== 'blocked') return
    blocker.reset()
    onBack()
  }, [blocker, onBack])
  return null
}
