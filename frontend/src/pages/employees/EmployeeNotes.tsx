/** Notes for the next person who opens this employee, with at most one pinned. */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pin, Trash2 } from 'lucide-react'

import { api, apiErrorMessage } from '@/lib/api'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Skeleton } from '@/components/ui/skeleton'

function formatWhen(iso: string, lang: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat(lang.startsWith('ar') ? 'ar' : 'en', {
    dateStyle: 'medium',
    timeStyle: 'short',
    numberingSystem: 'latn',
  })
    .format(d)
    .replace(/[\u200e\u200f]/g, '')
}

export function EmployeeNotes({ employeeId }: { employeeId: string }): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const qc = useQueryClient()
  const canRead = has('employees.view') && has('employees.edit')
  const canWrite = has('employees.edit')
  const [body, setBody] = useState('')
  const [pinned, setPinned] = useState(false)
  const [deleteId, setDeleteId] = useState<number | null>(null)

  const query = useQuery({
    queryKey: ['employee-notes', employeeId],
    queryFn: () => api.listEmployeeNotes(employeeId),
    enabled: canRead,
  })
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['employee-notes', employeeId] })
  }
  const create = useMutation({
    mutationFn: () => api.createEmployeeNote(employeeId, { body, pinned }),
    onSuccess: () => {
      setBody('')
      setPinned(false)
      invalidate()
      toast.success(t('employees.notes.added'))
    },
    onError: (e) => toast.error(apiErrorMessage(e)),
  })
  const pin = useMutation({
    mutationFn: ({ id, value }: { id: number; value: boolean }) =>
      api.patchEmployeeNote(employeeId, id, value),
    onSuccess: invalidate,
    onError: (e) => toast.error(apiErrorMessage(e)),
  })
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteEmployeeNote(employeeId, id),
    onSuccess: () => {
      setDeleteId(null)
      invalidate()
      toast.success(t('employees.notes.deleted'))
    },
    onError: (e) => toast.error(apiErrorMessage(e)),
  })

  if (!canRead) return null
  const notes = query.data?.items ?? []

  return (
    <section className="mb-4 rounded-xl border border-border bg-surface">
      <div className="border-b border-hairline p-3 sm:p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">{t('employees.notes.title')}</h2>
          <span className="text-xs text-muted-foreground">{t('employees.notes.subtitle')}</span>
        </div>
        {canWrite && (
          <form
            onSubmit={(event) => {
              event.preventDefault()
              if (!body.trim() || create.isPending) return
              create.mutate()
            }}
          >
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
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
                  checked={pinned}
                  onChange={(e) => setPinned(e.target.checked)}
                  className="size-4 accent-[var(--primary)]"
                />
                {t('employees.notes.pinNew')}
              </label>
              <Button type="submit" size="sm" disabled={!body.trim() || create.isPending}>
                {create.isPending ? t('common.saving') : t('employees.notes.add')}
              </Button>
            </div>
          </form>
        )}
        {query.isError && (
          <div role="alert" className="mt-2 flex items-center gap-2 text-xs text-destructive-text">
            {t('employees.notes.loadError')}
            <Button size="sm" variant="secondary" onClick={() => void query.refetch()}>
              {t('common.retry')}
            </Button>
          </div>
        )}
      </div>
      {query.isLoading ? (
        <Skeleton className="m-3 h-12 rounded-lg" />
      ) : query.isError ? null : notes.length === 0 ? (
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
              {canWrite && (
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
              )}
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
