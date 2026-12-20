import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowLeft, Check, CheckCheck, Info } from 'lucide-react'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'


import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { ApiError } from '@/lib/api'
import { isolateBidi } from '@/lib/useCapabilityCatalog'
import { cn } from '@/lib/utils'

import { DirectAttachments } from './DirectAttachments'
import { useDirectRecord } from './useDirectRecord'
import { DirectComposer } from './DirectComposer'
import { DirectFileActivity, DirectFilePreview } from './DirectFiles'
import { type Chat, directApi, directErrorKey, directLabel as label, directRoot } from './directApi'
import { chatDate, chatTime, displayName, initials } from './directDisplay'

export function DirectAvatar({ name }: { name: string }) {
  return <span className="grid size-10 shrink-0 place-items-center rounded-full bg-primary-soft text-sm font-semibold text-primary" aria-hidden>
    {initials(name)}
  </span>
}

function Message({ entry, mine, read, arabic, onPreview, onActivity, openRecord, opening }: {
  entry: Chat['ChatMessage']
  mine: boolean
  read: boolean
  arabic: boolean
  onPreview: (files: Chat['PostFile'][], index: number) => void
  onActivity: (file: Chat['PostFile']) => void
  openRecord: (id: number, bookId: number) => void
  opening: boolean
}) {
  const { t } = useTranslation()
  const Receipt = read ? CheckCheck : Check
  return (
    <li className={cn('flex min-w-0', mine && 'justify-end')}>
      <article className={cn('min-w-0 max-w-[92%] rounded-2xl border px-3.5 py-2.5 text-sm sm:max-w-[80%]',
        mine ? 'rounded-ee-sm border-primary bg-primary text-primary-foreground' : 'rounded-es-sm border-hairline bg-surface')}>
        <span className="sr-only">{displayName(entry.sender, arabic)}</span>
        {entry.body && <p dir="auto" className="whitespace-pre-wrap wrap-anywhere leading-relaxed">{entry.body}</p>}
        <DirectAttachments entry={entry} onPreview={onPreview} onActivity={mine ? onActivity : undefined}
          openRecord={openRecord} opening={opening} />
        <div className={cn('mt-1 flex items-center justify-end gap-1 text-xs tabular-nums',
          mine ? 'text-primary-foreground' : 'text-muted-foreground')}>
          <time dateTime={entry.at}><bdi>{chatTime(entry.at, arabic)}</bdi></time>
          {mine && <span className="inline-flex" title={t(label + (read ? 'read' : 'sent'))}>
            <Receipt className="size-3.5" aria-hidden />
            <span className="sr-only">{t(label + (read ? 'read' : 'sent'))}</span>
          </span>}
        </div>
      </article>
    </li>
  )
}

