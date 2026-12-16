/**
 * One of my Feedback submissions (`/feedback/:id`): what I sent, the
 * Submitter-visible timeline (Replies, my messages, status changes with their
 * Closure reasons) and the actions the server allows right now. Only visible
 * detail is marked seen. Any id that is not mine answers 404.
 */
import { useId, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowRight, CircleDot, Link2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'

import { FeedbackImages } from '@/components/feedback/FeedbackImages'
import { useFeedbackSeen } from '@/components/feedback/useFeedbackSeen'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { ApiError, apiErrorMessage } from '@/lib/api'
import {
  BODY_MAX,
  FEEDBACK_MINE_KEY,
  FEEDBACK_SOLUTIONS_KEY,
  feedbackApi,
  formatFeedbackTime,
  newFeedbackId,
  type FeedbackMineDetail,
  type FeedbackMineEvent,
} from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { NotFoundPage } from '@/pages/NotFoundPage'

import { FeedbackStatusBadge } from './FeedbackStatusBadge'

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
    queryFn: () => feedbackApi.getMine(id),
    retry: (failures, error) =>
      !(error instanceof ApiError && [401, 403, 404].includes(error.status)) && failures < 1,
  })
  const accessLost = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)
  const detail = accessLost ? undefined : query.data
  useFeedbackSeen('mine', detail)

  function settle(next: FeedbackMineDetail): void {
    // Don't let a detail read started before the write replace its result.
    void qc.cancelQueries({ queryKey: key, exact: true }, { revert: false })
    qc.setQueryData<FeedbackMineDetail>(key, (current) => current && current.version > next.version ? current : next)
    void qc.invalidateQueries({ queryKey: FEEDBACK_MINE_KEY, exact: true })
    if (detail?.status === 'resolved' && next.status !== 'resolved') {
      void qc.invalidateQueries({ queryKey: FEEDBACK_SOLUTIONS_KEY })
    }
  }

  if (query.isPending) {
    return (
      <Page>
        <Skeleton className="h-8 w-2/3" />
        <Skeleton className="mt-4 h-40 rounded-xl" />
      </Page>
    )
  }
  // A transient refresh failure must not unmount the conversation or its draft.
  if (!detail) {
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

  return (
    <Page>
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.82em] text-muted-foreground">
          <bdi dir="ltr" className="font-mono text-foreground">{detail.ref}</bdi>
          <span>{t(`feedback.kind.${detail.kind}`)}</span>
          <span>{t(`feedback.category.${detail.category}`)}</span>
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
        {detail.confirmed_at && (
          <p role="status" className="text-[0.82em] text-muted-foreground">
            {t('feedback.staff.confirmedAt', { date: formatFeedbackTime(detail.confirmed_at, i18n.language) })}
          </p>
        )}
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
            <Message author={t('feedback.mine.you')} time={formatFeedbackTime(detail.created_at, i18n.language)} body={detail.body} mine>
              {detail.images.length > 0 && <FeedbackImages images={detail.images} />}
            </Message>
          </li>
          {detail.events.map((event) => (
            <li key={event.id}>
              <TimelineEvent event={event} time={formatFeedbackTime(event.created_at, i18n.language)} />
            </li>
          ))}
        </ol>
      </section>

      <Actions
        detail={detail}
        onSettled={settle}
        onRefresh={async () => (await query.refetch()).isSuccess}
        refreshing={query.isFetching}
      />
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

type MessageAction = 'reply' | 'reopen'
type Action = (
  | { kind: MessageAction; body: string; requestId: string }
  | { kind: 'withdraw' | 'confirm' }
) & { version: number }

function Actions({
  detail,
  onSettled,
  onRefresh,
  refreshing,
}: {
  detail: FeedbackMineDetail
  onSettled: (detail: FeedbackMineDetail) => void
  onRefresh: () => Promise<boolean>
  refreshing: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [reply, setReply] = useState('')
  const [reopenText, setReopenText] = useState('')
  const [reopening, setReopening] = useState(false)
  const [withdrawVersion, setWithdrawVersion] = useState<number | null>(null)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const requestIds = useRef<Partial<Record<MessageAction, string>>>({})
  const withdrawRef = useRef<HTMLButtonElement>(null)
  const version = detail.version

  const mutation = useMutation({
    mutationFn: (action: Action) => {
      switch (action.kind) {
        case 'reply':
          return feedbackApi.replyMine(detail.id, action.body, action.requestId, action.version)
        case 'reopen':
          return feedbackApi.reopenMine(detail.id, action.body, action.requestId, action.version)
        case 'withdraw':
          return feedbackApi.withdrawMine(detail.id, action.version)
        case 'confirm':
          return feedbackApi.confirmMine(detail.id, action.version)
      }
    },
    onSuccess: (next, action) => {
      if (action.kind === 'reply' || action.kind === 'reopen') delete requestIds.current[action.kind]
      if (action.kind === 'reply') setReply('')
      if (action.kind === 'reopen') {
        setReopenText('')
        setReopening(false)
      }
      onSettled(next)
      toast.success(t({
        reply: 'feedback.mine.replySent',
        reopen: 'feedback.mine.reopened',
        withdraw: 'feedback.mine.withdrawn',
        confirm: 'feedback.staff.confirmed',
      }[action.kind]))
    },
  })
  const stale = mutation.error instanceof ApiError && mutation.error.code === 'FEEDBACK_VERSION_CONFLICT'
  const busy = mutation.isPending || stale
  const canConfirm = detail.status === 'resolved' && !detail.confirmed_at
  const showResolution = canConfirm || detail.can_reopen

  function sendMessage(kind: MessageAction, body: string): void {
    if (busy) return
    const requestId = (requestIds.current[kind] ??= newFeedbackId())
    mutation.mutate({ kind, body, requestId, version })
  }

  async function refresh(): Promise<void> {
    setRefreshFailed(false)
    if (await onRefresh()) mutation.reset()
    else setRefreshFailed(true)
  }

  if (!detail.can_reply && !detail.can_withdraw && !showResolution && !reply && !reopenText && !mutation.error && withdrawVersion === null) {
    return null
  }

  return (
    <section className="mt-6 flex flex-col gap-4 border-t border-border pt-5">
      {stale ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-sm text-destructive-text">{t('feedback.staff.stale')}</p>
          {refreshFailed && <p role="alert" className="text-sm text-destructive-text">{t('feedback.staff.refreshFailed')}</p>}
          <Button variant="secondary" disabled={refreshing} onClick={() => void refresh()}>
            {t(refreshing ? 'feedback.staff.refreshing' : 'feedback.staff.refresh')}
          </Button>
        </div>
      ) : mutation.error && (
        <p role="alert" className="text-sm text-destructive-text">
          {apiErrorMessage(mutation.error, (code) =>
            code === 'FEEDBACK_REQUEST_CONFLICT' ? 'feedback.staff.requestConflict' : undefined,
          )}
        </p>
      )}

      {detail.can_reply ? (
        <MessageForm
          label={t('feedback.mine.replyLabel')}
          submitLabel={t('feedback.mine.replySend')}
          value={reply}
          disabled={busy}
          sending={mutation.isPending}
          onChange={(value) => {
            delete requestIds.current.reply
            setReply(value)
          }}
          onSend={(body) => sendMessage('reply', body)}
        />
      ) : reply.trim() && <UnsentMessage body={reply} />}

      {showResolution && (
        <>
          {!reopening && (
            <div className="flex flex-col items-start gap-2">
              {canConfirm && <p className="text-sm font-medium text-foreground">{t('feedback.staff.solvedQuestion')}</p>}
              <div className="flex flex-wrap gap-2">
                {canConfirm && (
                  <Button disabled={busy} onClick={() => mutation.mutate({ kind: 'confirm', version })}>
                    {t('feedback.staff.confirmSolved')}
                  </Button>
                )}
                {detail.can_reopen && (
                  <Button variant="secondary" disabled={busy} onClick={() => setReopening(true)}>
                    {t('feedback.mine.reopen')}
                  </Button>
                )}
              </div>
            </div>
          )}
          {detail.can_reopen && reopening && (
            <MessageForm
              label={t('feedback.mine.reopenLabel')}
              submitLabel={t('feedback.mine.reopenSend')}
              value={reopenText}
              disabled={busy}
              sending={mutation.isPending}
              onChange={(value) => {
                delete requestIds.current.reopen
                setReopenText(value)
              }}
              onSend={(body) => sendMessage('reopen', body)}
              onCancel={() => setReopening(false)}
            />
          )}
        </>
      )}
      {!detail.can_reopen && reopenText.trim() && <UnsentMessage body={reopenText} />}

      {detail.can_withdraw && (
        <div>
          <Button
            ref={withdrawRef}
            variant="ghost"
            disabled={busy}
            onClick={() => setWithdrawVersion(version)}
          >
            {t('feedback.mine.withdraw')}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={withdrawVersion !== null}
        onOpenChange={(open) => { if (!open) setWithdrawVersion(null) }}
        title={t('feedback.mine.withdrawTitle')}
        description={t('feedback.mine.withdrawBody', { reason: t('feedback.closure.withdrawn') })}
        confirmLabel={t('feedback.mine.withdraw')}
        onConfirm={() => {
          if (withdrawVersion !== null && !busy) mutation.mutate({ kind: 'withdraw', version: withdrawVersion })
        }}
        returnFocusRef={withdrawRef}
      />
    </section>
  )
}

function MessageForm({
  label,
  submitLabel,
  value,
  disabled,
  sending,
  onChange,
  onSend,
  onCancel,
}: {
  label: string
  submitLabel: string
  value: string
  disabled: boolean
  sending: boolean
  onChange: (value: string) => void
  onSend: (value: string) => void
  onCancel?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const [missing, setMissing] = useState(false)

  return (
    <form
      noValidate
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (disabled) return
        const body = value.trim()
        setMissing(!body)
        if (body) onSend(body)
      }}
    >
      <label htmlFor={id} className="text-sm font-medium text-foreground">{label}</label>
      <Textarea
        id={id}
        value={value}
        maxLength={BODY_MAX}
        rows={3}
        dir="auto"
        autoFocus={!!onCancel}
        readOnly={sending}
        onChange={(event) => {
          setMissing(false)
          onChange(event.target.value)
        }}
        aria-invalid={missing || undefined}
        aria-describedby={missing ? `${id}-error` : undefined}
      />
      {missing && (
        <span id={`${id}-error`} role="alert" className="text-xs text-destructive-text">
          {t('feedback.mine.messageRequired')}
        </span>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel && (
          <Button type="button" variant="secondary" disabled={sending} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        )}
        <Button type="submit" disabled={disabled}>{submitLabel}</Button>
      </div>
    </form>
  )
}

function UnsentMessage({ body }: { body: string }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm text-muted-foreground">{t('feedback.staff.unsentDraft')}</p>
      <p dir="auto" className="select-text whitespace-pre-wrap rounded-md border border-border bg-surface p-3 text-sm [overflow-wrap:anywhere]">
        {body}
      </p>
    </div>
  )
}
