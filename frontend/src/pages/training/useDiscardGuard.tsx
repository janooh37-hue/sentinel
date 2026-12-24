import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useBeforeUnload, useBlocker } from 'react-router-dom'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'

/**
 * Asks before a changed form is thrown away, whichever way it is left: Cancel,
 * Escape, a tap outside, Back or a reload. A save under way cannot be taken
 * back, so until it ends the form just stays.
 */
export function useDiscardGuard(dirty: boolean, saving: boolean, onClose: () => void): {
  /** For every way to close the form without saving. */
  requestClose: () => void
  /** Call once saved, before navigating. */
  release: () => void
  confirm: React.JSX.Element
} {
  const { t } = useTranslation()
  const [asking, setAsking] = useState(false)
  const released = useRef(false)
  const blocker = useBlocker(useCallback(() => (dirty || saving) && !released.current, [dirty, saving]))
  useEffect(() => {
    if (saving && blocker.state === 'blocked') blocker.reset()
  }, [blocker, saving])
  useBeforeUnload((event) => { if ((dirty || saving) && !released.current) event.preventDefault() })
  const release = (): void => { released.current = true }

  function keep(): void {
    setAsking(false)
    if (blocker.state === 'blocked') blocker.reset()
  }
  return {
    requestClose: () => { if (dirty) setAsking(true); else onClose() },
    release,
    confirm: (
      <ConfirmDialog
        open={!saving && (asking || blocker.state === 'blocked')}
        onOpenChange={(open) => {
          // The dialog reports closing before it confirms, so look once both ran.
          if (!open) queueMicrotask(() => { if (!released.current) keep() })
        }}
        title={t('training.form.discardTitle')}
        confirmLabel={t('training.form.discard')}
        destructive
        onConfirm={() => {
          release()
          if (blocker.state === 'blocked') blocker.proceed()
          else onClose()
        }}
      />
    ),
  }
}
