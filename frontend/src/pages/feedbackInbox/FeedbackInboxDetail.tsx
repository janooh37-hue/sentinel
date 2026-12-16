import { useContext, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowRight,
  ClipboardCopy,
  ExternalLink,
  Link2,
  Lock,
  MessageSquare,
  RefreshCw,
  Reply,
  Search,
  Unlink,
  UserRound,
  X,
} from 'lucide-react'

import { AppLockContext } from '@/lib/appLockContext'
import { copyToClipboard } from '@/lib/clipboard'
import { feedbackApi, type FeedbackInboxDetail as Detail, type FeedbackInboxEvent } from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { cn, normalizeDigits } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { FeedbackImages } from '@/components/feedback/FeedbackImages'
import { useFeedbackSeen } from '@/components/feedback/useFeedbackSeen'

import { FeedbackInboxComposer, EMPTY_DRAFTS, type InboxDrafts, type UpdateInboxDraft } from './FeedbackInboxComposer'
import { FeedbackInboxPublication } from './FeedbackInboxPublication'
import { StatusControl, TriageControl } from './FeedbackInboxTriage'
import { InboxSection as Section } from './InboxSection'
import { briefTemplate } from './briefTemplate'
import {
  INBOX_LIST_KEY,
  OVERDUE_MS,
  PATH_MAX,
  PRIORITY_TONE,
  STATUS_TONE,
  formatElapsed,
  formatFull,
  githubIssueNumber,
  inboxDetailKey,
  inboxErrorMessage,
  inboxStatusText,
  isInboxAccessError,
  pickName,
  statusLabel,
} from './inboxModel'
import { useInboxMutation } from './useInboxMutation'

const ICON_BUTTON =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]'

/** Keep drafts in memory across list/detail navigation, separately for each submission. */
export function FeedbackInboxDetailPane({ id, search }: { id: number | null; search: string }): React.JSX.Element | null {
  const [drafts, setDrafts] = useState<Record<number, InboxDrafts>>({})
  if (id === null) return null
  const updateDraft: UpdateInboxDraft = (mode, update) => {
    setDrafts((current) => {
      const previous = current[id] ?? EMPTY_DRAFTS
      const updated = update(previous[mode])
      if (updated === previous[mode]) return current
      const next = { ...previous, [mode]: updated }
      const records = { ...current }
      if (next.reply.body || next.reply.link || next.owner_note.body) records[id] = next
      else delete records[id]
      return records
    })
  }

  return (
    <FeedbackInboxDetail
      key={id}
      id={id}
      search={search}
      drafts={drafts[id] ?? EMPTY_DRAFTS}
      updateDraft={updateDraft}
    />
  )
}

