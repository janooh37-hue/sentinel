/**
 * My feedback (`/feedback`): the Submitter's own Feedback submissions, newest
 * activity first (the server's order), each with its ref, kind, category,
 * summary, status and an unread dot. Every signed-in user, scoped roles too.
 */
import { useContext } from 'react'
import { useQuery } from '@tanstack/react-query'
import { MessagesSquare } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { openFeedbackForm } from '@/components/feedback/feedbackFormStore'
import { FeedbackUnreadDot } from '@/components/feedback/FeedbackEntry'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { ApiError, apiErrorMessage } from '@/lib/api'
import { AppLockContext } from '@/lib/appLockContext'
import { FEEDBACK_MINE_KEY, feedbackApi, formatFeedbackTime } from '@/lib/feedback'

import { FeedbackStatusBadge } from './FeedbackStatusBadge'

export function MyFeedbackPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const locked = useContext(AppLockContext)
  const query = useQuery({
    queryKey: FEEDBACK_MINE_KEY,
    queryFn: () => feedbackApi.listMine(),
    enabled: !locked,
    refetchInterval: locked ? false : 30_000,
  })
  const accessLost = query.error instanceof ApiError && [401, 403].includes(query.error.status)
  const items = accessLost ? [] : (query.data ?? [])

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[860px] flex-1 px-4 pb-10 pt-4 md:px-8 md:pt-6">
        <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[0.75em] font-medium uppercase tracking-[0.18em] text-muted-foreground rtl:normal-case rtl:tracking-normal">
              {t('feedback.entry.title')}
            </div>
            <h1 className="mt-1 text-[1.7em] font-bold tracking-tight text-foreground">{t('feedback.mine.title')}</h1>
            <p className="mt-1 text-[0.86em] text-muted-foreground">{t('feedback.mine.description')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link to="/feedback/faq" className={buttonVariants({ variant: 'secondary' })}>{t('feedback.faq.title')}</Link>
            {items.length > 0 && (
              <Button onClick={() => openFeedbackForm('problem')}>{t('feedback.mine.send')}</Button>
            )}
          </div>
        </header>

        {query.isPending ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            {[0, 1, 2].map((row) => (
              <Skeleton key={row} className="h-[76px] rounded-xl" />
            ))}
          </div>
        ) : query.isError && (!query.data || accessLost) ? (
          <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-surface p-4 text-sm">
            <p className="text-destructive-text">{apiErrorMessage(query.error)}</p>
            <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
              {t('feedback.mine.retry')}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={MessagesSquare}
            message={t('feedback.mine.empty')}
            description={t('feedback.mine.emptyHint')}
            actionLabel={t('feedback.mine.send')}
            onAction={() => openFeedbackForm('problem')}
            className="rounded-xl border border-border bg-surface"
          />
        ) : (
          <ul className="flex flex-col gap-2">
            {items.map((item) => (
              <li key={item.id}>
                <Link
                  to={`/feedback/${item.id}`}
                  className="flex flex-col gap-1.5 rounded-xl border border-border bg-surface px-4 py-3 transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.78em] text-muted-foreground">
                    {item.unread && <FeedbackUnreadDot />}
                    <bdi dir="ltr" className="font-mono text-foreground">{item.ref}</bdi>
                    <span>{t(`feedback.kind.${item.kind}`)}</span>
                    <span>{t(`feedback.category.${item.category}`)}</span>
                    <span className="ms-auto">
                      <FeedbackStatusBadge status={item.status} closureReason={item.closure_reason} />
                    </span>
                  </span>
                  <span dir="auto" className={`text-[0.95em] text-foreground [overflow-wrap:anywhere] ${item.unread ? 'font-semibold' : 'font-medium'}`}>
                    {item.summary}
                  </span>
                  <span className="flex flex-wrap gap-x-2 gap-y-0.5 text-[0.75em] text-muted-foreground">
                    <span>{t('feedback.mine.updated', { date: formatFeedbackTime(item.activity_at, i18n.language) })}</span>
                    {item.confirmed_at && <span>{t('feedback.staff.confirmed')}</span>}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
