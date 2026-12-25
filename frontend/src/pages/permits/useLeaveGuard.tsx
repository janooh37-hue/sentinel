import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { BackGuard } from './BackGuard'

/**
 * Asks before rows and scans that are not saved yet are thrown away, whichever way the
 * dialog is left: Cancel, Escape, a link, Back or a reload. A save under way cannot be
 * taken back, so until it ends the dialog stays. Give `close` for a dialog that is not in
 * the URL: Back then closes it and stays on the page.
 */
export function useLeaveGuard(unsaved: boolean, saving: boolean, close?: () => void): {
  /** Leave by `go`, after asking when something would be lost. */
  leave: (go: () => void) => void
  /** Ask, then leave by `go`, whatever the state. */
  ask: (go: () => void) => void
  /** Call before leaving once everything is saved. */
  release: () => void
  element: React.JSX.Element
} {
  const { t } = useTranslation()
  const [question, setQuestion] = useState<{ go: () => void; stay?: () => void } | null>(null)
  const released = useRef(false)
  const release = useCallback(() => {
    released.current = true
  }, [])
  const onBack = (proceed: () => void, stay: () => void): void => {
    const go = close
      ? () => {
          stay()
          close()
        }
      : proceed
    if (unsaved) setQuestion({ go, stay })
    else go()
  }
  const ask = (go: () => void): void => setQuestion({ go })

  return {
    leave: (go) => {
      if (saving) return
      if (unsaved) ask(go)
      else go()
    },
    ask,
    release,
    element: (
      <>
        {/* Mounted only while needed, so the dialog under this one can hold its own. */}
        {(unsaved || saving || close) && (
          <BackGuard unsaved={unsaved} saving={saving} released={released} onBack={onBack} />
        )}
        <ConfirmDialog
          open={question !== null}
          onOpenChange={(open) => {
            if (open) return
            setQuestion(null)
            // The dialog reports closing before it confirms, so look once both ran.
            queueMicrotask(() => {
              if (!released.current) question?.stay?.()
            })
          }}
          title={t('permits.form.discardTitle')}
          description={t('permits.form.discardHelp')}
          confirmLabel={t('permits.form.discard')}
          destructive
          onConfirm={() => {
            release()
            question?.go()
          }}
        />
      </>
    ),
  }
}
