import { useInfiniteQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import { UnifiedPreview } from '@/components/ledger/UnifiedPreview'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'

import { type Chat, directApi, directErrorKey, directLabel as label, directRoot } from './directApi'
import { chatDate, chatTime, displayName } from './directDisplay'

export function DirectFilePreview({ threadId, preview, onClose }: {
  threadId: number
  preview: { files: Chat['PostFile'][]; index: number; draft: boolean }
  onClose: () => void
}) {
  const { files, index, draft } = preview
  const sources = useMemo(() => files.map(file => ({
    id: file.id,
    name: file.name,
    size: file.size,
    load: (signal?: AbortSignal) => directApi.file(threadId, file.id, file.name, signal),
    previewPath: directApi.previewPath(threadId, file.id),
    canDownload: true,
    onEvent: draft ? undefined : (action: 'preview' | 'download') => directApi.fileEvent(threadId, file.id, action),
  })), [draft, files, threadId])
  return <UnifiedPreview files={sources} startIndex={index} request={preview} onClose={onClose} inline />
}

export function DirectFileActivity({ userId, threadId, file, onClose }: {
  userId: number
  threadId: number
  file: Chat['PostFile']
  onClose: () => void
}) {
  const { t, i18n } = useTranslation()
  const arabic = i18n.language.startsWith('ar')
  const query = useInfiniteQuery({
    queryKey: [...directRoot(userId), 'file-events', threadId, file.id],
    queryFn: ({ signal, pageParam }) => directApi.fileEvents(threadId, file.id, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset ?? undefined,
  })
  const events = query.data?.pages.flatMap(page => page.items) ?? []
  return <DialogRoot open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t(label + 'fileActivity')}</DialogTitle>
        <DialogDescription><bdi>{file.name}</bdi></DialogDescription>
      </DialogHeader>
      <div className="min-h-0 overflow-y-auto px-4 py-2 text-sm">
        {query.isError ? <div role="alert">{t(directErrorKey(query.error))}{' '}
          <Button variant="ghost" onClick={() => void query.refetch()}>{t(label + 'retry')}</Button>
        </div> : <ul className="divide-y divide-hairline" aria-busy={query.isPending}>
          {events.map((event, index) => <li key={`${event.actor.id}:${event.at}:${index}`} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <span><bdi className="font-medium">{displayName(event.actor, arabic)}</bdi>{' · '}{t(label + event.action)}</span>
            <time dateTime={event.at} className="text-xs tabular-nums text-muted-foreground">
              <bdi>{chatDate(event.at, arabic)} · {chatTime(event.at, arabic)}</bdi>
            </time>
          </li>)}
          {!events.length && <li className="py-3 text-muted-foreground">{t(label + (query.isPending ? 'loading' : 'noFileActivity'))}</li>}
        </ul>}
        {query.hasNextPage && <Button variant="ghost" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
          {t(label + 'more')}
        </Button>}
      </div>
    </DialogContent>
  </DialogRoot>
}
