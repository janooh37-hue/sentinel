/**
 * One Feedback submission in the Feedback inbox: the desktop inline pane and
 * the phone page at `/feedback-inbox/:id`. Opening it marks it owner-seen, so
 * the list and the bell count refetch after every load. Every mutation answers
 * with the full detail, which replaces the cached copy.
 *
 * Owner notes are never shown to the Submitter; the timeline and the composer
 * say so. "Copy brief template" copies only de-identified context (ADR 0012).
 */
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowLeft,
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

import { copyToClipboard } from '@/lib/clipboard'
import {
  BODY_MAX,
  OWNER_CLOSURE_REASONS,
  FEEDBACK_STATUSES,
  feedbackApi,
  type FeedbackInboxDetail as Detail,
  type FeedbackInboxEvent,
  type FeedbackOwnerMessageCreate,
  type FeedbackStatus,
} from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { cn, normalizeDigits } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'

import { briefTemplate } from './briefTemplate'
import {
  INBOX_LIST_KEY,
  INBOX_UNREAD_KEY,
  PATH_MAX,
  STATUS_TONE,
  formatFull,
  inboxDetailKey,
  inboxErrorMessage,
  inboxStatusText,
  isGithubUrl,
  isInAppPath,
  pickName,
  statusLabel,
  type OwnerClosureReason,
} from './inboxModel'

const SELECT = cn(NATIVE_SELECT, 'w-full pointer-coarse:min-h-[44px]')
const ICON_BUTTON =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]'

/** Applies a mutation's returned detail and refreshes the list and the bell. */
function useInboxMutation<V>(
  id: number,
  mutationFn: (variables: V) => Promise<Detail>,
  onDone: (variables: V) => void,
) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn,
    onSuccess: (next, variables) => {
      qc.setQueryData(inboxDetailKey(id), next)
      void qc.invalidateQueries({ queryKey: INBOX_LIST_KEY })
      void qc.invalidateQueries({ queryKey: INBOX_UNREAD_KEY })
      onDone(variables)
    },
    onError: (err) => toast.error(inboxErrorMessage(err)),
  })
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string
  hint?: string
  action?: React.ReactNode
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section aria-label={title} className="rounded-2xl border border-hairline bg-surface p-4 md:p-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-[0.95em] font-semibold text-foreground">{title}</h3>
          {hint && <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

export function FeedbackInboxDetail({ id }: { id: number }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const query = useQuery({
    queryKey: inboxDetailKey(id),
    queryFn: async () => {
      const detail = await feedbackApi.getInbox(id)
      // Opening it marked it owner-seen.
      void qc.invalidateQueries({ queryKey: INBOX_LIST_KEY })
      void qc.invalidateQueries({ queryKey: INBOX_UNREAD_KEY })
      return detail
    },
  })

  const back = (
    <Link
      to="/feedback-inbox"
      className="inline-flex min-h-[44px] items-center gap-1.5 self-start text-sm font-medium text-primary md:hidden"
    >
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" strokeWidth={1.8} aria-hidden />
      {t('feedback.inbox.back')}
    </Link>
  )

  if (query.isPending) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-40 w-full rounded-2xl" />
      </div>
    )
  }
  if (query.isError) {
    return (
      <div className="flex flex-col gap-3">
        {back}
        <EmptyState icon={MessageSquare} message={inboxErrorMessage(query.error)} className="py-12" />
      </div>
    )
  }

  const detail = query.data
  const language = i18n.language
  const submitter = pickName(detail.submitter_name, detail.submitter_name_ar, language) ?? t('feedback.inbox.unknownUser')
  const context = detail.context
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
      {back}
      <header className="flex flex-col gap-2 rounded-2xl border border-hairline bg-surface p-4 md:p-5">
        <div className="flex flex-wrap items-center gap-2">
          <bdi dir="ltr" className="font-mono text-sm font-semibold tabular-nums text-foreground">
            {detail.ref}
          </bdi>
          <Badge tone="outline">{t(`feedback.kind.${detail.kind}`)}</Badge>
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
        <h2 dir="auto" className="text-[1.2em] font-bold tracking-tight text-foreground [overflow-wrap:anywhere]">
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
        </dl>
      </header>

      <Section title={t('feedback.inbox.description')}>
        <p dir="auto" className="whitespace-pre-wrap text-sm text-foreground [overflow-wrap:anywhere]">
          {detail.body}
        </p>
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

      <StatusControl key={`${detail.status}:${detail.closure_reason ?? ''}`} detail={detail} />

      <Section title={t('feedback.inbox.timeline.title')}>
        <Timeline detail={detail} submitter={submitter} />
        <Composer id={detail.id} />
      </Section>

      <RelatedSection detail={detail} />
      <BriefsSection detail={detail} />
    </article>
  )
}