function FeedbackInboxDetail({ id, search, drafts, updateDraft }: {
  id: number
  search: string
  drafts: InboxDrafts
  updateDraft: UpdateInboxDraft
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const summaryRef = useRef<HTMLHeadingElement>(null)
  const locked = useContext(AppLockContext)
  const query = useQuery({
    queryKey: inboxDetailKey(id),
    queryFn: () => feedbackApi.getInbox(id),
    enabled: !locked,
  })
  const denied = isInboxAccessError(query.error)
  useFeedbackSeen('inbox', denied ? undefined : query.data)

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-3" aria-busy="true">
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-40 w-full rounded-2xl" />
      </div>
    )
  }
  if (!query.data || denied) {
    return (
      <EmptyState
        icon={MessageSquare}
        message={inboxErrorMessage(query.error)}
        actionLabel={!denied ? t('feedback.queue.retry') : undefined}
        onAction={() => void query.refetch()}
        className="py-12"
      />
    )
  }

  const detail = query.data
  const language = i18n.language
  const submitter = pickName(detail.submitter_name, detail.submitter_name_ar, language) ?? t('feedback.inbox.unknownUser')
  const context = detail.context
  const waitingTime = detail.waiting_since ? query.dataUpdatedAt - Date.parse(detail.waiting_since) : null
  const responseTime = detail.first_response_at ? Date.parse(detail.first_response_at) - Date.parse(detail.created_at) : null
  const contextRows: [string, string | null, boolean][] = [
    [t('feedback.inbox.context.route'), context.route_pattern, true],
    [t('feedback.inbox.context.language'), t(`feedback.inbox.context.languages.${context.ui_language}`), false],
    [t('feedback.inbox.context.viewport'), context.viewport, true],
    [t('feedback.inbox.context.commit'), context.app_commit, true],
    [t('feedback.inbox.context.crashReport'), context.crash_report_id, true],
    [t('feedback.inbox.context.error'), context.error_message, true],
    [t('feedback.inbox.context.userAgent'), context.user_agent, true],
  ]

  return (
    <article className="flex min-w-0 flex-col gap-4" aria-label={detail.ref}>
      {query.isError && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          {t('feedback.queue.refreshFailed')}
          <Button type="button" variant="link" size="sm" onClick={() => void query.refetch()}>{t('feedback.queue.retry')}</Button>
        </div>
      )}
      <header className="flex flex-col gap-2 rounded-2xl border border-hairline bg-surface p-4 md:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <bdi dir="ltr" className="font-mono text-sm font-semibold tabular-nums text-foreground">
            {detail.ref}
          </bdi>
          <Badge tone="outline">{t(`feedback.kind.${detail.kind}`)}</Badge>
          <Badge tone="outline">{t(`feedback.category.${detail.category}`)}</Badge>
          <Badge tone={PRIORITY_TONE[detail.priority]}>{t(`feedback.priority.${detail.priority}`)}</Badge>
          <Badge tone={STATUS_TONE[detail.status]} className="whitespace-normal">
            {statusLabel(t, detail.status, detail.closure_reason)}
          </Badge>
          {detail.stops_work && (
            <Badge tone="danger">
              <AlertTriangle className="h-3 w-3" strokeWidth={2} aria-hidden />
              {t('feedback.inbox.stopsWork')}
            </Badge>
          )}
        </div>
        <h2 ref={summaryRef} tabIndex={-1} dir="auto" className="text-[1.2em] font-bold tracking-tight text-foreground [overflow-wrap:anywhere]">
          {detail.summary}
        </h2>
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1">
            <dt>{t('feedback.inbox.submitter')}:</dt>
            <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
              <bdi>{submitter}</bdi>
            </dd>
          </div>
          <div className="flex items-center gap-1">
            <dt>{t('feedback.inbox.sent')}:</dt>
            <dd>
              <time dateTime={detail.created_at}>{formatFull(detail.created_at, language)}</time>
            </dd>
          </div>
          <div className="flex items-center gap-1">
            <dt>{t('feedback.inbox.lastActivity')}:</dt>
            <dd>
              <time dateTime={detail.activity_at}>{formatFull(detail.activity_at, language)}</time>
            </dd>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <dt>{t('feedback.queue.firstReply')}:</dt>
            <dd className="tabular-nums">
              {responseTime === null ? t('feedback.queue.noReply') : formatElapsed(responseTime, language)}
            </dd>
          </div>
          {waitingTime !== null && (
            <div className={cn('flex flex-wrap items-center gap-1', waitingTime >= OVERDUE_MS && 'font-medium text-warning')}>
              <dt>{t(waitingTime >= OVERDUE_MS ? 'feedback.queue.overdue' : 'feedback.queue.waiting')}:</dt>
              <dd className="tabular-nums">{formatElapsed(waitingTime, language)}</dd>
            </div>
          )}
          {detail.confirmed_at && (
            <div className="flex flex-wrap items-center gap-1">
              <dt className="font-medium text-foreground">{t('feedback.queue.confirmed')}:</dt>
              <dd><time dateTime={detail.confirmed_at}>{formatFull(detail.confirmed_at, language)}</time></dd>
            </div>
          )}
        </dl>
      </header>

      <Section title={t('feedback.inbox.description')}>
        <p dir="auto" className="whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">
          {detail.body}
        </p>
        {detail.images.length > 0 && (
          <div className="mt-3">
            <FeedbackImages images={detail.images} />
          </div>
        )}
      </Section>

      <TriageControl detail={detail} />
      <StatusControl detail={detail} />
      {(detail.kind === 'problem' || detail.kind === 'help_question') && (
        <FeedbackInboxPublication
          id={detail.id}
          version={detail.version}
          resolved={detail.status === 'resolved'}
          solution={detail.solution}
          summaryRef={summaryRef}
        />
      )}

      <Section title={t('feedback.inbox.timeline.title')}>
        <Timeline detail={detail} submitter={submitter} />
        <FeedbackInboxComposer detail={detail} drafts={drafts} updateDraft={updateDraft} />
      </Section>

      <Section title={t('feedback.inbox.context.title')}>
        <dl className="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
          {contextRows
            .filter(([, value]) => value)
            .map(([label, value, code]) => (
              <div key={label} className="contents">
                <dt className="text-xs font-medium text-muted-foreground sm:text-sm">{label}</dt>
                <dd className={cn('min-w-0 [overflow-wrap:anywhere]', code && 'font-mono text-xs')}>
                  {code ? <bdi dir="ltr">{value}</bdi> : value}
                </dd>
              </div>
            ))}
        </dl>
      </Section>

      <RelatedSection detail={detail} searchParams={search} />
      <BriefsSection detail={detail} />
    </article>
  )
}

