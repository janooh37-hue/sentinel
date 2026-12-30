import { useId, useState, type ReactNode } from 'react'
import { useMutation } from '@tanstack/react-query'
import { ArrowLeft, Check, ChevronDown, Forward, Loader2, Reply, ReplyAll, Undo2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { PurposeMark } from '@/components/books/PurposeMark'
import { SendRecordDialog } from '@/components/books/SendRecordDialog'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/lib/authContext'
import { parseUtcMs } from '@/lib/time'
import { cn } from '@/lib/utils'

import { PostReaderContent } from './PostReaderContent'
import { PostReaderEnvelope, PostReaderTime } from './PostReaderFields'
import { PostReaderTracking } from './PostReaderTracking'
import { PostFileActivity } from './PostFileActivity'
import { PostReviewActions } from './PostReviewActions'
import { PostRouteHistory } from './PostRouteHistory'
import { SentRecord } from './SentRecord'
import { useSentRecord } from './useSentRecord'
import { useLedgerDirectory, type LedgerDirectory } from '../org/directory'
import { WorkingCopies } from '../copies/WorkingCopies'
import { postApi, type PostDetail, type PostMessage } from './postApi'

interface PostReaderProps {
  post: PostDetail
  onClose?: () => void
  onCompose?: (kind: 'reply' | 'reply_all' | 'forward') => void
  onChange: () => void
  canSend: boolean
  toolbar?: ReactNode
}

export function PostReader(props: PostReaderProps): React.JSX.Element {
  return <Reader key={props.post.id} {...props} />
}

function Reader({ post, onClose, onCompose, onChange, canSend, toolbar }: PostReaderProps): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const { t: routeT } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose' })
  const { user } = useAuth()
  const titleId = useId()
  const directory = useLedgerDirectory(!post.previous)
  const canDone = !post.revoked && post.permissions.mark_done
  const { can_reply: canReply, can_reply_all: canReplyAll, can_forward: canForward } = post.reply
  const canCompose = !!onCompose && canSend && !post.revoked && post.state === 'released'
  const done = post.done_at !== null
  const record = useSentRecord(post)
  const [sending, setSending] = useState(false)
  // Forwarding a sent Record is the same send as from its Records menu.
  const resend = record.book?.can_send ?? false
  const fileActivity = post.sender.id === user?.id && (
    post.files.length > 0 || post.routing?.versions.some((version) => version.files.length > 0)
  )
  const updateDone = useMutation({
    mutationFn: () => postApi.done(post.id, !done),
    onSuccess: onChange,
  })
  const actionClass = 'min-h-[44px] h-auto whitespace-normal py-2.5 leading-snug'
  const DoneIcon = updateDone.isPending ? Loader2 : done ? Undo2 : Check

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline bg-surface-raised px-3 py-2 sm:px-5">
        {onClose && (
          <Button type="button" size="sm" variant="ghost" className={cn(actionClass, 'max-sm:w-11 max-sm:px-0')} onClick={onClose}>
            <ArrowLeft className="size-4 shrink-0 rtl:rotate-180" aria-hidden />
            <span className="max-sm:sr-only">{t('back')}</span>
          </Button>
        )}
        {toolbar}
        <span aria-hidden className="me-auto" />
        {canCompose && canReplyAll && (
          <Button type="button" size="sm" variant={!post.previous || !canReply ? 'default' : 'outline'} className={actionClass} onClick={() => onCompose?.('reply_all')}>
            <ReplyAll className="size-4 shrink-0 rtl:-scale-x-100" aria-hidden />
            {t('replyAll')}
          </Button>
        )}
        {canCompose && canReply && (
          <Button type="button" size="sm" variant={canReplyAll && !post.previous ? 'outline' : 'default'} className={actionClass} onClick={() => onCompose?.('reply')}>
            <Reply className="size-4 shrink-0 rtl:-scale-x-100" aria-hidden />
            {t('reply')}
          </Button>
        )}
        {(resend || (canCompose && canForward)) && (
          <Button type="button" size="sm" variant="outline" className={actionClass} disabled={record.pending} onClick={() => resend ? setSending(true) : onCompose?.('forward')}>
            <Forward className="size-4 shrink-0 rtl:-scale-x-100" aria-hidden />
            {t('forward')}
          </Button>
        )}
        <PostReviewActions post={post} people={directory.data?.people} onChange={onChange} />
        {canDone && (
          <Button
            type="button"
            size="sm"
            variant={canSend ? 'outline' : 'default'}
            className={actionClass}
            disabled={updateDone.isPending}
            aria-busy={updateDone.isPending}
            onClick={() => updateDone.mutate()}
          >
            <DoneIcon
              className={cn(
                'size-4 shrink-0',
                updateDone.isPending && 'motion-safe:animate-spin',
                done && 'rtl:-scale-x-100',
              )}
              aria-hidden="true"
            />
            {t(done ? 'undoDone' : 'markDone')}
          </Button>
        )}
      </div>
      {canDone && updateDone.isError && (
        <p role="alert" className="shrink-0 bg-accent-soft px-4 py-2 text-sm text-destructive-text">
          {t('doneError')}
        </p>
      )}
      {post.permissions.approval_blocked && (
        <p role="status" className="border-b border-hairline bg-warning-soft px-4 py-2 text-sm text-warning">
          {routeT('review.blocked')}
        </p>
      )}
      <article
        tabIndex={0}
        aria-labelledby={titleId}
        className="@container min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-offset-[-2px]"
      >
        {post.revoked && (
          <p role="status" className="border-b px-4 py-3 font-medium sm:px-6">
            {t('recalledMessage')}
          </p>
        )}
        <div className="mx-auto w-full min-w-0 max-w-[54rem] px-4 pt-5 pb-10 @[36rem]:px-6 @[36rem]:pt-6">
            <header className="pb-5">
              <h2
                id={titleId}
                className="max-w-[75ch] text-xl leading-snug font-semibold [overflow-wrap:anywhere] @[36rem]:text-2xl"
              >
                <bdi>{post.subject || t('noSubject')}</bdi>
              </h2>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {post.record && <PurposeMark purpose={post.record.purpose} className="text-foreground" />}
                {post.record?.ref && <bdi dir="ltr" className="font-mono text-sm font-medium text-foreground tabular-nums">{post.record.ref}</bdi>}
                {post.ref && (
                  <span className="[overflow-wrap:anywhere]">
                    <span className="sr-only">{t('reference')} </span>
                    <bdi dir="ltr" className="font-mono tabular-nums">
                      {post.ref}
                    </bdi>
                  </span>
                )}
                {!post.previous && post.routing && (
                  <>
                    <span className={cn('font-semibold', post.state === 'review' ? 'text-primary-text' : 'text-foreground')}>
                      {routeT(`state.${post.state}`)}
                    </span>
                    <span>{routeT(`level.${post.level}`)}</span>
                    {post.priority === 'high' && <span className="font-semibold text-warning">{routeT('priority.high')}</span>}
                  </>
                )}
                <span className="ms-auto"><PostReaderTime at={post.updated_at} /></span>
              </div>
              <div className="mt-4">
                <PostReaderEnvelope message={post} recipients={post.previous ? post.recipients : post.target_recipients} directory={directory.data} />
              </div>
            </header>
            <div className="border-t border-hairline pt-5">
              <PostReaderContent message={post} />
              <SentRecord record={record} />
            </div>
            <PostRouteHistory post={post} directory={directory.data} />
            {post.routing && post.state !== 'draft' && <WorkingCopies postId={post.id} revision={post.revision} onChange={onChange} />}
            {fileActivity && <PostFileActivity postId={post.id} />}
            {post.history.length > 0 && <PostHistory history={post.history} contextId={post.id} directory={directory.data} />}
            {post.tracking.length > 0 && (
              <details className="mt-4 border-t border-hairline pt-1">
                <summary className="min-h-11 cursor-pointer py-2.5 text-sm font-semibold">{t('tracking')}</summary>
                <PostReaderTracking tracking={post.tracking} onChange={onChange} hideTitle />
              </details>
            )}
        </div>
      </article>
      {resend && record.book && <SendRecordDialog book={record.book} open={sending} onOpenChange={setSending} />}
    </div>
  )
}

