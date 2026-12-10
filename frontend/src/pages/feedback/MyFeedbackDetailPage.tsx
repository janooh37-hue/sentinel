/**
 * One of my Feedback submissions (`/feedback/:id`): what I sent, the
 * Submitter-visible timeline (Replies, my messages, status changes with their
 * Closure reasons) and the actions the server allows right now (`can_reply`,
 * `can_withdraw`, `can_reopen`). Opening it marks it seen. Any id that is not
 * mine answers 404 and shows the not-found page, never a partial view.
 */
import { useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, CircleDot, Link2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { ApiError, apiErrorMessage } from '@/lib/api'
import { BODY_MAX, FEEDBACK_MINE_KEY, feedbackApi, type FeedbackMineDetail, type FeedbackMineEvent } from '@/lib/feedback'
import { parseUtcMs } from '@/lib/time'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { NotFoundPage } from '@/pages/NotFoundPage'

import { FeedbackStatusBadge } from './FeedbackStatusBadge'

const COUNTS_KEY = ['notifications', 'counts'] as const

export function MyFeedbackDetailPage(): React.JSX.Element {
  const params = useParams()
  const id = /^\d+$/.test(params.id ?? '') ? Number(params.id) : null
  if (id === null || id < 1) return <NotFoundPage />
  return <FeedbackDetail key={id} id={id} />
}

function FeedbackDetail({ id }: { id: number }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const key = [...FEEDBACK_MINE_KEY, id] as const
  const query = useQuery({
    queryKey: key,
    queryFn: async () => {
      const detail = await feedbackApi.getMine(id)
      // Opening it marked it seen: the list's dot and the unread counts move.
      void qc.invalidateQueries({ queryKey: FEEDBACK_MINE_KEY, exact: true })
      void qc.invalidateQueries({ queryKey: COUNTS_KEY })
      return detail
    },
    retry: (failures, error) => !(error instanceof ApiError && error.status === 404) && failures < 1,
  })
  const date = new Intl.DateTimeFormat(i18n.language, {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', numberingSystem: 'latn',
  })

  function settle(detail: FeedbackMineDetail): void {
    qc.setQueryData(key, detail)
    void qc.invalidateQueries({ queryKey: FEEDBACK_MINE_KEY, exact: true })
  }

  if (query.isPending) {
    return (
      <Page>
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="mt-4 h-40 rounded-xl" />
      </Page>
    )
  }
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.status === 404) return <NotFoundPage />
    return (
      <Page>
        <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-surface p-4 text-sm">
          <p className="text-destructive-text">{apiErrorMessage(query.error)}</p>
          <Button variant="secondary" size="sm" onClick={() => void query.refetch()}>
            {t('feedback.mine.retry')}
          </Button>
        </div>
      </Page>
    )
  }

  const detail = query.data
  return (
    <Page>
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.82em] text-muted-foreground">
          <bdi dir="ltr" className="font-mono text-foreground">{detail.ref}</bdi>
          <span>{t(`feedback.kind.${detail.kind}`)}</span>
          {detail.stops_work && (
            <span className="rounded-md bg-warning-soft px-1.5 py-0.5 text-[0.9em] font-medium text-warning">
              {t('feedback.mine.stopsWork')}
            </span>
          )}
        </div>
        <h1 dir="auto" className="text-[1.45em] font-bold tracking-tight text-foreground [overflow-wrap:anywhere]">
          {detail.summary}
        </h1>
        <FeedbackStatusBadge status={detail.status} closureReason={detail.closure_reason} />
        {detail.tracked_with_related && (
          <p className="flex items-center gap-1.5 text-[0.82em] text-muted-foreground">
            <Link2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} aria-hidden />
            {t('feedback.mine.tracked')}
          </p>
        )}
      </header>

      <section aria-labelledby="feedback-timeline" className="mt-6">
        <h2 id="feedback-timeline" className="sr-only">{t('feedback.mine.timeline')}</h2>
        <ol className="flex flex-col gap-3">
          <li>
            <Message author={t('feedback.mine.you')} time={date.format(parseUtcMs(detail.created_at))} body={detail.body} mine />
          </li>
          {detail.events.map((event) => (
            <li key={event.id}>
              <TimelineEvent event={event} time={date.format(parseUtcMs(event.created_at))} />
            </li>
          ))}
        </ol>
      </section>

      <Actions detail={detail} onSettled={settle} />
    </Page>
  )
}

