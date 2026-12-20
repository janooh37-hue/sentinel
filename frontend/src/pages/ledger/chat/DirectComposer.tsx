import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, Paperclip, Send, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { isolateBidi } from '@/lib/useCapabilityCatalog'
import { useDebouncedValue } from '@/lib/useDebouncedValue'

import { type Chat, directApi, directErrorKey, directLabel as label, directRoot } from './directApi'
import { DirectDraftWriter, draftContent, directDraftKey } from './directDraft'

const internalExtensions = '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.csv,.png,.jpg,.jpeg,.webp'
const iconButton = 'min-h-11 min-w-11 shrink-0'

function RecordPicker({ userId, threadId, selected, onSelect, onClose }: {
  userId: number
  threadId: number
  selected: number[]
  onSelect: (record: Chat['ChatRecord']) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const [input, setInput] = useState('')
  const q = useDebouncedValue(input.trim(), 200)
  const results = useInfiniteQuery({
    queryKey: [...directRoot(userId), 'records', threadId, q],
    queryFn: ({ signal, pageParam }) => directApi.records(threadId, q, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset ?? undefined,
  })
  const rows = results.data?.pages.flatMap(page => page.items) ?? []
  return (
    <DialogRoot open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(label + 'linkRecord')}</DialogTitle>
          <DialogDescription>{t(label + 'recordPolicy')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto p-4">
          <label className="flex flex-col gap-1.5 text-sm">
            {t(label + 'searchRecords')}
            <input type="search" value={input} maxLength={256} onChange={event => setInput(event.target.value)}
              className="h-10 rounded-md border border-input bg-surface px-3" />
          </label>
          {results.isError ? (
            <p role="alert" className="my-3 text-sm">{t(directErrorKey(results.error))}{' '}
              <Button variant="ghost" onClick={() => void results.refetch()}>{t(label + 'retry')}</Button>
            </p>
          ) : (
            <ul className="mt-2 divide-y divide-hairline" aria-busy={results.isFetching}>
              {rows.map(record => (
                <li key={record.book_id}>
                  <button type="button" disabled={selected.includes(record.book_id)} onClick={() => onSelect(record)}
                    className="flex min-h-12 w-full items-center gap-3 rounded text-start hover:bg-surface-tinted disabled:opacity-60">
                    <BookOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0">
                      <bdi className="block truncate text-sm font-medium">{record.title || record.reference}</bdi>
                      <span className="text-xs text-muted-foreground"><bdi dir="ltr">{record.reference}</bdi>
                        {record.version_no !== null && <> · {t(label + 'version', { version: record.version_no })}</>}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
              {!rows.length && <li className="py-4 text-sm text-muted-foreground">{t(label + (results.isPending ? 'loading' : 'noRecords'))}</li>}
            </ul>
          )}
          {results.hasNextPage && (
            <Button variant="ghost" disabled={results.isFetchingNextPage} onClick={() => void results.fetchNextPage()}>
              {t(label + 'more')}
            </Button>
          )}
        </div>
      </DialogContent>
    </DialogRoot>
  )
}

export function DirectComposer({ userId, threadId, onPreview, onSend }: {
  userId: number
  threadId: number
  onPreview: (files: Chat['PostFile'][], index: number) => void
  onSend: () => void
}) {
  const { t } = useTranslation()
  const cache = useQueryClient()
  const query = useQuery({
    queryKey: directDraftKey(userId, threadId),
    queryFn: ({ signal }) => directApi.draft(threadId, signal),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  })
  const writer = useMemo(() => new DirectDraftWriter(cache, userId, threadId), [cache, threadId, userId])
  const state = useSyncExternalStore(writer.subscribe, writer.snapshot)
  const fileInput = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const [recordPicker, setRecordPicker] = useState(false)
  const [picked, setPicked] = useState<Chat['ChatRecord'][]>([])
  const hintId = useId()
  useEffect(() => writer.flush, [writer])

  if (query.isPending || query.isError) {
    return <div className="shrink-0 border-t border-hairline p-4 text-sm" role={query.isError ? 'alert' : 'status'}>
      {query.isError ? t(directErrorKey(query.error)) : t(label + 'loadingDraft')}
      {query.isError && <Button variant="ghost" onClick={() => void query.refetch()}>{t(label + 'retry')}</Button>}
    </div>
  }
  const draft = query.data ?? null
  const content = state.edit ?? draftContent(draft)
  const files = draft?.files ?? []
  const canSubmit = !state.action && (!!content.body.trim() || !!files.length || !!content.book_ids.length || state.retrySend)
  const errorKey = directErrorKey(state.error)
  const conflict = errorKey === label + 'draftConflict'
  const busy = !!state.action || state.retrySend || conflict
  const chosen = content.book_ids.flatMap(id => {
    const record = draft?.records.find(item => item.book_id === id) ?? picked.find(item => item.book_id === id)
    return record ? [record] : []
  })

  async function submit() {
    if (!canSubmit || conflict) return
    const sent = await writer.send()
    if (sent) {
      setPicked([])
      onSend()
      input.current?.focus()
    }
  }

  return (
    <form className="shrink-0 border-t border-hairline bg-surface px-3 py-3 sm:px-4"
      onSubmit={event => { event.preventDefault(); void submit() }}>
      <div className="mx-auto flex max-w-4xl flex-col gap-2">
        {(files.length > 0 || chosen.length > 0) && (
          <ul aria-label={t(label + 'attachments')} className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
            {files.map((file, index) => (
              <li key={`file-${file.id}`} className="flex min-w-0 max-w-full items-center rounded-lg bg-surface-tinted px-1.5">
                <Button type="button" variant="ghost" className="min-w-0 justify-start px-2"
                  onClick={() => onPreview(files, index)}>
                  <Paperclip className="size-4 shrink-0" aria-hidden />
                  <bdi className="truncate text-sm">{file.name}</bdi>
                </Button>
                <Button type="button" size="icon" variant="ghost" disabled={busy} onClick={() => void writer.remove(file.id)}
                  aria-label={t(label + 'removeNamed', { name: isolateBidi(file.name) })} className={iconButton}>
                  <X className="size-4" aria-hidden />
                </Button>
              </li>
            ))}
            {chosen.map(record => (
              <li key={`book-${record.book_id}`} className="flex min-w-0 max-w-full items-center gap-2 rounded-lg bg-surface-tinted ps-2.5">
                <BookOpen className="size-4 shrink-0" aria-hidden />
                <bdi className="truncate text-sm">{record.title || record.reference}</bdi>
                <Button type="button" size="icon" variant="ghost" disabled={busy}
                  aria-label={t(label + 'removeNamed', { name: isolateBidi(record.title || record.reference) })} className={iconButton}
                  onClick={() => writer.edit({ ...content, book_ids: content.book_ids.filter(id => id !== record.book_id) })}>
                  <X className="size-4" aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {!!draft?.hidden_records && (
          <div className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
            <span>{t(label + 'restrictedRecord')}</span>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => writer.edit(content)}>
              {t(label + 'removeUnavailable')}
            </Button>
          </div>
        )}
        <div className="flex min-w-0 items-end rounded-lg border border-input bg-surface p-1">
          <Button type="button" variant="ghost" size="icon" className={iconButton} disabled={busy}
            aria-label={t(label + 'attach')} title={t(label + 'attach')} onClick={() => fileInput.current?.click()}>
            <Paperclip className="size-4" aria-hidden />
          </Button>
          <input ref={fileInput} type="file" accept={internalExtensions} multiple hidden onChange={event => {
            const selected = Array.from(event.currentTarget.files ?? [])
            event.currentTarget.value = ''
            if (selected.length) void writer.attach(selected)
          }} />
          <Button type="button" variant="ghost" size="icon" className={iconButton}
            disabled={busy || content.book_ids.length >= 20} aria-label={t(label + 'linkRecord')}
            title={t(label + 'linkRecord')} onClick={() => setRecordPicker(true)}>
            <BookOpen className="size-4" aria-hidden />
          </Button>
          <textarea ref={input} rows={2} dir="auto" aria-label={t(label + 'message')}
            aria-describedby={hintId} maxLength={4000} placeholder={t(label + 'writeMessage')}
            value={content.body} readOnly={busy} onChange={event => writer.edit({ ...content, body: event.target.value })}
            onBlur={writer.flush}
            className="min-h-11 min-w-0 flex-1 resize-none rounded-md bg-transparent px-2 py-2 text-base leading-snug sm:text-sm" />
          <Button type="submit" size={state.retrySend ? 'default' : 'icon'} className={iconButton}
            disabled={!canSubmit || conflict} title={t(label + 'send')} aria-label={t(label + (state.retrySend ? 'retrySend' : 'send'))}>
            {state.retrySend ? t(label + 'retrySend') : <Send className="size-4 rtl:-scale-x-100" aria-hidden />}
          </Button>
        </div>
        {state.error !== null ? (
          <div role="alert" className="flex flex-wrap items-center gap-x-2 text-sm">
            <span>{t(state.retrySend ? label + 'ambiguousSend' : errorKey)}</span>
            {conflict ? <Button type="button" variant="ghost" disabled={!!state.action} onClick={() => void writer.reload()}>
              {t(label + 'reloadDraft')}
            </Button> : state.edit && !state.retrySend ? (
              <Button type="button" variant="ghost" onClick={() => writer.retrySave()}>{t(label + 'retrySave')}</Button>
            ) : null}
          </div>
        ) : (state.action || state.saving) && (
          <p role="status" className="text-xs text-muted-foreground">{t(label + (state.action === 'send' ? 'sending' : 'saving'))}</p>
        )}
        <p id={hintId} className="text-center text-xs text-muted-foreground">
          <span className="lg:hidden">{t(label + 'shortDisclosure')}{' '}</span>{t(label + 'officialRoute')}
        </p>
      </div>
      {recordPicker && <RecordPicker userId={userId} threadId={threadId} selected={content.book_ids}
        onClose={() => setRecordPicker(false)} onSelect={record => {
          setRecordPicker(false)
          setPicked(previous => [...previous, record])
          writer.edit({ ...content, book_ids: [...content.book_ids, record.book_id] })
        }} />}
    </form>
  )
}
