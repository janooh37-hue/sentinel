import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, FilePenLine, Trash2 } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { api, apiErrorMessage } from '@/lib/api'
import type { BookRead, WordSessionRead } from '@/lib/api'
import { canAuthorBook } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { WordHandoffDialog } from '@/pages/books/WordHandoffDialog'

interface WordActionProps {
  book: BookRead
  isMobile?: boolean
  /** Scoped reporters have a separate own-paper gate; their DOCX URL is redacted. */
  scopedWord?: boolean
  onFinished?: (book: BookRead) => void
}

/** Trigger data for a menu-hosted rendering of `WordReopenButton` (record
 *  page Tools dropdown) — see the `onTriggerChange` doc below. */
export interface WordReopenTrigger {
  label: string
  icon: React.ReactNode
  disabled: boolean
  onClick: () => void
}

interface WordReopenButtonProps extends WordActionProps {
  iconOnly?: boolean
  /** Suppress the default standalone `<button>` — used when a caller renders
   *  the trigger itself (e.g. inside a dropdown menu item) via `onTriggerChange`.
   *  The mutation stays owned here; inmate-reporter handoffs stay mounted
   *  independently of the visible trigger markup. */
  hideTrigger?: boolean
  /** Called with the current trigger affordance (or null when not applicable)
   *  on every change. Lets a caller (e.g. a Tools dropdown) render its own
   *  menu-item markup for this action while `WordReopenButton` keeps owning
   *  the mutation and inmate-reporter handoff dialog independently of the
   *  trigger's container, so closing a dropdown does not drop the session. */
  onTriggerChange?: (trigger: WordReopenTrigger | null) => void
}
function useWordAccess(book: BookRead, scopedWord: boolean): boolean {
  const { has } = useCapabilities()
  return book.can_write && !book.voided_at && book.access_scope !== 'assigned_revision' &&
    (book.selected_version_id == null || book.selected_version_id === book.versions?.at(-1)?.id) &&
    (scopedWord ? has('documents.generate') && book.ref_number.startsWith('REPORT-') : canAuthorBook(book, has))
}

