import { useState } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { postFlowApi } from './postFlowApi'
import { PostReaderPerson, PostReaderTime } from './PostReaderFields'

const PAGE_SIZE = 50

export function PostFileActivity({ postId }: { postId: number }): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.filePreview' })
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  const activity = useInfiniteQuery({
    queryKey: ['book-post', 'file-activity', user?.id, postId],
    queryFn: ({ pageParam, signal }) => postFlowApi.fileEvents(postId, pageParam, PAGE_SIZE, signal),
    initialPageParam: 0,
    getNextPageParam: (page, _pages, offset) => page.length === PAGE_SIZE ? offset + page.length : undefined,
    enabled: open,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })
  return (
    <details className="mt-3 border-t border-hairline" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold">{t('activity')}</summary>
      {open && (
        activity.isPending ? <p role="status" className="text-sm text-muted-foreground">{t('activityLoading')}</p>
          : activity.isError ? (
            <div className="flex flex-wrap items-center gap-x-2">
              <p role="alert" className="text-sm text-destructive-text">{apiErrorMessage(activity.error)}</p>
              <Button type="button" variant="ghost" onClick={() => { void activity.refetch() }}>{t('retry')}</Button>
            </div>
          ) : activity.data.pages[0].length === 0 ? <p className="text-sm text-muted-foreground">{t('activityEmpty')}</p>
            : (
              <>
                <ol className="divide-y divide-hairline">
                  {activity.data.pages.map((page, pageIndex) => page.map((entry, index) => (
                    <li key={`${entry.user_id}:${entry.file_id}:${entry.at}:${entry.action}:${pageIndex}:${index}`} className="py-2.5 text-sm">
                      <p className="flex flex-wrap items-baseline justify-between gap-x-2 font-medium">
                        <PostReaderPerson person={{ id: entry.user_id, name: entry.name, name_ar: entry.name_ar }} language={i18n.language} />
                        <span className="text-xs font-normal text-muted-foreground"><PostReaderTime at={entry.at} /></span>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {t(`event.${entry.action}`)} · <bdi className="wrap-anywhere">{entry.file_name}</bdi>
                      </p>
                    </li>
                  )))}
                </ol>
                {activity.hasNextPage && (
                  <Button type="button" variant="ghost" className="min-h-11" disabled={activity.isFetching} onClick={() => { void activity.fetchNextPage() }}>
                    {t(activity.isFetchingNextPage ? 'activityLoading' : 'loadOlder')}
                  </Button>
                )}
              </>
            )
      )}
    </details>
  )
}