function StatusControl({ detail }: { detail: Detail }): React.JSX.Element {
  const { t } = useTranslation()
  const [status, setStatus] = useState<FeedbackStatus>(detail.status)
  const [reason, setReason] = useState<OwnerClosureReason | ''>(
    OWNER_CLOSURE_REASONS.find((r) => r === detail.closure_reason) ?? '',
  )
  const mutation = useInboxMutation(
    detail.id,
    (body: { status: FeedbackStatus; closure_reason: OwnerClosureReason | null }) =>
      feedbackApi.setInboxStatus(detail.id, body),
    () => toast.success(t('feedback.inbox.status.saved')),
  )
  const closing = status === 'closed'
  const needsReason = closing && reason === ''
  const unchanged = status === detail.status && (!closing || reason === detail.closure_reason)

  return (
    <Section title={t('feedback.inbox.status.title')}>
      <form
        className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end"
        onSubmit={(event) => {
          event.preventDefault()
          if (needsReason || unchanged) return
          mutation.mutate({ status, closure_reason: closing && reason !== '' ? reason : null })
        }}
      >
        <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground sm:w-56">
          {t('feedback.inbox.status.label')}
          <select
            className={SELECT}
            value={status}
            onChange={(event) => setStatus(FEEDBACK_STATUSES.find((s) => s === event.target.value) ?? detail.status)}
          >
            {FEEDBACK_STATUSES.map((value) => (
              <option key={value} value={value}>
                {inboxStatusText(t, value)}
              </option>
            ))}
          </select>
        </label>
        {closing && (
          <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground sm:w-56">
            {t('feedback.inbox.status.reason')}
            <select
              className={SELECT}
              value={reason}
              required
              aria-invalid={needsReason}
              aria-describedby={needsReason ? `feedback-reason-${detail.id}` : undefined}
              onChange={(event) => setReason(OWNER_CLOSURE_REASONS.find((r) => r === event.target.value) ?? '')}
            >
              <option value="">{t('feedback.inbox.status.reasonPlaceholder')}</option>
              {OWNER_CLOSURE_REASONS.map((value) => (
                <option key={value} value={value}>
                  {t(`feedback.closure.${value}`)}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button type="submit" disabled={needsReason || unchanged || mutation.isPending} className="sm:self-end">
          {t('feedback.inbox.status.save')}
        </Button>
        {needsReason && (
          <p id={`feedback-reason-${detail.id}`} className="basis-full text-xs text-warning">
            {t('feedback.inbox.status.reasonRequired')}
          </p>
        )}
      </form>
    </Section>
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

function Composer({ id }: { id: number }): React.JSX.Element {
  const { t } = useTranslation()
  const [mode, setMode] = useState<FeedbackOwnerMessageCreate['kind']>('reply')
  const [body, setBody] = useState('')
  const [link, setLink] = useState('')
  const mutation = useInboxMutation(
    id,
    (payload: FeedbackOwnerMessageCreate) => feedbackApi.postInboxMessage(id, payload),
    (payload) => {
      toast.success(payload.kind === 'reply' ? t('feedback.inbox.composer.sent') : t('feedback.inbox.composer.saved'))
      setBody('')
      setLink('')
    },
  )
  const note = mode === 'owner_note'
  const linkPath = link.trim()
  const linkInvalid = !note && linkPath !== '' && !isInAppPath(linkPath)
  const modes: [FeedbackOwnerMessageCreate['kind'], string][] = [
    ['reply', t('feedback.inbox.composer.reply')],
    ['owner_note', t('feedback.inbox.composer.ownerNote')],
  ]

  return (
    <form
      className="flex flex-col gap-3 border-t border-hairline pt-4"
      onSubmit={(event) => {
        event.preventDefault()
        if (body.trim() === '' || linkInvalid) return
        mutation.mutate(
          note
            ? { kind: 'owner_note', body: body.trim() }
            : { kind: 'reply', body: body.trim(), link_path: linkPath === '' ? null : linkPath },
        )
      }}
    >
      <div
        role="group"
        aria-label={t('feedback.inbox.composer.mode')}
        className="inline-flex self-start rounded-full bg-surface-tinted p-1"
      >
        {modes.map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[0.82em] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]',
              mode === value ? 'bg-surface text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {value === 'owner_note' ? (
              <Lock className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
            ) : (
              <Reply className="h-3.5 w-3.5 rtl:-scale-x-100" strokeWidth={1.8} aria-hidden />
            )}
            {label}
          </button>
        ))}
      </div>
      <p className={cn('text-xs', note ? 'font-medium text-warning' : 'text-muted-foreground')}>
        {note ? t('feedback.inbox.composer.noteHint') : t('feedback.inbox.composer.replyHint')}
      </p>
      <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.composer.body')}
        <Textarea
          dir="auto"
          value={body}
          maxLength={BODY_MAX}
          rows={4}
          onChange={(event) => setBody(event.target.value)}
          className={cn(note && 'border-dashed border-warning/60 bg-warning-soft/40')}
        />
      </label>
      {!note && (
        <div className="flex flex-col gap-1 text-xs">
          <label className="flex flex-col gap-1 font-medium text-muted-foreground">
            {t('feedback.inbox.composer.link')}
            <Input
              dir="ltr"
              value={link}
              maxLength={PATH_MAX}
              placeholder="/leaves"
              aria-invalid={linkInvalid}
              aria-describedby={`feedback-link-hint-${id}`}
              onChange={(event) => setLink(event.target.value)}
              className="font-mono"
            />
          </label>
          <span
            id={`feedback-link-hint-${id}`}
            className={linkInvalid ? 'text-destructive' : 'text-muted-foreground'}
          >
            {linkInvalid ? (
              t('feedback.inbox.composer.linkInvalid')
            ) : (
              <>
                {t('feedback.inbox.composer.linkHint')}{' '}
                <bdi dir="ltr" className="font-mono">
                  /leaves
                </bdi>
              </>
            )}
          </span>
        </div>
      )}
      <Button
        type="submit"
        className="self-end"
        disabled={body.trim() === '' || linkInvalid || mutation.isPending}
      >
        {note ? t('feedback.inbox.composer.saveNote') : t('feedback.inbox.composer.sendReply')}
      </Button>
    </form>
  )
}

function RelatedSection({ detail }: { detail: Detail }): React.JSX.Element {
  const { t } = useTranslation()
  const [ref, setRef] = useState('')
  const [term, setTerm] = useState('')
  const search = useQuery({
    queryKey: [...INBOX_LIST_KEY, 'related-search', term],
    queryFn: () => feedbackApi.listInbox({ q: term, limit: 10 }),
    enabled: term !== '',
  })
  const link = useInboxMutation(
    detail.id,
    (otherId: number) => feedbackApi.linkRelated(detail.id, otherId),
    () => {
      toast.success(t('feedback.inbox.related.linked'))
      setRef('')
      setTerm('')
    },
  )
  const unlink = useInboxMutation(
    detail.id,
    (otherId: number) => feedbackApi.unlinkRelated(detail.id, otherId),
    () => toast.success(t('feedback.inbox.related.unlinked')),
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
                to={`/feedback-inbox/${related.id}`}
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
  const [issueNumber, setIssueNumber] = useState('')
  const [url, setUrl] = useState('')
  const add = useInboxMutation(
    detail.id,
    (body: { issue_number: number; url: string }) => feedbackApi.addBrief(detail.id, body),
    () => {
      toast.success(t('feedback.inbox.briefs.added'))
      setIssueNumber('')
      setUrl('')
    },
  )
  const remove = useInboxMutation(
    detail.id,
    (briefId: number) => feedbackApi.removeBrief(detail.id, briefId),
    () => toast.success(t('feedback.inbox.briefs.removed')),
  )
  const trimmedUrl = url.trim()
  const numberValid = /^[1-9]\d*$/.test(issueNumber.trim())
  const urlValid = isGithubUrl(trimmedUrl)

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
              <a
                href={brief.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t('feedback.inbox.briefs.open', { number: brief.issue_number })}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-1 text-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
              >
                <bdi dir="ltr" className="font-mono font-semibold tabular-nums">
                  #{brief.issue_number}
                </bdi>
                <bdi dir="ltr" className="min-w-0 truncate text-xs text-muted-foreground">
                  {brief.url}
                </bdi>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} aria-hidden />
              </a>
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
          if (!numberValid || !urlValid) return
          add.mutate({ issue_number: Number(issueNumber.trim()), url: trimmedUrl })
        }}
      >
        <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('feedback.inbox.briefs.issueNumber')}
          <Input
            dir="ltr"
            inputMode="numeric"
            value={issueNumber}
            aria-invalid={issueNumber !== '' && !numberValid}
            onChange={(event) => setIssueNumber(normalizeDigits(event.target.value).replace(/\D/g, ''))}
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
              aria-invalid={trimmedUrl !== '' && !urlValid}
              aria-describedby={trimmedUrl !== '' && !urlValid ? `feedback-brief-url-${detail.id}` : undefined}
              onChange={(event) => {
                const next = event.target.value
                setUrl(next)
                // Follow the URL's issue number until the owner types their own.
                const issueIn = (value: string) =>
                  isGithubUrl(value.trim()) ? (/\/issues\/(\d+)/.exec(value)?.[1] ?? '') : ''
                if (issueNumber === '' || issueNumber === issueIn(url)) setIssueNumber(issueIn(next))
              }}
              className="font-mono"
            />
          </label>
          {trimmedUrl !== '' && !urlValid && (
            <span id={`feedback-brief-url-${detail.id}`} className="text-destructive">
              {t('feedback.inbox.briefs.urlInvalid')}{' '}
              <bdi dir="ltr" className="font-mono">
                https://github.com/
              </bdi>
            </span>
          )}
        </div>
        <Button type="submit" className="sm:mt-5" disabled={!numberValid || !urlValid || add.isPending}>
          {t('feedback.inbox.briefs.add')}
        </Button>
      </form>
    </Section>
  )
}
