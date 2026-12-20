import { useId, useState, type RefObject } from 'react'
import { LockKeyhole, Send } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { postComposeName } from './PostComposeDraft'
import type { PostLink, PostPermit, PostPerson, PostWarning } from './postApi'

function permitKey({ book_id, version_id, user_id }: PostPermit): string {
  return `${book_id}:${version_id}:${user_id}`
}

export function PostComposeAccessDialog({
  warnings,
  books,
  recipients,
  busy,
  returnFocusRef,
  submitLabel,
  error,
  onCancel,
  onSend,
}: {
  warnings: PostWarning[]
  books: PostLink[]
  recipients: PostPerson[]
  busy: boolean
  returnFocusRef: RefObject<HTMLButtonElement | null>
  submitLabel?: string
  error?: string
  onCancel: () => void
  onSend: (permits: PostPermit[]) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const labelId = useId()
  const [allowed, setAllowed] = useState<Set<string>>(() => new Set())
  const peopleById = new Map(recipients.map((person) => [person.id, person]))
  const linksByVersion = new Map(books.map((link) => [`${link.book_id}:${link.version_id ?? 0}`, link]))

  return (
    <DialogRoot
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel()
      }}
    >
      <DialogContent hideClose returnFocusRef={returnFocusRef} className="max-w-xl" aria-busy={busy}>
        <header className="shrink-0 border-b border-border p-4 sm:p-5">
          <DialogTitle className="flex items-center gap-2">
            <LockKeyhole className="size-4 shrink-0 text-warning" aria-hidden />
            {t('accessTitle')}
          </DialogTitle>
          <DialogDescription className="mt-2">{t('accessDescription')}</DialogDescription>
        </header>
        <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto overscroll-contain px-4 sm:px-5">
          {warnings.map((warning) => {
            const key = permitKey(warning)
            const book = linksByVersion.get(`${warning.book_id}:${warning.version_id}`)
            const person = peopleById.get(warning.user_id)
            return (
              <li key={key} className="space-y-1 py-3 text-sm wrap-anywhere">
                <p id={`${labelId}-${key}-recipient`} className="font-semibold">
                  <bdi>{person ? postComposeName(person, i18n.language) : t('recipient')}</bdi>
                </p>
                <p id={`${labelId}-${key}-book`} className="flex flex-wrap items-baseline gap-x-2">
                  {book?.ref && (
                    <bdi dir="ltr" className="font-mono text-xs tabular-nums">
                      {book.ref}
                    </bdi>
                  )}
                  <bdi>{book?.subject ?? t('linkedBook')}</bdi>
                  {warning.version_id > 0 && (
                    <span className="text-xs text-muted-foreground">
                      {t('versionId', { id: warning.version_id })}
                    </span>
                  )}
                </p>
                {warning.eligible ? (
                  <label className="inline-flex min-h-11 cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={allowed.has(key)}
                      disabled={busy}
                      aria-describedby={`${labelId}-${key}-recipient ${labelId}-${key}-book`}
                      onChange={(event) => {
                        const checked = event.target.checked
                        setAllowed((previous) => {
                          const next = new Set(previous)
                          if (checked) next.add(key)
                          else next.delete(key)
                          return next
                        })
                      }}
                    />
                    {t('limitedView')}
                  </label>
                ) : (
                  <p className="text-muted-foreground">{t('accessRestricted')}</p>
                )}
              </li>
            )
          })}
        </ul>
        {error && <p role="alert" className="px-4 text-sm text-destructive-text wrap-anywhere sm:px-5">{error}</p>}
        <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border p-4 sm:p-5">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
            {t('keepEditing')}
          </Button>
          <Button
            type="button"
            disabled={busy}
            onClick={() =>
              onSend(
                warnings.flatMap(({ eligible, ...permit }) =>
                  eligible && allowed.has(permitKey(permit)) ? [permit] : [],
                ),
              )
            }
          >
            <Send className="size-4 shrink-0 rtl:-scale-x-100" aria-hidden />
            {busy ? t('sending') : (submitLabel ?? t('send'))}
          </Button>
        </footer>
      </DialogContent>
    </DialogRoot>
  )
}

export function PostComposeLeaveDialog({
  open,
  saving,
  locked,
  error,
  onCancel,
  onLeave,
  onSave,
  saveLabel,
}: {
  open: boolean
  saving: boolean
  locked: boolean
  error: string | null
  onCancel: () => void
  onLeave: () => void
  onSave?: () => void
  saveLabel?: string
}): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  return (
    <AlertDialog
      open={open}
      onOpenChange={(value) => {
        if (!value && !locked) onCancel()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('leaveTitle')}</AlertDialogTitle>
          <AlertDialogDescription>{t('leaveDescription')}</AlertDialogDescription>
        </AlertDialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={locked} onClick={onCancel}>{t('keepEditing')}</AlertDialogCancel>
          <Button
            type="button"
            variant="ghost"
            className="text-destructive"
            disabled={locked || saving}
            onClick={onLeave}
          >
            {t('leaveUnsaved')}
          </Button>
          {onSave && (
            <Button type="button" disabled={locked} onClick={onSave}>
              {saving ? t('saving') : (saveLabel ?? t('saveAndLeave'))}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