export function WordSessionActions({
  book,
  isMobile,
  scopedWord = false,
  onFinished,
}: WordActionProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [discardOpen, setDiscardOpen] = useState(false)
  const hintId = useId()
  const canEdit = useWordAccess(book, scopedWord)
  const session = book.edit_session
  const active = canEdit && session?.state === 'active'
  const save = useQuery({
    queryKey: ['word-save-status', book.id, session?.created_at],
    queryFn: () => api.getWordSaveStatus(book.id),
    enabled: active && !session?.last_put_at,
    refetchInterval: (query) => query.state.data?.last_put_at || query.state.error ? false : 5000,
    retry: false,
  })
  const saved = Boolean(session?.last_put_at || save.data?.last_put_at)
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['books'] })

  const finishMutation = useMutation({
    mutationFn: () => api.finishWordSession(book.id),
    onMutate: () => toast.loading(t('books.word.finishing')),
    onSuccess: (finishedBook, _vars, toastId) => {
      invalidate()
      toast.success(t('books.word.finished'), { id: toastId, reference: finishedBook.ref_number })
      onFinished?.(finishedBook)
    },
    onError: (err, _vars, toastId) => toast.error(apiErrorMessage(err), { id: toastId, reference: book.ref_number }),
  })

  const discardMutation = useMutation({
    mutationFn: () => api.discardWordSession(book.id),
    onSuccess: (discardedBook) => {
      invalidate()
      // The backend voids only a book with no committed versions; discarding a
      // re-opened session leaves the record intact.
      toast.success(
        t(discardedBook.voided_at ? 'books.toast.voided' : 'books.toast.wordSessionDiscarded'),
        { reference: discardedBook.ref_number },
      )
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })

  if (!active) return null

  const busy = finishMutation.isPending || discardMutation.isPending

  return (
    <>
      {(isMobile || !saved) && (
        <span id={hintId} className="min-w-0 text-xs leading-snug text-muted-foreground max-md:basis-full">
          {isMobile && <span className="block">{t('books.word.needsPc')}</span>}
          {!saved && (save.isError ? (
            <button type="button" className="min-h-9 text-primary underline" disabled={save.isFetching} onClick={() => void save.refetch()}>
              {t('books.word.retrySaveStatus')}
            </button>
          ) : !isMobile && t('books.word.step2'))}
        </span>
      )}

      <button
        type="button"
        disabled={busy || !saved}
        aria-describedby={isMobile || !saved ? hintId : undefined}
        onClick={() => finishMutation.mutate()}
        className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-transparent bg-primary px-3 py-1.5 text-[0.82em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none md:min-h-9"
      >
        <Check className="h-3.5 w-3.5" aria-hidden />
        {t('books.word.finish')}
      </button>

      <button
        type="button"
        disabled={busy}
        onClick={() => setDiscardOpen(true)}
        className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-lg border border-destructive/50 bg-transparent px-3 py-1.5 text-[0.82em] font-semibold text-destructive transition-colors hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none md:min-h-9"
      >
        <Trash2 className="h-3.5 w-3.5" aria-hidden />
        {t('books.word.discard')}
      </button>

      <ConfirmDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title={t('books.word.discardConfirmLabel')}
        description={t(book.versions?.length || book.is_word_book ? 'books.word.discardReopenConfirm' : 'books.word.discardConfirm')}
        confirmLabel={t('books.word.discardConfirmLabel')}
        onConfirm={() => discardMutation.mutate()}
        destructive
      />
    </>
  )
}

export function WordReopenButton({
  book,
  isMobile,
  scopedWord = false,
  iconOnly,
  hideTrigger,
  onTriggerChange,
  onFinished,
}: WordReopenButtonProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const [reopenSession, setReopenSession] = useState<WordSessionRead | null>(null)
  // The same instance is reused across records (BookRecordPage QueueNav,
  // RecordPane selection). A session retained for record A must not present
  // over record B.
  const [sessionBookId, setSessionBookId] = useState(book.id)
  if (sessionBookId !== book.id) {
    setSessionBookId(book.id)
    setReopenSession(null)
  }
  const invalidate = () => void qc.invalidateQueries({ queryKey: ['books'] })

  const reopenMutation = useMutation({
    mutationFn: () => api.reopenWordSession(book.id),
    onMutate: () => toast.loading(t('books.word.opening')),
    onSuccess: (session, _vars, toastId) => {
      invalidate()
      toast.dismiss(toastId)
      if (onFinished) setReopenSession(session)
      else navigate(`/books/${session.book_id}/word`)
    },
    onError: (err, _vars, toastId) => toast.error(apiErrorMessage(err), { id: toastId, reference: book.ref_number }),
  })
  const hasActiveSession = book.edit_session?.state === 'active'
  const canEdit = useWordAccess(book, scopedWord)
  const latest = book.versions?.at(-1)
  const eligible = canEdit && !hasActiveSession && latest?.document_id != null && (scopedWord || !!latest.docx_url)
  const label = t('books.word.editNewVersion')
  const title = isMobile ? t('books.word.needsPc') : label
  const disabled = isMobile === true || reopenMutation.isPending

  // Reactive trigger payload for a caller hosting this action elsewhere (the
  // Tools dropdown): recomputed on every render, so — unlike a ref snapshot —
  // it never goes stale between the owner's renders.
  useEffect(() => {
    onTriggerChange?.(
      eligible
        ? { label, icon: <FilePenLine className="h-3.5 w-3.5" aria-hidden="true" />, disabled, onClick: () => reopenMutation.mutate() }
        : null,
    )
    // Unmounting (e.g. queue navigation to a record where this component no
    // longer renders) must clear the lifted trigger too, or the Tools menu
    // keeps showing — and can act on — the previous record's action.
    return () => onTriggerChange?.(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id, eligible, label, disabled, onTriggerChange])

  // Reopen flips `book.edit_session` active via the `invalidate()` refetch,
  // often before the user sees the dialog (always when a lock defers it):
  // keep the retained session mounted instead of reading that as "nothing to show".
  if (!canEdit || (!eligible && reopenSession == null)) return null

  return (
    <>
      {eligible && !hideTrigger && (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            disabled={disabled}
            onClick={() => reopenMutation.mutate()}
            aria-label={iconOnly ? label : undefined}
            title={iconOnly ? title : undefined}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border border-border bg-surface text-[0.82em] font-semibold text-foreground transition-colors hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11',
              iconOnly ? 'h-9 w-9 justify-center p-0' : 'px-3 py-2',
            )}
          >
            {iconOnly ? <FilePenLine className="h-4 w-4" aria-hidden="true" /> : label}
          </button>
          {isMobile && !iconOnly ? (
            <span className="text-[0.72em] text-muted-foreground">
              {t('books.word.needsPc')}
            </span>
          ) : null}
        </div>
      )}

      <WordHandoffDialog
        session={reopenSession}
        open={reopenSession != null}
        onClose={() => {
          setReopenSession(null)
          invalidate()
        }}
        onFinished={onFinished}
      />
    </>
  )
}
