import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Download, Eye, FilePenLine, FilePlus2, Upload } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'

import { UnifiedPreview, type PreviewFile } from '@/components/ledger/UnifiedPreview'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ApiError, multipart, request, requestFile } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { useAuth } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { saveOrShareBlob } from '@/lib/pwaFileTransfer'
import { parseUtcMs } from '@/lib/time'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'

type Schemas = components['schemas']
type Copy = Schemas['LedgerWorkingCopyRead']
type Version = Schemas['LedgerCopyVersionRead']
type Copies = Schemas['LedgerWorkingCopiesRead']

const timestamp = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'short', timeStyle: 'short', numberingSystem: 'latn', timeZone: 'Asia/Dubai',
})
const actionClass = 'h-auto min-h-8 whitespace-normal py-2 text-start leading-snug'

function errorKey(error: unknown): string {
  if (!(error instanceof ApiError)) return 'errors.generic'
  if (error.status === 404 || error.status === 403) return 'errors.unavailable'
  switch (error.code) {
    case 'LEDGER_COPY_CHANGED': return 'errors.changed'
    case 'LEDGER_COPY_UNCHANGED': return 'errors.unchanged'
    case 'LEDGER_COPY_BAD_DOCX': return 'errors.invalidDocx'
    case 'LEDGER_COPY_FILE_SIZE': return 'errors.fileSize'
    case 'LEDGER_COPY_STORAGE_LIMIT': return 'errors.storageLimit'
    case 'LEDGER_COPY_SOURCE_SIGNATURE_UNSAFE': return 'errors.unsafeSignature'
    case 'LEDGER_COPY_RECORD_CHANGED': return 'blocked.record_changed'
    case 'LEDGER_COPY_RECORD_PENDING': return 'blocked.record_pending'
    case 'LEDGER_COPY_WORD_SESSION': return 'blocked.word_session'
    default: return 'errors.generic'
  }
}

function fileName(copy: Copy, number: number): string {
  return `${copy.source.ref.replace(/[/\\:]/g, '-')}-working-copy-v${number}.docx`
}

function versionPath(base: string, copyId: number, number: number): string {
  return `${base}/${copyId}/versions/${number}`
}

interface Props {
  postId: number
  onChange: (postRevision: number) => void
  revision?: number
  busy?: boolean
}

export function WorkingCopies(props: Props): React.JSX.Element | null {
  const { user } = useAuth()
  const { has } = useCapabilities()
  return user && has(BOOKS_LEDGER_CAP)
    ? <CopyPanel key={`${user.id}:${props.postId}`} {...props} userId={user.id} />
    : null
}