function PostHistory({ history, contextId, directory }: { history: PostMessage[]; contextId: number; directory?: LedgerDirectory }): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const headingId = useId()
  const oldestFirst = history.toSorted((a, b) => parseUtcMs(a.updated_at) - parseUtcMs(b.updated_at) || a.id - b.id)

  return (
    <section aria-labelledby={headingId} className="mt-8">
      <h3 id={headingId} className="mb-2 text-sm font-semibold">
        {t('history')}
      </h3>
      <ol className="divide-y divide-hairline border-y border-hairline">
        {oldestFirst.map((message) => (
          <PriorPost key={message.id} message={message} contextId={contextId} directory={directory} />
        ))}
      </ol>
    </section>
  )
}

function PriorPost({ message, contextId, directory }: { message: PostMessage; contextId: number; directory?: LedgerDirectory }): React.JSX.Element {
  const { t } = useTranslation('translation', { keyPrefix: 'ledger.post.read' })
  const { user } = useAuth()
  const [expanded, setExpanded] = useState(false)

  return (
    <li>
      <details className="group" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-2 rounded-md px-2 py-2.5 hover:bg-surface-tinted [&::-webkit-details-marker]:hidden">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="block text-sm font-medium">
              <bdi>{message.subject || t('noSubject')}</bdi>
            </span>
            <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              {message.ref && (
                <bdi dir="ltr" className="font-mono tabular-nums">
                  {message.ref}
                </bdi>
              )}
              <PostReaderTime at={message.updated_at} />
            </span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
        </summary>
        {expanded && (
          <div className="space-y-4 px-2 pt-3 pb-5">
            <PostReaderEnvelope message={message} directory={directory} />
            <PostReaderContent message={message} contextId={contextId} nested />
            {message.sender.id === user?.id && message.files.length > 0 && <PostFileActivity postId={message.id} />}
          </div>
        )}
      </details>
    </li>
  )
}