function Timeline({ detail, submitter }: { detail: Detail; submitter: string }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  if (detail.events.length === 0) {
    return <p className="mb-4 text-sm text-muted-foreground">{t('feedback.inbox.timeline.empty')}</p>
  }
  const actorOf = (event: FeedbackInboxEvent): string =>
    pickName(event.actor_name, event.actor_name_ar, i18n.language) ??
    (event.by_submitter ? submitter : t('feedback.inbox.unknownUser'))

  return (
    <ol className="mb-4 flex flex-col gap-3">
      {detail.events.map((event) => {
        const when = (
          <time dateTime={event.created_at} className="shrink-0 tabular-nums">
            {formatFull(event.created_at, i18n.language)}
          </time>
        )
        if (event.kind === 'status_change') {
          return (
            <li
              key={event.id}
              className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-muted-foreground"
            >
              <RefreshCw className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
              <span>{t('feedback.inbox.timeline.statusChange')}:</span>
              {event.from_status && (
                <>
                  <span>{inboxStatusText(t, event.from_status)}</span>
                  <ArrowRight className="h-3 w-3 shrink-0 rtl:rotate-180" strokeWidth={1.8} aria-hidden />
                </>
              )}
              {event.to_status && (
                <span className="font-medium text-foreground">
                  {statusLabel(t, event.to_status, event.closure_reason)}
                </span>
              )}
              <span aria-hidden>·</span>
              <bdi>{actorOf(event)}</bdi>
              <span aria-hidden>·</span>
              {when}
            </li>
          )
        }
        const note = event.kind === 'owner_note'
        const reply = event.kind === 'reply'
        const Icon = note ? Lock : reply ? Reply : UserRound
        return (
          <li
            key={event.id}
            data-event-kind={event.kind}
            className={cn(
              'rounded-xl border p-3',
              note && 'ms-4 border-dashed border-warning/60 bg-warning-soft sm:ms-8',
              reply && 'ms-4 border-primary/25 bg-primary-soft sm:ms-8',
              !note && !reply && 'me-4 border-hairline bg-surface-tinted sm:me-8',
            )}
          >
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span className={cn('inline-flex items-center gap-1 font-semibold', note ? 'text-warning' : 'text-foreground')}>
                <Icon className={cn('h-3.5 w-3.5', reply && 'rtl:-scale-x-100')} strokeWidth={1.8} aria-hidden />
                {note
                  ? t('feedback.inbox.timeline.ownerNote')
                  : reply
                    ? t('feedback.inbox.timeline.reply')
                    : t('feedback.inbox.timeline.submitter')}
              </span>
              {note && <span className="font-medium text-warning">{t('feedback.inbox.timeline.ownerNoteHint')}</span>}
              <bdi className="min-w-0 [overflow-wrap:anywhere]">{actorOf(event)}</bdi>
              <span className="ms-auto">{when}</span>
            </div>
            <p dir="auto" className="whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">
              {event.body}
            </p>
            {event.link_path && (
              <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <Link2 className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
                {t('feedback.inbox.timeline.link')}:
                <bdi dir="ltr" className="font-mono text-foreground [overflow-wrap:anywhere]">
                  {event.link_path}
                </bdi>
              </p>
            )}
          </li>
        )
      })}
    </ol>
  )
}

