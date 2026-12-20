import { useId, useRef, useState, type ReactNode } from 'react'
import { FilePlus2, Paperclip, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { formatBytes } from '@/lib/fileTypes'
import type { PostDetail, PostFile } from './postApi'
import {
  POST_FILE_ACCEPT,
  POST_FILE_LIMIT,
  POST_FILE_MIB,
  type ShareablePostFile,
} from './PostComposeDraft'
import { PostFilePreview } from './PostFilePreview'
import { postPreviewFile, type PostPreviewFile } from './postFlowApi'

type FileError = { key: 'fileCount' | 'fileSize' | 'fileType'; name?: string }

export function PostComposeFiles({
  files, uploads, reshares, removals, postId, source, busy, saving,
  onAdd, onRemove, onKeep, onRemoveUpload, onReshare, onRemoveReshare,
}: {
  files: PostFile[]
  uploads: { key: number; file: File }[]
  reshares: ShareablePostFile[]
  removals: number[]
  postId?: number
  source: PostDetail | null
  busy: boolean
  saving: boolean
  onAdd: (list: FileList) => FileError | null
  onRemove: (id: number) => void
  onKeep: (id: number) => void
  onRemoveUpload: (key: number) => void
  onReshare: (entry: ShareablePostFile) => FileError['key'] | null
  onRemoveReshare: (entry: ShareablePostFile) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  const { t: routeT } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const [preview, setPreview] = useState<{ files: PostPreviewFile[]; selected: string } | null>(null)
  const [error, setError] = useState<FileError | null>(null)
  const [showReshare, setShowReshare] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const rulesId = useId()
  const count = files.length - removals.length + uploads.length + reshares.length
  const canReshare = source && !source.revoked && (
    source.files.length > 0 || source.history.some((message) => !message.revoked && message.files.length > 0)
  )
  const shareable = source && canReshare && showReshare
    ? [source, ...source.history].flatMap((message) => message.revoked ? [] : message.files.map((file) => ({
        file,
        source: { post_id: message.id, file_id: file.id, ...(message.id === source.id ? {} : { via: source.id }) },
      })))
    : []
  let bytes = 0
  for (const file of files) if (!removals.includes(file.id)) bytes += file.size
  for (const { file } of uploads) bytes += file.size
  for (const { file } of reshares) bytes += file.size

  function previewFile(selected: string) {
    const entries = postId === undefined ? [] : files.flatMap((file) => (
      removals.includes(file.id) ? [] : [postPreviewFile(file, postId, undefined, false)]
    ))
    for (const { key, file } of uploads) {
      entries.push({ id: `upload:${key}`, name: file.name, size: file.size, load: () => Promise.resolve(file) })
    }
    for (const { source: origin, file } of reshares) {
      entries.push(postPreviewFile(file, origin.post_id, origin.via ?? undefined))
    }
    setPreview({ files: entries, selected })
  }

  function remove(action: () => void) {
    setError(null)
    action()
  }

  return (
    <section className="min-w-0" aria-label={t('files')}>
      <div className="flex flex-wrap items-center justify-between gap-x-3">
        <h3 className="text-sm font-semibold">{t('files')}</h3>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11"
          disabled={busy || saving}
          aria-describedby={rulesId}
          onClick={() => input.current?.click()}
        >
          <Paperclip className="size-4" aria-hidden />
          {t('attachFiles')}
        </Button>
      </div>
      <p id={rulesId} className="text-xs text-muted-foreground">
        {t('fileRules', { countLimit: POST_FILE_LIMIT, sizeLimit: POST_FILE_MIB })}
      </p>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={POST_FILE_ACCEPT}
        onChange={(event) => {
          const list = event.currentTarget.files
          if (list?.length) setError(onAdd(list))
          event.currentTarget.value = ''
        }}
      />
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive-text wrap-anywhere">
          {t(error.key, { name: error.name, countLimit: POST_FILE_LIMIT, sizeLimit: POST_FILE_MIB })}
        </p>
      )}
      {(count > 0 || removals.length > 0) && (
        <>
          <p className="my-2 text-xs text-muted-foreground tabular-nums">
            {t('fileUsage', {
              used: count,
              countLimit: POST_FILE_LIMIT,
              size: new Intl.NumberFormat(i18n.language, { numberingSystem: 'latn', maximumFractionDigits: 2 }).format(bytes / (1024 * 1024)),
              sizeLimit: POST_FILE_MIB,
            })}
          </p>
          <ul className="divide-y divide-hairline">
            {files.map((file) => {
              const removing = removals.includes(file.id)
              return (
                <PostComposeFileRow
                  key={file.id}
                  file={file}
                  status={removing ? t('waitingToRemove') : undefined}
                  onPreview={removing ? undefined : () => previewFile(`file:${postId}:${file.id}`)}
                  action={removing ? (
                    <Button type="button" variant="ghost" size="sm" className="min-h-11" disabled={busy || saving} onClick={() => remove(() => onKeep(file.id))}>
                      {t('keepFile')}
                    </Button>
                  ) : <RemoveFile name={file.name} disabled={busy || saving} onClick={() => remove(() => onRemove(file.id))} />}
                />
              )
            })}
            {uploads.map(({ key, file }) => (
              <PostComposeFileRow
                key={`upload:${key}`}
                file={file}
                status={t(saving ? 'uploading' : 'pendingUpload')}
                onPreview={() => previewFile(`upload:${key}`)}
                action={<RemoveFile name={file.name} disabled={busy || saving} onClick={() => remove(() => onRemoveUpload(key))} />}
              />
            ))}
            {reshares.map((entry) => (
              <PostComposeFileRow
                key={`reshare:${entry.source.post_id}:${entry.file.id}`}
                file={entry.file}
                status={routeT('filePreview.pendingReshare')}
                onPreview={() => previewFile(`file:${entry.source.post_id}:${entry.file.id}`)}
                action={<RemoveFile name={entry.file.name} disabled={busy || saving} onClick={() => remove(() => onRemoveReshare(entry))} />}
              />
            ))}
          </ul>
        </>
      )}
      {canReshare && (
        <details className="mt-2 border-t border-hairline" onToggle={(event) => setShowReshare(event.currentTarget.open)}>
          <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-medium text-primary-text">
            {routeT('filePreview.reshare')}
          </summary>
          <p className="mb-2 text-xs text-muted-foreground">{routeT('filePreview.reshareHelp')}</p>
          <ul className="divide-y divide-hairline">
            {shareable.map((entry) => {
              const { file, source: origin } = entry
              const queued = reshares.some((item) => item.source.post_id === origin.post_id && item.file.id === file.id)
              return (
                <li key={`${origin.post_id}:${file.id}`} className="flex min-h-11 items-center gap-2">
                  <bdi className="min-w-0 flex-1 text-sm wrap-anywhere">{file.name}</bdi>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    disabled={busy || saving || queued}
                    aria-label={routeT('filePreview.shareNamed', { name: file.name })}
                    onClick={() => {
                      const failure = onReshare(entry)
                      setError(failure ? { key: failure } : null)
                    }}
                  >
                    <FilePlus2 className="size-4" aria-hidden />
                    {routeT(queued ? 'filePreview.added' : 'filePreview.add')}
                  </Button>
                </li>
              )
            })}
          </ul>
        </details>
      )}
      {preview && <PostFilePreview {...preview} onClose={() => setPreview(null)} />}
    </section>
  )
}

function PostComposeFileRow({ file, status, onPreview, action }: {
  file: { name: string; size: number }
  status?: string
  onPreview?: () => void
  action: ReactNode
}): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.filePreview' })
  const contents = (
    <>
      <bdi className="block wrap-anywhere">{file.name}</bdi>
      <span className="block text-xs text-muted-foreground">{status ?? <bdi dir="ltr">{formatBytes(file.size)}</bdi>}</span>
    </>
  )
  return (
    <li className="flex min-h-11 items-center gap-2 text-sm">
      {onPreview ? (
        <button type="button" aria-label={t('open', { name: file.name })} className="min-h-11 min-w-0 flex-1 rounded-md py-1.5 text-start text-primary-text hover:underline" onClick={onPreview}>
          {contents}
        </button>
      ) : <span className="min-w-0 flex-1 py-1.5">{contents}</span>}
      {action}
    </li>
  )
}

function RemoveFile({ name, disabled, onClick }: { name: string; disabled: boolean; onClick: () => void }) {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.compose' })
  return (
    <Button type="button" size="icon" variant="ghost" className="size-11 shrink-0" disabled={disabled} aria-label={t('removeFile', { name })} onClick={onClick}>
      <X className="size-4" aria-hidden />
    </Button>
  )
}