function Page({ children }: { children: React.ReactNode }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[760px] flex-1 px-4 pb-10 pt-4 md:px-8 md:pt-6">
        <Link
          to="/feedback"
          className="mb-4 inline-flex min-h-11 items-center gap-1.5 rounded-md text-[0.86em] font-medium text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
        >
          <ArrowLeft className="h-4 w-4 rtl:hidden" strokeWidth={1.8} aria-hidden />
          <ArrowRight className="hidden h-4 w-4 rtl:block" strokeWidth={1.8} aria-hidden />
          {t('feedback.mine.title')}
        </Link>
        {children}
      </div>
    </div>
  )
}

function Message({
  author,
  time,
  body,
  mine,
  children,
}: {
  author: string
  time: string
  body: string
  mine: boolean
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <article
      className={cn(
        'rounded-xl border px-4 py-3',
        mine ? 'border-border bg-surface' : 'border-primary/25 bg-primary-soft',
      )}
    >
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 text-[0.78em]">
        <span className="font-semibold text-foreground">{author}</span>
        <span className="text-muted-foreground">{time}</span>
      </div>
      <p dir="auto" className="whitespace-pre-wrap text-[0.92em] text-foreground [overflow-wrap:anywhere]">
        {body}
      </p>
      {children}
    </article>
  )
}

function TimelineEvent({ event, time }: { event: FeedbackMineEvent; time: string }): React.JSX.Element | null {
  const { t } = useTranslation()
  if (event.kind === 'status_change') {
    const to = event.to_status
    if (!to) return null
    // Only the Submitter withdraws (`withdrawn` is theirs alone) or reopens a resolved or closed one.
    const withdrew = event.closure_reason === 'withdrawn'
    const reopened = event.by_submitter && to === 'received' && (event.from_status === 'resolved' || event.from_status === 'closed')
    const reason = event.closure_reason && !withdrew ? t(`feedback.closure.${event.closure_reason}`) : null
    const label = withdrew
      ? t('feedback.mine.youWithdrew')
      : reopened
        ? t('feedback.mine.youReopened')
        : t('feedback.mine.statusChanged', { status: t(`feedback.status.${to}`) })
    return (
      <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-1 text-[0.8em] text-muted-foreground">
        <CircleDot className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} aria-hidden />
        <span className="text-foreground">{label}</span>
        {reason && <span>{t('feedback.mine.closureReason', { reason })}</span>}
        <span>{time}</span>
      </p>
    )
  }
  const body = event.body ?? ''
  if (event.kind === 'submitter') {
    return <Message author={t('feedback.mine.you')} time={time} body={body} mine />
  }
  return (
    <Message author={t('feedback.mine.reply')} time={time} body={body} mine={false}>
      {event.link_path && (
        <Link
          to={event.link_path}
          className={cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'mt-3')}
        >
          {t('feedback.mine.openLink')}
        </Link>
      )}
    </Message>
  )
}