export function DirectThread({ userId, id, onBack }: { userId: number; id: number; onBack: () => void }) {
  const { t, i18n } = useTranslation()
  const arabic = i18n.language.startsWith('ar')
  const cache = useQueryClient()

  const [info, setInfo] = useState(false)
  const [activity, setActivity] = useState<Chat['PostFile'] | null>(null)
  const [preview, setPreview] = useState<{ files: Chat['PostFile'][]; index: number; draft: boolean } | null>(null)
  const [atEnd, setAtEnd] = useState(true)
  const [readFailed, setReadFailed] = useState(false)
  const [visible, setVisible] = useState(() => document.visibilityState === 'visible')


  const heading = useRef<HTMLHeadingElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ height: number; top: number } | null>(null)
  const readRequested = useRef(0)

  const query = useInfiniteQuery({
    queryKey: [...directRoot(userId), 'messages', id],
    queryFn: ({ signal, pageParam }) => directApi.messages(id, pageParam, signal),
    initialPageParam: null as number | null,
    getNextPageParam: page => page.before ?? undefined,
    refetchInterval: data => (data.state.data?.pages.length ?? 0) <= 1 ? 7_000 : 20_000,
    staleTime: 4_000,
  })
  const { opening, openRecord, recordError } = useDirectRecord(id, false, () => { void query.refetch() })
  const latest = query.data?.pages[0]
  const rows = useMemo(() => {
    const pages = query.data?.pages
    if (!pages) return []
    const all: Chat['ChatMessage'][] = []
    for (let index = pages.length - 1; index >= 0; index--) all.push(...pages[index].items)
    return all
  }, [query.data])
  const last = latest?.items.at(-1)?.sequence ?? 0
  const readThrough = latest?.read_through ?? 0
  const peerId = latest?.peer.id
  const denied = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)

  useEffect(() => {
    const change = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', change)
    return () => document.removeEventListener('visibilitychange', change)
  }, [])

  useEffect(() => { if (peerId !== undefined) heading.current?.focus({ preventScroll: true }) }, [peerId])
  useLayoutEffect(() => {
    const pane = log.current
    if (!pane) return
    if (anchor.current) {
      pane.scrollTop = anchor.current.top + pane.scrollHeight - anchor.current.height
      anchor.current = null
    } else if (atEnd) {
      pane.scrollTop = pane.scrollHeight
    }
  }, [atEnd, rows])
  useEffect(() => {
    if (denied || !visible || !atEnd || readFailed || last <= Math.max(readThrough, readRequested.current)) return
    readRequested.current = last
    void directApi.read(id, last).then(() => {
      void cache.invalidateQueries({ queryKey: [...directRoot(userId), 'unread'] })
      void cache.invalidateQueries({ queryKey: [...directRoot(userId), 'list'] })
    }).catch(() => {
      readRequested.current = 0
      setReadFailed(true)
    })
  }, [atEnd, cache, denied, id, last, readFailed, readThrough, userId, visible])

  async function older() {
    if (!log.current || query.isFetching || !query.hasNextPage) return
    anchor.current = { height: log.current.scrollHeight, top: log.current.scrollTop }
    const result = await query.fetchNextPage()
    if (result.isError) anchor.current = null
  }



  if (!latest || denied) return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
      <Button variant="ghost" className="m-2 self-start lg:hidden" onClick={onBack}>
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t(label + 'back')}
      </Button>
      <div className="grid flex-1 place-items-center p-6 text-center text-sm" role={query.isError ? 'alert' : 'status'}>
        <div className="space-y-2">
          <p>{query.isError ? t(directErrorKey(query.error)) : t(label + 'loading')}</p>
          {query.isError && <Button variant="outline" onClick={() => void query.refetch()}>{t(label + 'retry')}</Button>}
        </div>
      </div>
    </section>
  )

  const name = displayName(latest.peer, arabic)
  const position = (arabic ? latest.peer.position_ar : latest.peer.position) || latest.peer.position
  const today = chatDate(latest.today, arabic)
  return (
    <section className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-surface" aria-label={name}>
      <header className="flex shrink-0 items-center gap-3 border-b border-hairline bg-surface px-3 py-2 sm:px-4">
        <Button variant="ghost" size="icon" className="size-11 shrink-0 lg:hidden" aria-label={t(label + 'back')} onClick={onBack}>
          <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        </Button>
        <DirectAvatar name={name} />
        <div className="min-w-0 flex-1">
          <h2 ref={heading} tabIndex={-1} className="font-semibold"><bdi className="block truncate">{name}</bdi></h2>
          {position && <p className="truncate text-sm text-muted-foreground"><bdi>{position}</bdi></p>}
        </div>
        <Button variant="ghost" size="icon" className="size-11 shrink-0" onClick={() => setInfo(true)}
          title={t(label + 'details')} aria-label={t(label + 'details')}>
          <Info className="size-4" aria-hidden />
        </Button>
      </header>
      {recordError != null && <div role="alert" className="shrink-0 border-b border-hairline px-4 py-2 text-sm">
        {t(directErrorKey(recordError))}
      </div>}
      {readFailed && <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-hairline px-4 text-sm">
        {t(label + 'readFailed')}
        <Button variant="ghost" onClick={() => setReadFailed(false)}>{t(label + 'retry')}</Button>
      </div>}
      <div ref={log} role="log" aria-label={t(label + 'messages')} className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-surface-tinted px-3 py-4 sm:px-6"
        onScroll={event => {
          const pane = event.currentTarget
          setAtEnd(pane.scrollHeight - pane.scrollTop - pane.clientHeight < 36)
        }}>
        <div className="mx-auto flex min-h-full max-w-3xl flex-col justify-end gap-3">
          {query.hasNextPage && <Button variant="ghost" className="self-center" disabled={query.isFetching}
            onClick={() => void older()}>{t(label + 'older')}</Button>}
          {query.isError && <div role="alert" className="self-center text-sm text-muted-foreground">
            {t(directErrorKey(query.error))}{' '}
            <Button variant="ghost" onClick={() => void query.refetch()}>{t(label + 'retry')}</Button>
          </div>}
          {rows.length > 0 ? <ol className="flex flex-col gap-2.5">
            {rows.map((entry, index) => {
              const day = chatDate(entry.at, arabic)
              const previous = index > 0 ? chatDate(rows[index - 1].at, arabic) : null
              return <Fragment key={entry.id}>
                {day !== previous && <li className="flex items-center gap-3 py-3 text-xs text-muted-foreground">
                  <span className="h-px flex-1 bg-hairline" aria-hidden />
                  <time dateTime={entry.at}><bdi>{day === today ? t(label + 'today') : day}</bdi></time>
                  <span className="h-px flex-1 bg-hairline" aria-hidden />
                </li>}
                <Message entry={entry} mine={entry.sender.id === userId} read={entry.sequence <= latest.peer_read}
                  arabic={arabic} onPreview={(files, index) => setPreview({ files, index, draft: false })}
                  onActivity={setActivity} openRecord={(messageId, bookId) => void openRecord(messageId, bookId)} opening={opening} />
              </Fragment>
            })}
          </ol> : <p className="my-auto self-center text-center text-sm text-muted-foreground">
            {t(label + 'startWith', { name: isolateBidi(name) })}
          </p>}
        </div>
      </div>
      {!atEnd && <div className="flex justify-center bg-surface-tinted">
        <Button variant="ghost" onClick={() => setAtEnd(true)}>
          <ArrowDown className="size-4" aria-hidden />{t(label + 'latest')}
        </Button>
      </div>}
      {latest.can_send ? <DirectComposer userId={userId} threadId={id}
        onPreview={(files, index) => setPreview({ files, index, draft: true })} onSend={() => setAtEnd(true)} />
        : <p className="shrink-0 border-t border-hairline p-4 text-sm text-muted-foreground">{t(label + 'noSend')}</p>}
      {preview && (!preview.draft || latest.can_send) && <DirectFilePreview threadId={id} files={preview.files}
        index={preview.index} draft={preview.draft} onClose={() => setPreview(null)} />}
      {activity && <DirectFileActivity userId={userId} threadId={id} file={activity} onClose={() => setActivity(null)} />}
      {info && <DialogRoot open onOpenChange={open => { if (!open) setInfo(false) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(label + 'details')}</DialogTitle>
            <DialogDescription><bdi>{name}</bdi>{position && <> · <bdi>{position}</bdi></>}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 overflow-y-auto p-4 text-sm">
            <p className="text-muted-foreground">{t(label + 'reference')}{' · '}
              <bdi dir="ltr" className="font-medium text-foreground">{latest.reference}</bdi>
            </p>
            <p>{t(label + 'disclosure')}</p>
            <p>{t(label + 'officialRoute')}</p>
          </div>
        </DialogContent>
      </DialogRoot>}
    </section>
  )
}