function CopyPanel({ postId, userId, onChange, revision, busy }: Props & { userId: number }): React.JSX.Element | null {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.copies' })
  const { has } = useCapabilities()
  const heading = useId()
  const client = useQueryClient()
  const navigate = useNavigate()
  const base = `/book-post/copies/${postId}`
  const keyFor = (value: number | undefined) => ['ld-copies', userId, postId, value] as const
  const key = keyFor(revision)
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => request<Copies>('GET', base, undefined, signal),
    retry: false,
  })
  const [preview, setPreview] = useState<{ id: number; number: number } | null>(null)
  const [confirmId, setConfirmId] = useState<number | null>(null)
  const publishButton = useRef<HTMLButtonElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const uploadFor = useRef<{ id: number; number: number; postRevision: number } | null>(null)

  const refreshed = (data: Copies) => {
    // Returned drafts keep their local form fields; only the optimistic baseline advances.
    client.setQueryData(key, data)
    if (revision !== undefined) client.setQueryData(keyFor(data.post_revision), data)
    onChange(data.post_revision)
  }
  const edit = useMutation({
    mutationFn: (change: { source: Schemas['LedgerCopySource']; postRevision: number } |
      { id: number; number: number; postRevision: number; file: File }) => {
      if ('source' in change) {
        return request<Copies>('POST', base, {
          book_id: change.source.book_id,
          version_id: change.source.version_id,
          post_revision: change.postRevision,
        } satisfies Schemas['LedgerCopyFork'])
      }
      const body = new FormData()
      body.append('file', change.file)
      return multipart<Copies>(
        `${base}/${change.id}/versions?revision=${change.number}&post_revision=${change.postRevision}`,
        body,
      )
    },
    onMutate: () => client.cancelQueries({ queryKey: key, exact: true }),
    onSuccess: refreshed,
    onError: () => { void query.refetch() },
  })
  const download = useMutation({
    mutationFn: ({ copy, version }: { copy: Copy; version: Version }) =>
      requestFile(versionPath(base, copy.id, version.number), fileName(copy, version.number)),
    onSuccess: ({ blob, filename }) => saveOrShareBlob(blob, filename),
    onError: () => { void query.refetch() },
  })
  const publish = useMutation({
    mutationFn: ({ id, number, postRevision }: { id: number; number: number; postRevision: number }) =>
      request<Schemas['LedgerCopyPublished']>('POST', `${base}/${id}/publish`, {
        revision: number, post_revision: postRevision,
      } satisfies Schemas['LedgerCopyPublish']),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['books'] })
      void client.invalidateQueries({ queryKey: ['ld-copies', userId, postId] })
    },
    onError: () => { void query.refetch() },
  })

  const error = edit.error ?? publish.error ?? download.error
  const data = query.data
  if (query.error) {
    if (query.error instanceof ApiError && [403, 404].includes(query.error.status)) return null
    return <section className="border-t border-border p-3 sm:p-4" aria-labelledby={heading}>
      <h3 id={heading} className="text-sm font-semibold">{t('title')}</h3>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-muted-foreground">{t('errors.load')}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>{t('retry')}</Button>
      </div>
    </section>
  }
  if (!data || (!data.copies.length && !data.sources.length)) return null
  const canPublish = has('books.edit') && has('books.submit')
  const stale = revision !== undefined && revision !== data.post_revision
  const editing = busy || stale || edit.isPending || publish.isPending
  const previewCopy = data.copies.find((copy) => copy.id === preview?.id)
  const previewIndex = previewCopy?.versions.findIndex(({ number }) => number === preview?.number) ?? -1
  const toPublish = data.copies.find((copy) => copy.id === confirmId && copy.can_publish && !copy.publish_blocked)
  const byline = ({ editor, created_at }: Version) => <>
    <bdi>{pickEmployeeName({ name_en: editor.name, name_ar: editor.name_ar }, i18n.language)}</bdi>
    {' · '}<time dir="ltr" dateTime={new Date(parseUtcMs(created_at)).toISOString()} className="tabular-nums">{timestamp.format(parseUtcMs(created_at))}</time>
  </>
  const versionActions = (copy: Copy, v: Version) => <div className="flex flex-wrap items-center gap-1">
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={actionClass}
      aria-label={t('previewVersion', { ref: copy.source.ref, number: v.number })}
      onClick={() => setPreview({ id: copy.id, number: v.number })}
    ><Eye className="size-4 shrink-0" aria-hidden="true" />{t('preview')}</Button>
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={actionClass}
      aria-label={t('downloadVersion', { ref: copy.source.ref, number: v.number })}
      disabled={download.isPending}
      onClick={() => download.mutate({ copy, version: v })}
    ><Download className="size-4 shrink-0" aria-hidden="true" />{t('download')}</Button>
  </div>

  return <section className="min-w-0 space-y-2 border-t border-border p-3 sm:p-4" aria-labelledby={heading} aria-busy={edit.isPending || publish.isPending}>
    <div>
      <h3 id={heading} className="flex items-center gap-2 text-sm font-semibold">
        <FilePenLine aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />{t('title')}
      </h3>
      <p className="mt-1 text-sm text-muted-foreground">{t('description')}</p>
    </div>
    {stale && <p role="status" className="text-sm text-muted-foreground">{t('errors.changed')}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{t(errorKey(error))}</p>}
    {(edit.isPending || publish.isPending) && <p role="status" className="text-sm text-muted-foreground">{t(publish.isPending ? 'preparing' : 'saving')}</p>}
    {data.copies.some((copy) => copy.can_edit) && <input ref={input} type="file" hidden accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" onChange={(event) => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      const target = uploadFor.current
      uploadFor.current = null
      if (file && target && !editing) edit.mutate({ ...target, file })
    }} />}
    <ul className="divide-y divide-border">
      {data.copies.map((copy) => {
        const latest = copy.versions[0]
        if (!latest) return null
        return <li key={copy.id} className="space-y-2 py-2.5">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-1">
            <div className="min-w-0">
              <p className="break-words text-sm font-medium"><bdi>{copy.source.ref}</bdi> <span className="text-muted-foreground">· {t('base', { number: copy.source.version_no })}</span></p>
              <p className="text-sm text-muted-foreground">{t(latest.number === 1 ? 'original' : 'version', { number: latest.number })} · {byline(latest)}</p>
            </div>
            {versionActions(copy, latest)}
          </div>
          {!copy.linked && <p className="text-sm text-muted-foreground">{t('unlinked')}</p>}
          {copy.can_edit && <div className="space-y-1">
            <Button type="button" size="sm" variant="outline" className={actionClass} disabled={editing} onClick={() => {
              uploadFor.current = { id: copy.id, number: latest.number, postRevision: data.post_revision }
              input.current?.click()
            }}><Upload className="size-4 shrink-0" aria-hidden="true" />{t('upload')}</Button>
            <p className="text-sm text-muted-foreground">{t('uploadHint')}</p>
          </div>}
          {canPublish && copy.can_publish && <div className="space-y-1">
            <Button type="button" size="sm" variant="outline" className={actionClass} disabled={editing || !!copy.publish_blocked} onClick={(event) => {
              publishButton.current = event.currentTarget
              setConfirmId(copy.id)
            }}><BookOpen className="size-4 shrink-0" aria-hidden="true" />{t('prepare')}</Button>
            {copy.publish_blocked && <p className="text-sm text-muted-foreground">{t(`blocked.${copy.publish_blocked}`)}</p>}
          </div>}
          {copy.published_version_id !== null && <Link
            to={`/books/${copy.source.book_id}?version_id=${copy.published_version_id}`}
            className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), actionClass)}
          ><BookOpen className="size-4 shrink-0" aria-hidden="true" />{t('openRecords', { number: copy.published_version_no })}</Link>}
          {(copy.versions.length > 1 || copy.reviews.length > 0) && <details className="text-sm">
            <summary className="w-fit cursor-pointer rounded-sm py-1.5 text-muted-foreground hover:text-foreground pointer-coarse:min-h-11">{t('history')}</summary>
            <ul className="mt-1 space-y-1 border-s border-border ps-3">
              {copy.versions.slice(1).map((version) => <li key={version.number} className="flex flex-wrap items-center justify-between gap-x-2">
                <span>{t(version.number === 1 ? 'original' : 'version', { number: version.number })} · {byline(version)}</span>
                {versionActions(copy, version)}
              </li>)}
              {copy.reviews.map((review, index) => <li key={`${review.post_revision}:${review.action}:${index}`} className="py-1 text-muted-foreground">
                <bdi>{pickEmployeeName({ name_en: review.actor.name, name_ar: review.actor.name_ar }, i18n.language)}</bdi>
                {' · '}{t(`reviews.${review.action}`, { number: review.copy_revision })}{' · '}
                <time dir="ltr" dateTime={new Date(parseUtcMs(review.created_at)).toISOString()} className="tabular-nums">{timestamp.format(parseUtcMs(review.created_at))}</time>
              </li>)}
            </ul>
          </details>}
        </li>
      })}
      {data.sources.map((source) => <li key={`${source.book_id}:${source.version_id}`} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
        <p className="break-words text-sm font-medium"><bdi>{source.ref}</bdi> <span className="text-muted-foreground">· {t('base', { number: source.version_no })}</span></p>
        <Button type="button" size="sm" variant="outline" className={actionClass} disabled={editing} onClick={() => edit.mutate({ source, postRevision: data.post_revision })}>
          <FilePlus2 className="size-4 shrink-0" aria-hidden="true" />{t('fork')}
        </Button>
      </li>)}
    </ul>
    {previewCopy && previewIndex >= 0 && <UnifiedPreview
      files={previewCopy.versions.map((v): PreviewFile => ({
        id: `${previewCopy.id}:${v.number}`,
        name: fileName(previewCopy, v.number),
        size: v.size,
        load: async (signal) => (await requestFile(versionPath(base, previewCopy.id, v.number), fileName(previewCopy, v.number), { signal })).blob,
        checkAccess: (signal) => request<void>('HEAD', versionPath(base, previewCopy.id, v.number), undefined, signal),
      }))}
      startIndex={previewIndex}
      onClose={() => setPreview(null)}
    />}
    <ConfirmDialog
      open={!!toPublish}
      onOpenChange={(open) => { if (!open) setConfirmId(null) }}
      title={t('prepareTitle')}
      description={t('prepareDescription')}
      confirmLabel={t('prepare')}
      returnFocusRef={publishButton}
      onConfirm={() => {
        const latest = toPublish?.versions[0]
        if (toPublish && latest && !editing) {
          publish.mutate({ id: toPublish.id, number: latest.number, postRevision: data.post_revision }, {
            onSuccess: ({ book_id, version_id }) => navigate(`/books/${book_id}?version_id=${version_id}&action=submit`),
          })
        }
      }}
    />
  </section>
}