function Actions({
  detail,
  onSettled,
}: {
  detail: FeedbackMineDetail
  onSettled: (detail: FeedbackMineDetail) => void
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [reply, setReply] = useState('')
  const [reopening, setReopening] = useState(false)
  const [reopenText, setReopenText] = useState('')
  const [confirmWithdraw, setConfirmWithdraw] = useState(false)
  const [missing, setMissing] = useState<'reply' | 'reopen' | null>(null)
  const withdrawRef = useRef<HTMLButtonElement>(null)

  const replyMutation = useMutation({
    mutationFn: (body: string) => feedbackApi.replyMine(detail.id, body),
    onSuccess: (next) => {
      setReply('')
      onSettled(next)
      toast.success(t('feedback.mine.replySent'))
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })
  const withdrawMutation = useMutation({
    mutationFn: () => feedbackApi.withdrawMine(detail.id),
    onSuccess: (next) => {
      onSettled(next)
      toast.success(t('feedback.mine.withdrawn'))
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })
  const reopenMutation = useMutation({
    mutationFn: (body: string) => feedbackApi.reopenMine(detail.id, body),
    onSuccess: (next) => {
      setReopenText('')
      setReopening(false)
      onSettled(next)
      toast.success(t('feedback.mine.reopened'))
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })

  if (!detail.can_reply && !detail.can_withdraw && !detail.can_reopen) return null

  return (
    <section className="mt-6 flex flex-col gap-4 border-t border-border pt-5">
      {detail.can_reply && (
        <form
          noValidate
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (!reply.trim()) return setMissing('reply')
            setMissing(null)
            replyMutation.mutate(reply.trim())
          }}
        >
          <label htmlFor="feedback-reply" className="text-sm font-medium text-foreground">
            {t('feedback.mine.replyLabel')}
          </label>
          <Textarea
            id="feedback-reply"
            value={reply}
            maxLength={BODY_MAX}
            rows={3}
            dir="auto"
            onChange={(event) => setReply(event.target.value)}
            aria-invalid={missing === 'reply' ? true : undefined}
          />
          {missing === 'reply' && (
            <span role="alert" className="text-xs text-destructive">{t('feedback.mine.messageRequired')}</span>
          )}
          <div className="flex justify-end">
            <Button type="submit" disabled={replyMutation.isPending}>
              {t('feedback.mine.replySend')}
            </Button>
          </div>
        </form>
      )}

      {detail.can_reopen && (
        reopening ? (
          <form
            noValidate
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              if (!reopenText.trim()) return setMissing('reopen')
              setMissing(null)
              reopenMutation.mutate(reopenText.trim())
            }}
          >
            <label htmlFor="feedback-reopen" className="text-sm font-medium text-foreground">
              {t('feedback.mine.reopenLabel')}
            </label>
            <Textarea
              id="feedback-reopen"
              value={reopenText}
              maxLength={BODY_MAX}
              rows={3}
              dir="auto"
              autoFocus
              onChange={(event) => setReopenText(event.target.value)}
              aria-invalid={missing === 'reopen' ? true : undefined}
            />
            {missing === 'reopen' && (
              <span role="alert" className="text-xs text-destructive">{t('feedback.mine.messageRequired')}</span>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setReopening(false)}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" disabled={reopenMutation.isPending}>
                {t('feedback.mine.reopenSend')}
              </Button>
            </div>
          </form>
        ) : (
          <div>
            <Button variant="secondary" onClick={() => setReopening(true)}>
              {t('feedback.mine.reopen')}
            </Button>
          </div>
        )
      )}

      {detail.can_withdraw && (
        <div>
          <Button
            ref={withdrawRef}
            variant="ghost"
            disabled={withdrawMutation.isPending}
            onClick={() => setConfirmWithdraw(true)}
          >
            {t('feedback.mine.withdraw')}
          </Button>
          <ConfirmDialog
            open={confirmWithdraw}
            onOpenChange={setConfirmWithdraw}
            title={t('feedback.mine.withdrawTitle')}
            description={t('feedback.mine.withdrawBody', { reason: t('feedback.closure.withdrawn') })}
            confirmLabel={t('feedback.mine.withdraw')}
            onConfirm={() => withdrawMutation.mutate()}
            returnFocusRef={withdrawRef}
          />
        </div>
      )}
    </section>
  )
}