function RelatedSection({ detail, searchParams }: { detail: Detail; searchParams: string }): React.JSX.Element {
  const { t } = useTranslation()
  const locked = useContext(AppLockContext)
  const client = useQueryClient()
  const [ref, setRef] = useState('')
  const [term, setTerm] = useState('')
  const search = useQuery({
    queryKey: [...INBOX_LIST_KEY, 'related-search', term],
    queryFn: () => feedbackApi.listInbox({ q: term, limit: 10 }),
    enabled: !locked && term !== '',
  })
  const link = useInboxMutation(
    detail.id,
    (otherId: number) => feedbackApi.linkRelated(detail.id, otherId),
    (otherId) => {
      void client.invalidateQueries({ queryKey: inboxDetailKey(otherId), exact: true })
      toast.success(t('feedback.inbox.related.linked'))
      setRef('')
      setTerm('')
    },
  )
  const unlink = useInboxMutation(
    detail.id,
    (otherId: number) => feedbackApi.unlinkRelated(detail.id, otherId),
    (otherId) => {
      void client.invalidateQueries({ queryKey: inboxDetailKey(otherId), exact: true })
      toast.success(t('feedback.inbox.related.unlinked'))
    },
  )
  const linkedIds = new Set(detail.related.map((r) => r.id))
  const candidates = (search.data?.items ?? []).filter((item) => item.id !== detail.id && !linkedIds.has(item.id))

  return (
    <Section title={t('feedback.inbox.related.title')} hint={t('feedback.inbox.related.hint')}>
      {detail.related.length === 0 ? (
        <p className="mb-3 text-sm text-muted-foreground">{t('feedback.inbox.related.empty')}</p>
      ) : (
        <ul className="mb-3 flex flex-col divide-y divide-hairline rounded-xl border border-hairline">
          {detail.related.map((related) => (
            <li key={related.id} className="flex items-center gap-2 px-3 py-2">
              <Link
                to={{ pathname: `/feedback-inbox/${related.id}`, search: searchParams }}
                className="flex min-w-0 flex-1 flex-col gap-1 rounded-md py-1 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
              >
                <span className="flex flex-wrap items-center gap-2">
                  <bdi dir="ltr" className="font-mono text-xs font-semibold tabular-nums text-primary">
                    {related.ref}
                  </bdi>
                  <Badge tone={STATUS_TONE[related.status]} className="whitespace-normal">
                    {statusLabel(t, related.status, related.closure_reason)}
                  </Badge>
                </span>
                <span dir="auto" className="truncate text-sm text-foreground">
                  {related.summary}
                </span>
              </Link>
              <button
                type="button"
                className={ICON_BUTTON}
                aria-label={t('feedback.inbox.related.unlink', { ref: related.ref })}
                title={t('feedback.inbox.related.unlink', { ref: related.ref })}
                disabled={unlink.isPending}
                onClick={() => unlink.mutate(related.id)}
              >
                <Unlink className="h-4 w-4" strokeWidth={1.8} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          setTerm(ref.trim())
        }}
      >
        <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('feedback.inbox.related.find')}
          <Input
            dir="ltr"
            value={ref}
            placeholder={t('feedback.inbox.related.findPlaceholder')}
            onChange={(event) => setRef(event.target.value)}
            className="font-mono"
          />
        </label>
        <Button type="submit" variant="secondary" disabled={ref.trim() === ''}>
          <Search className="h-4 w-4" strokeWidth={1.8} aria-hidden />
          {t('feedback.inbox.related.search')}
        </Button>
      </form>
      {term !== '' && search.isError && (
        <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {t('feedback.queue.relatedSearchFailed')}
          <Button type="button" size="sm" variant="link" onClick={() => void search.refetch()}>{t('feedback.queue.retry')}</Button>
        </div>
      )}
      {term !== '' && search.isSuccess && (
        candidates.length === 0 ? (
          <p className="mt-2 text-sm text-muted-foreground">{t('feedback.inbox.related.noMatch')}</p>
        ) : (
          <ul className="mt-2 flex flex-col gap-1.5">
            {candidates.map((item) => (
              <li key={item.id} className="flex items-center gap-2 rounded-xl bg-surface-tinted px-3 py-2">
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <bdi dir="ltr" className="font-mono text-xs font-semibold tabular-nums text-foreground">
                    {item.ref}
                  </bdi>
                  <span dir="auto" className="truncate text-sm text-foreground">
                    {item.summary}
                  </span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  aria-label={t('feedback.inbox.related.linkRef', { ref: item.ref })}
                  disabled={link.isPending}
                  onClick={() => link.mutate(item.id)}
                >
                  {t('feedback.inbox.related.link')}
                </Button>
              </li>
            ))}
          </ul>
        )
      )}
    </Section>
  )
}

function BriefsSection({ detail }: { detail: Detail }): React.JSX.Element {
  const { t } = useTranslation()
  const [issueNumber, setIssueNumber] = useState<string | null>(null)
  const [url, setUrl] = useState('')
  const add = useInboxMutation(
    detail.id,
    (body: { issue_number: number; url: string }) => feedbackApi.addBrief(detail.id, body),
    () => {
      toast.success(t('feedback.inbox.briefs.added'))
      setIssueNumber(null)
      setUrl('')
    },
  )
  const remove = useInboxMutation(
    detail.id,
    (briefId: number) => feedbackApi.removeBrief(detail.id, briefId),
    () => toast.success(t('feedback.inbox.briefs.removed')),
  )
  const trimmedUrl = url.trim()
  const urlIssue = githubIssueNumber(trimmedUrl)
  const numberText = issueNumber ?? (urlIssue === null ? '' : String(urlIssue))
  const number = Number(numberText.trim())
  const numberValid = /^[1-9]\d*$/.test(numberText.trim()) && Number.isSafeInteger(number)
  const mismatch = urlIssue !== null && numberValid && number !== urlIssue
  const linkInvalid = trimmedUrl !== '' && urlIssue === null
  const errorId = `feedback-brief-error-${detail.id}`

  async function copyTemplate(): Promise<void> {
    const ok = await copyToClipboard(
      briefTemplate({
        kind: detail.kind,
        routePattern: detail.context.route_pattern,
        appCommit: detail.context.app_commit,
      }),
    )
    if (ok) toast.success(t('feedback.inbox.briefs.copied'))
    else toast.error(t('feedback.inbox.briefs.copyFailed'))
  }

  return (
    <Section
      title={t('feedback.inbox.briefs.title')}
      hint={t('feedback.inbox.briefs.hint')}
      action={
        <Button type="button" variant="secondary" size="sm" onClick={() => void copyTemplate()} title={t('feedback.inbox.briefs.copyHint')}>
          <ClipboardCopy className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
          {t('feedback.inbox.briefs.copyTemplate')}
        </Button>
      }
    >
      {detail.briefs.length === 0 ? (
        <p className="mb-3 text-sm text-muted-foreground">{t('feedback.inbox.briefs.empty')}</p>
      ) : (
        <ul className="mb-3 flex flex-col divide-y divide-hairline rounded-xl border border-hairline">
          {detail.briefs.map((brief) => (
            <li key={brief.id} className="flex items-center gap-2 px-3 py-1.5">
              {githubIssueNumber(brief.url) === brief.issue_number ? (
                <a
                  href={brief.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={t('feedback.inbox.briefs.open', { number: brief.issue_number })}
                  className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-sm text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                >
                  <bdi dir="ltr" className="font-mono font-semibold tabular-nums">#{brief.issue_number}</bdi>
                  <bdi dir="ltr" className="min-w-0 truncate text-xs text-muted-foreground">{brief.url}</bdi>
                  <ExternalLink className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
                </a>
              ) : (
                <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-sm text-muted-foreground">
                  <bdi dir="ltr" className="font-mono tabular-nums">#{brief.issue_number}</bdi>
                  {t('feedback.queue.briefs.unavailable')}
                </span>
              )}
              <button
                type="button"
                className={ICON_BUTTON}
                aria-label={t('feedback.inbox.briefs.remove', { number: brief.issue_number })}
                title={t('feedback.inbox.briefs.remove', { number: brief.issue_number })}
                disabled={remove.isPending}
                onClick={() => remove.mutate(brief.id)}
              >
                <X className="h-4 w-4" strokeWidth={1.8} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="grid gap-2 sm:grid-cols-[8rem_minmax(0,1fr)_auto] sm:items-start"
        onSubmit={(event) => {
          event.preventDefault()
          if (!numberValid || urlIssue === null || mismatch || add.isPending) return
          add.mutate({ issue_number: number, url: trimmedUrl })
        }}
      >
        <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('feedback.inbox.briefs.issueNumber')}
          <Input
            dir="ltr"
            inputMode="numeric"
            value={numberText}
            disabled={add.isPending}
            aria-invalid={(numberText !== '' && !numberValid) || mismatch}
            aria-describedby={mismatch || (numberText !== '' && !numberValid) ? errorId : undefined}
            onChange={(event) => setIssueNumber(normalizeDigits(event.target.value))}
            className="font-mono tabular-nums"
          />
        </label>
        <div className="flex min-w-0 flex-col gap-1 text-xs">
          <label className="flex flex-col gap-1 font-medium text-muted-foreground">
            {t('feedback.inbox.briefs.url')}
            <Input
              dir="ltr"
              type="url"
              value={url}
              maxLength={PATH_MAX}
              placeholder="https://github.com/…/issues/123"
              disabled={add.isPending}
              aria-invalid={linkInvalid || mismatch}
              aria-describedby={linkInvalid || mismatch ? errorId : undefined}
              onChange={(event) => {
                setUrl(event.target.value)
                if (issueNumber === '') setIssueNumber(null)
              }}
              className="font-mono"
            />
          </label>
        </div>
        <Button type="submit" className="sm:mt-5" disabled={!numberValid || urlIssue === null || mismatch || add.isPending}>
          {t('feedback.inbox.briefs.add')}
        </Button>
        {(linkInvalid || mismatch || (numberText !== '' && !numberValid)) && (
          <p id={errorId} className="text-xs text-destructive sm:col-span-3">
            {t(linkInvalid ? 'feedback.queue.briefs.invalidUrl' : mismatch ? 'feedback.queue.briefs.mismatch' : 'feedback.queue.briefs.invalidNumber')}
          </p>
        )}
      </form>
    </Section>
  )
}
