/** Notes for the next person who opens this employee, with at most one pinned. */

import { useContext, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useIsMutating, useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query'
import { Pin, Trash2 } from 'lucide-react'

import { api, apiErrorMessage, type EmployeeNoteRead } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import { refuse, useKeptRead, type KeptRead } from '@/lib/keptRead'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useNoteDraft } from './noteDraft'
import { lostAccess } from './useScopedRead'

function formatWhen(iso: string, lang: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat(lang.startsWith('ar') ? 'ar' : 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Asia/Dubai',
    numberingSystem: 'latn',
  })
    .format(d)
    .replace(/[\u200e\u200f]/g, '')
}

export function EmployeeNotes({ employeeId }: { employeeId: string }): React.JSX.Element | null {
  const { has } = useCapabilities()
  const viewer = useContext(AuthContext)?.user?.id
  if (!has('employees.view') || !has('employees.edit')) return null
  return <NotesRead key={`${viewer}:${employeeId}`} employeeId={employeeId} viewer={viewer} />
}

function NotesRead({ employeeId, viewer }: { employeeId: string; viewer?: number }) {
  const queryKey = ['employee-notes', employeeId, viewer]
  const read = useKeptRead({
    queryKey,
    queryFn: () => api.listEmployeeNotes(employeeId),
    refetchOnMount: 'always',
    gcTime: 0,
  })
  if (read.refused) return null
  return <NotesEditor employeeId={employeeId} viewer={viewer} queryKey={queryKey} read={read} />
}

function NotesEditor({ employeeId, viewer, queryKey, read }: {
  employeeId: string
  viewer?: number
  queryKey: QueryKey
  read: KeptRead<{ items: EmployeeNoteRead[] }>
}) {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const { draft, edit, discard, dirty } = useNoteDraft(employeeId, viewer)
  const { body, pinned } = draft
  const [restoring] = useState(dirty)
  const saving = useIsMutating({ mutationKey: queryKey }) > 0
  const [deleteId, setDeleteId] = useState<number | null>(null)
  const { query, data, failed, refreshFailed } = read
  const notes = data?.items ?? []
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey })
  }
  const onError = (error: Error) => {
    toast.error(apiErrorMessage(error))
    if (!lostAccess(error)) return
    if (error.code === 'NOTE_NOT_FOUND' || error.code === 'NOTE_DELETE_FORBIDDEN') {
      setDeleteId(null)
      invalidate()
      return
    }
    discard()
    setDeleteId(null)
    void refuse(qc, queryKey, error)
  }
  const create = useMutation({
    mutationKey: queryKey,
    mutationFn: () => api.createEmployeeNote(employeeId, draft),
    onSuccess: () => {
      discard()
      invalidate()
      toast.success(t('employees.notes.added'))
    },
    onError,
  })
  const pin = useMutation({
    mutationFn: ({ id, value }: { id: number; value: boolean }) =>
      api.patchEmployeeNote(employeeId, id, value),
    onSuccess: invalidate,
    onError,
  })
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteEmployeeNote(employeeId, id),
    onSuccess: () => {
      setDeleteId(null)
      invalidate()
      toast.success(t('employees.notes.deleted'))
    },
    onError,
  })

  return (
    <section className="mb-4 rounded-xl border border-border bg-surface">
      <div className="border-b border-hairline p-3 sm:p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{t('employees.notes.title')}</h2>
          <span className="text-xs text-muted-foreground">{t('employees.notes.subtitle')}</span>
        </div>
        {/* Do not reveal a returning draft until this visit's read succeeds. */}
        {(!restoring || !dirty || (data && query.isFetchedAfterMount)) && <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!body.trim() || saving) return
            create.mutate()
          }}
        >
          <textarea
            dir={body ? 'auto' : undefined}
            readOnly={saving}
            value={body}
            onChange={(e) => edit({ ...draft, body: e.target.value })}
            rows={2}
            maxLength={2000}
            placeholder={t('employees.notes.placeholder')}
            aria-label={t('employees.notes.title')}
            className="w-full resize-y rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-foreground placeholder:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <label className="flex min-h-9 items-center gap-2 text-xs text-muted-foreground">
              <input
                type="checkbox"
                disabled={saving}
                checked={pinned}
                onChange={(e) => edit({ ...draft, pinned: e.target.checked })}
                className="size-4 accent-[var(--primary)]"
              />
              {t('employees.notes.pinNew')}
            </label>
            <Button type="submit" size="sm" disabled={!body.trim() || saving}>
              {saving ? t('common.saving') : t('employees.notes.add')}
            </Button>
          </div>
        </form>}
        {(failed || refreshFailed) && (
          <div role="alert" className="mt-2 flex items-center gap-2 text-xs text-destructive-text">
            {t(refreshFailed ? 'common.refreshFailed' : 'employees.notes.loadError')}
            <Button size="sm" variant="secondary" onClick={() => void query.refetch()}>
              {t('common.retry')}
            </Button>
          </div>
        )}
      </div>
      {query.isLoading ? (
        <Skeleton className="m-3 h-12 rounded-lg" />
      ) : failed ? null : notes.length === 0 ? (
        <p className="px-4 py-4 text-sm text-muted-foreground">{t('employees.notes.empty')}</p>
      ) : (
        <ol className="divide-y divide-hairline">
          {notes.map((note) => (
            <li key={note.id} className="flex gap-3 px-3 py-3 sm:px-4">
              <div className="min-w-0 flex-1">
                <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]" dir="auto">
                  {note.body}
                </p>
                <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  <bdi>{(i18n.language.startsWith('ar') && note.author_name_ar) || note.author_name}</bdi>
                  <span aria-hidden>·</span>
                  <bdi>{formatWhen(note.created_at, i18n.language)}</bdi>
                  {note.pinned && (
                    <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[11px] font-medium text-primary-on-soft">
                      {t('employees.notes.pinned')}
                    </span>
                  )}
                </p>
              </div>
              <div className="flex shrink-0 items-start gap-1">
                <button
                  type="button"
                  aria-pressed={note.pinned}
                  aria-label={note.pinned ? t('employees.notes.unpin') : t('employees.notes.pin')}
                  disabled={pin.isPending}
                  onClick={() => pin.mutate({ id: note.id, value: !note.pinned })}
                  className={cn(
                    'flex min-h-10 min-w-10 items-center justify-center rounded-md hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11',
                    note.pinned ? 'text-primary-text' : 'text-faint',
                  )}
                >
                  <Pin className={cn('size-4', note.pinned && 'fill-current')} />
                </button>
                {note.can_delete && (
                  <button
                    type="button"
                    aria-label={t('employees.notes.delete')}
                    onClick={() => setDeleteId(note.id)}
                    className="flex min-h-10 min-w-10 items-center justify-center rounded-md text-faint hover:bg-surface-tinted hover:text-destructive-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  >
                    <Trash2 className="size-4" />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
      <ConfirmDialog
        open={deleteId !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteId(null)
        }}
        title={t('employees.notes.deleteTitle')}
        description={t('employees.notes.deleteBody')}
        confirmLabel={t('employees.notes.delete')}
        destructive
        onConfirm={() => {
          if (deleteId !== null) remove.mutate(deleteId)
        }}
      />
    </section>
  )
}
