/**
 * ApprovalsPage — the approvals worklist under Records (#31, revision-scoped).
 *
 * Received / Sent by me outer tabs; To sign / To review sub-tabs under
 * Received when the caller has both. Received is authenticated and
 * assignment-scoped (a pending signature or review assignment grants access
 * without books.view/books.approve); Sent needs books.view. The context
 * (tab/kind/status/sort/page) lives in the URL via `@/lib/approvals` so it
 * survives navigating to a record and back.
 *
 * Rows carry a page-1 PDF thumbnail, mono reference, subject, counterparty
 * (submitter for received, assigned signer for sent), dates, and status. A
 * late advisory review (still pending after the signer already decided) shows
 * its own actionable state plus the record's real outcome. A thumbnail opens
 * a document preview dialog; activating the rest of a row routes to the
 * record with this context attached.
 */

import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { differenceInCalendarDays, format, parseISO } from 'date-fns'
import { ar as arLocale } from 'date-fns/locale'
import { ChevronLeft, ChevronRight, FileText, Inbox, PenLine } from 'lucide-react'

import { RefreshButton } from '@/components/refresh/RefreshButton'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageError } from '@/pages/PageError'
import { nothingToShow } from '@/lib/keptRead'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { SkeletonRow } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import type { ApprovalLogItem } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import {
  APPROVALS_PAGE_SIZE,
  RECEIVED_STATUSES,
  SENT_STATUSES,
  SIGN_RUN_PATH,
  apiKindOf,
  approvalQueueUrl,
  approvalRecordUrl,
  isLateAdvisory,
  normalizeApprovalContext,
  resetPage,
} from '@/lib/approvals'
import type { ApprovalContext, ApprovalSort, ApprovalStatus } from '@/lib/approvals'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import { useAuth } from '@/lib/authContext'
import { cn } from '@/lib/utils'
import { ApprovalPreviewDialog, StatusChip } from './ApprovalPreviewDialog'
import { useRecordDelete } from './RecordDeleteProvider'
import type { RecordNavState } from './useRecordNavContext'

const ScanPdfCanvas = lazy(() => import('@/pages/scanInbox/ScanPdfCanvas'))

const REVIEW_STATUSES: readonly ApprovalStatus[] = ['pending', 'all']

interface QueueHistoryState {
  scrollY?: number
  focusBookId?: number
}

function formatDate(iso: string | null | undefined, locale?: typeof arLocale): string {
  if (!iso) return '—'
  try {
    return format(parseISO(iso), 'd MMM yyyy', { locale: locale ?? undefined })
  } catch {
    return iso.slice(0, 10)
  }
}

/** Page-1 thumbnail of the record's paper; icon tile when there is no
 *  generated document or the PDF won't render. Mounting is gated on visibility
 *  like ScanBackThumb — each thumb is its own PDF fetch. */
function ApprovalThumb({
  item,
  onPreview,
}: {
  item: ApprovalLogItem
  onPreview: (trigger: HTMLButtonElement) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [failed, setFailed] = useState(false)
  const [visible, setVisible] = useState(false)
  const boxRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const el = boxRef.current
    if (!el || visible) return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setVisible(true)
    })
    io.observe(el)
    return () => io.disconnect()
  }, [visible])

  const pdfUrl =
    item.document_id != null ? api.documentDownloadUrl(item.document_id, 'pdf') : null
  const tileClass =
    'ms-3 aspect-[16/11] min-h-11 w-14 shrink-0 overflow-hidden rounded-md border border-hairline bg-surface'
  const tileContent =
    pdfUrl !== null && visible && !failed ? (
      <Suspense
        fallback={<span className="block h-full w-full animate-pulse bg-surface-tinted" />}
      >
        <ScanPdfCanvas pdfUrl={pdfUrl} onError={() => setFailed(true)} />
      </Suspense>
    ) : (
      <span className="flex h-full w-full items-center justify-center bg-surface-tinted text-faint">
        <FileText className="h-4 w-4" strokeWidth={1.8} aria-hidden />
      </span>
    )

  if (pdfUrl !== null && !failed) {
    return (
      <button
        ref={(node) => {
          boxRef.current = node
        }}
        type="button"
        aria-label={t('books.approvals.previewThumb', { ref: item.ref_number })}
        onClick={(e) => onPreview(e.currentTarget)}
        className={cn(
          tileClass,
          'cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        )}
      >
        {tileContent}
      </button>
    )
  }

  return (
    <div
      ref={(node) => {
        boxRef.current = node
      }}
      aria-hidden
      className={tileClass}
    >
      {tileContent}
    </div>
  )
}

interface RowProps {
  item: ApprovalLogItem
  tab: 'sent' | 'received'
  dfLocale?: typeof arLocale
  onOpen: () => void
  onPreview: (trigger: HTMLButtonElement) => void
}

function ApprovalRow({ item, tab, dfLocale, onOpen, onPreview }: RowProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const late = isLateAdvisory(item)
  const restricted = item.access_scope === 'assigned_revision'
  const reviewerNames = item.reviewer_names ?? []
  const reviewOnly = !item.approver_name && !item.approver_name_ar && reviewerNames.length > 0
  const counterpartyLabel = tab === 'sent'
    ? t(reviewOnly ? 'books.approval.reviewManager' : 'books.approvals.assignedSigner')
    : t('books.approval.submitter')
  const counterpartyName = tab === 'sent'
    ? pickEmployeeName({ name_en: item.approver_name ?? '', name_ar: item.approver_name_ar }, i18n.language) ||
      reviewerNames.map((name, index) => pickEmployeeName({ name_en: name, name_ar: item.reviewer_names_ar?.[index] }, i18n.language)).join(i18n.language.startsWith('ar') ? '، ' : ', ')
    : pickEmployeeName({ name_en: item.submitted_by_name ?? '', name_ar: item.submitted_by_name_ar }, i18n.language)

  return (
    <article data-testid="approval-row" className="flex items-center gap-1 hover:bg-surface-tinted">
      <ApprovalThumb item={item} onPreview={onPreview} />
      <button
        type="button"
        data-book-id={item.book_id}
        onClick={onOpen}
        className="grid min-w-0 flex-1 cursor-pointer grid-cols-[minmax(0,1fr)] gap-x-4 gap-y-1 px-3 py-2.5 text-start focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)_minmax(0,1.35fr)_minmax(10rem,1.25fr)_minmax(7rem,1fr)] lg:items-center"
      >
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 lg:col-start-1 lg:row-start-1 lg:flex-col lg:items-start">
        <span className="break-all font-mono text-xs font-semibold tabular-nums text-primary">
          <span className="sr-only">{t('books.approval.open')} </span>
          <bdi dir="ltr">{item.ref_number}</bdi>
        </span>
        {item.priority === 'High' && (
          <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[0.65em] font-semibold text-accent max-md:text-xs max-md:text-destructive-text">
            {t('books.approval.high')}
          </span>
        )}
        {restricted && (
          <span className="rounded-full bg-info-soft px-1.5 py-0.5 text-[0.65em] font-semibold text-info max-md:text-xs">
            {t('books.approvals.assignedRevision')}
          </span>
        )}
      </span>
      <span className="row-start-4 flex flex-wrap items-center gap-1.5 max-md:row-start-2 max-md:[&>span]:text-xs lg:col-start-5 lg:row-start-1 lg:justify-end">
        {tab === 'sent' && item.outcome_unseen && (
          <span className="inline-flex items-center gap-1 rounded-full bg-primary-soft px-2 py-0.5 text-[0.65em] font-semibold text-primary">
            <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden />
            {t('nav.bell.decisionNew')}
          </span>
        )}
        {late && (
          <span className="rounded-full bg-warning-soft px-2 py-0.5 text-[0.65em] font-semibold text-warning max-md:text-foreground">
            {t('books.approvals.lateAdvisory')}
          </span>
        )}
        <StatusChip item={late ? { ...item, status: item.record_status ?? item.status } : item} />
      </span>

      {item.subject && (
        <span className="row-start-2 line-clamp-2 break-words text-sm font-semibold leading-snug text-foreground max-md:row-start-3 lg:col-start-2 lg:row-start-1">
          <bdi>{item.subject}</bdi>
        </span>
      )}

      <span className="row-start-3 truncate text-xs text-muted-foreground max-md:row-start-4 max-md:whitespace-normal lg:col-start-3 lg:row-start-1">
        {counterpartyLabel}:{' '}
        <bdi className="text-foreground">{counterpartyName || '—'}</bdi>
      </span>

      <span className="row-start-5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums text-muted-foreground lg:col-start-4 lg:row-start-1 lg:flex-col lg:items-start">
        <span>
          {t('books.approval.submittedAt')}: <bdi>{formatDate(item.submitted_at, dfLocale)}</bdi>
          {item.submitted_at &&
            ` (${t('books.approvals.daysAgo', {
              count: Math.max(0, differenceInCalendarDays(new Date(), parseISO(item.submitted_at))),
            })})`}
        </span>
        {item.decided_at && (
          <span>
            {t('books.approvals.decidedAt')}: <bdi>{formatDate(item.decided_at, dfLocale)}</bdi>
          </span>
        )}
        {item.assignment_version_no != null && item.assignment_version_no !== item.version_no && (
          <span>
            {t('books.approvals.assignmentRevision', { n: item.assignment_version_no })}
          </span>
        )}
      </span>
      </button>
    </article>
  )
}

export function ApprovalsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const { user } = useAuth()
  const isAr = i18n.language.startsWith('ar')
  const dfLocale = isAr ? arLocale : undefined
  const [searchParams, setSearchParams] = useSearchParams()
  const listRef = useRef<HTMLDivElement | null>(null)
  const { pendingIds } = useRecordDelete()
  const [preview, setPreview] = useState<ApprovalLogItem | null>(null)
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null)

  const summaryQuery = useApprovalSummary()
  const summary = summaryQuery.data
  const context = summary ? normalizeApprovalContext(searchParams, summary) : undefined

  // Canonicalize an unauthorized/invalid/missing URL to the resolved context —
  // history.replace, not a pushed entry.
  useEffect(() => {
    if (summary === undefined) return
    const canonical = context ? approvalQueueUrl(context).split('?')[1] : ''
    if (canonical !== searchParams.toString()) {
      setSearchParams(new URLSearchParams(canonical), { replace: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary, context])

  const offset = context ? (context.page - 1) * APPROVALS_PAGE_SIZE : 0
  const logQuery = useQuery({
    queryKey: ['books', 'approval-log', user?.id ?? 0, context],
    queryFn: () =>
      api.listApprovalLog({
        scope: context!.tab,
        kind: context!.tab === 'received' ? apiKindOf(context!.kind) : undefined,
        status: context!.status,
        sort: context!.sort,
        limit: APPROVALS_PAGE_SIZE,
        offset,
      }),
    enabled: context != null,
  })
  const logRows: ApprovalLogItem[] = logQuery.data?.items ?? []
  // Records inside their 6 s delete-Undo window are hidden from the worklist.
  const rows = logRows.filter((row) => !pendingIds.has(row.book_id))
  const total = logQuery.data?.total ?? 0
  const pageCount = Math.max(1, Math.ceil(total / APPROVALS_PAGE_SIZE))

  // An emptied final page (a decision moved the last row off it) normalizes
  // back to the last available page.
  useEffect(() => {
    if (context && logQuery.data && logRows.length === 0 && context.page > 1 && context.page > pageCount) {
      updateContext({ ...context, page: pageCount })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logQuery.data])

  // Restore scroll + focus after returning from a record opened from this queue.
  useEffect(() => {
    if (!logQuery.data) return
    const state = location.state as QueueHistoryState | null
    if (!state) return
    if (state.scrollY != null) listRef.current?.scrollTo({ top: state.scrollY })
    if (state.focusBookId != null) {
      listRef.current
        ?.querySelector<HTMLElement>(`[data-book-id="${state.focusBookId}"]`)
        ?.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logQuery.data])

  function updateContext(next: ApprovalContext): void {
    const [, qs] = approvalQueueUrl(next).split('?')
    setSearchParams(new URLSearchParams(qs), { replace: true })
  }

  function openRow(item: ApprovalLogItem): void {
    if (!context) return
    const scrollY = listRef.current?.scrollTop ?? 0
    // Stash scroll + focus on THIS history entry before navigating away, so
    // browser-back restores them.
    navigate(location.pathname + location.search, {
      replace: true,
      state: { scrollY, focusBookId: item.book_id },
    })
    // The record page keeps its approval-queue URL context (version + tab/kind/
    // status/sort/page) and gets the list it came from, so Back returns here
    // focused on this row (the restore effect above reads the same state shape).
    const nav: RecordNavState = {
      from: location.pathname + location.search,
      queue: rows.map((row) => row.book_id),
      scrollY,
    }
    navigate(approvalRecordUrl(item.book_id, item.version_id ?? null, context), { state: nav })
  }

  if (summaryQuery.isPending) {
    return (
      <div className="flex h-full w-full flex-col overflow-y-auto px-3 pb-6 pt-3 sm:px-6 sm:pt-5">
        <div className="flex flex-col overflow-hidden rounded-2xl border border-hairline bg-surface">
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonRow key={i} cols={3} />
          ))}
        </div>
      </div>
    )
  }

  if (nothingToShow(summaryQuery) || !summary) {
    return <PageError error={summaryQuery.error} retry={summaryQuery.refetch} />
  }

  const refreshFailed = summaryQuery.isError &&
    <DashboardAlert className="mb-3 shrink-0" message={t('common.refreshFailed')} onRetry={summaryQuery.refetch} />

  if (!context) {
    return (
      <div className="flex h-full w-full flex-col overflow-y-auto px-3 pb-6 pt-3 sm:px-6 sm:pt-5">
        {refreshFailed}
        <header className="mb-2.5 flex shrink-0 items-center justify-between gap-3 sm:mb-3 sm:items-end sm:gap-4">
          <h1 className="text-[1.25em] font-bold tracking-tight text-foreground sm:text-[1.45em]">
            {t('books.approvals.title')}
          </h1>
          <RefreshButton />
        </header>
        <div className="rounded-2xl border border-hairline bg-surface py-12">
          <EmptyState icon={Inbox} message={t('books.approvals.emptyNoWork')} />
        </div>
      </div>
    )
  }

  const receivedKinds = summary.available_received_kinds ?? []
  const showBothKinds = receivedKinds.includes('approver') && receivedKinds.includes('reviewer')
  const heading =
    context.tab === 'sent'
      ? t('books.approvals.headingSent')
      : context.kind === 'sign'
        ? t('books.approvals.headingSign')
        : t('books.approvals.headingReview')
  const statusOptions =
    context.tab === 'sent' ? SENT_STATUSES : context.kind === 'review' ? REVIEW_STATUSES : RECEIVED_STATUSES
  const showStartSigning =
    context.tab === 'received' &&
    context.kind === 'sign' &&
    context.status === 'pending' &&
    summary.signature.count > 0

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto px-3 pb-6 pt-3 sm:px-6 sm:pt-5">
      {refreshFailed}
      <header className="mb-2.5 flex shrink-0 items-center justify-between gap-3 sm:mb-3 sm:items-end sm:gap-4">
        <div className="min-w-0">
          <h1 className="text-[1.25em] font-bold tracking-tight text-foreground sm:text-[1.45em]">{heading}</h1>
          {!logQuery.isPending && !logQuery.isError && (
            <div className="mt-0.5 text-[0.78em] text-muted-foreground sm:text-[0.8em]">
              {t('books.approvals.count', { count: total })}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {showStartSigning && (
            <Button
              type="button"
              data-testid="start-signing"
              onClick={() =>
                navigate(SIGN_RUN_PATH, {
                  state: { from: location.pathname + location.search },
                })
              }
            >
              <PenLine className="h-4 w-4" aria-hidden />
              {t('books.approvals.startSigning')}
            </Button>
          )}
          <RefreshButton />
        </div>
      </header>

      {/* Outer tabs */}
      <div className="mb-2 flex shrink-0 flex-wrap items-center gap-2">
        <div
          role="tablist"
          aria-label={t('books.approvals.title')}
          className="inline-flex max-w-full rounded-md border border-hairline bg-surface p-0.5 max-md:flex-wrap"
        >
          {(
            [
              { id: 'received' as const, label: t('books.approvals.tabReceived'), show: receivedKinds.length > 0 },
              { id: 'sent' as const, label: t('books.approvals.tabSent'), show: summary.can_view_sent },
            ]
          )
            .filter((entry) => entry.show)
            .map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={context.tab === entry.id}
                data-testid={`approvals-tab-${entry.id}`}
                onClick={() =>
                  updateContext(
                    resetPage(
                      entry.id === 'sent'
                        ? { tab: 'sent', status: 'all', sort: context.sort, page: 1 }
                        : {
                            tab: 'received',
                            kind: receivedKinds.includes('approver') ? 'sign' : 'review',
                            status: 'pending',
                            sort: context.sort,
                            page: 1,
                          },
                    ),
                  )
                }
                className={cn(
                  'min-h-8 rounded px-3 py-1.5 text-sm font-semibold transition-colors pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring',
                  context.tab === entry.id
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {entry.label}
              </button>
            ))}
        </div>

        {context.tab === 'received' && showBothKinds && (
          <div
            role="tablist"
            aria-label={t('books.approvals.tabReceived')}
            className="inline-flex max-w-full rounded-md border border-hairline bg-surface p-0.5 max-md:flex-wrap"
          >
            {(['sign', 'review'] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={context.kind === k}
                data-testid={`approvals-subtab-${k}`}
                onClick={() =>
                  updateContext(
                    resetPage({
                      tab: 'received',
                      kind: k,
                      status: k === 'review' && context.status !== 'all' ? 'pending' : context.status,
                      sort: context.sort,
                      page: 1,
                    }),
                  )
                }
                className={cn(
                  'min-h-8 rounded px-3 py-1.5 text-sm font-medium transition-colors pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring',
                  context.kind === k
                    ? 'bg-primary-soft text-primary'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {k === 'sign' ? t('books.approvals.subTabSign') : t('books.approvals.subTabReview')}
              </button>
            ))}
          </div>
        )}

        <div className="flex max-w-full items-center gap-1 overflow-x-auto py-1 max-md:flex-wrap sm:ms-auto">
          {statusOptions.map((filter) => {
            const labelKey =
              filter === 'all'
                ? 'books.filters.statusAll'
                : `books.approval.state${filter[0].toUpperCase()}${filter.slice(1)}`
            return (
              <button
                key={filter}
                type="button"
                aria-pressed={context.status === filter}
                data-testid={`approvals-filter-${filter}`}
                onClick={() => updateContext(resetPage({ ...context, status: filter }))}
                className={cn(
                  'min-h-8 shrink-0 rounded-md px-2.5 py-1 text-[0.8em] font-medium transition-colors pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                  context.status === filter
                    ? 'bg-primary-soft font-semibold text-primary'
                    : 'text-muted-foreground hover:bg-surface hover:text-foreground',
                )}
              >
                {t(labelKey)}
              </button>
            )
          })}
          <button
            type="button"
            data-testid="approvals-sort-toggle"
            onClick={() =>
              updateContext(
                resetPage({ ...context, sort: (context.sort === 'oldest' ? 'newest' : 'oldest') as ApprovalSort }),
              )
            }
            className="ms-1 min-h-8 shrink-0 rounded-md border border-border bg-surface px-2.5 py-1 text-[0.8em] font-medium text-foreground hover:bg-surface-tinted pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {context.sort === 'oldest' ? t('books.approvals.sortOldest') : t('books.approvals.sortNewest')}
          </button>
        </div>
      </div>

      {/* List */}
      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto max-md:min-h-52">
        {logQuery.isPending ? (
          <div className="flex flex-col overflow-hidden rounded-2xl border border-hairline bg-surface">
            {Array.from({ length: 6 }).map((_, i) => (
              <SkeletonRow key={i} cols={3} />
            ))}
          </div>
        ) : logQuery.isError ? (
          <div className="rounded-2xl border border-hairline bg-surface py-12">
            <EmptyState
              icon={Inbox}
              message={t('books.approvals.loadError')}
              actionLabel={t('common.retry')}
              onAction={() => void logQuery.refetch()}
            />
          </div>
        ) : rows.length === 0 ? (
          <div className="rounded-2xl border border-hairline bg-surface py-12">
            <EmptyState
              icon={Inbox}
              message={
                context.tab === 'sent' && context.status === 'all'
                  ? t('books.approvals.emptySent')
                  : context.tab === 'received' && context.status === 'pending'
                    ? t(context.kind === 'sign' ? 'books.approvals.emptyReceivedSign' : 'books.approvals.emptyReceivedReview')
                    : t('books.approvals.emptyFilter')
              }
            />
          </div>
        ) : (
          <div className="divide-y divide-hairline overflow-hidden rounded-lg border border-hairline bg-surface">
            {rows.map((item) => (
              <ApprovalRow
                key={item.book_id}
                item={item}
                tab={context.tab}
                dfLocale={dfLocale}
                onOpen={() => openRow(item)}
                onPreview={(trigger) => {
                  previewTriggerRef.current = trigger
                  setPreview(item)
                }}
              />
            ))}
          </div>
        )}

        {pageCount > 1 && (
          <div className="mt-3 flex items-center justify-center gap-3">
            <button
              type="button"
              disabled={context.page <= 1}
              onClick={() => updateContext({ ...context, page: context.page - 1 })}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-hairline text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:w-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t('books.approvals.pagePrev')}
            >
              {isAr ? <ChevronRight className="h-4 w-4" aria-hidden /> : <ChevronLeft className="h-4 w-4" aria-hidden />}
            </button>
            <span className="text-[0.78em] text-muted-foreground">
              {t('books.approvals.pagePosition', { page: context.page, total: pageCount })}
            </span>
            <button
              type="button"
              disabled={context.page >= pageCount}
              onClick={() => updateContext({ ...context, page: context.page + 1 })}
              className="inline-flex h-8 w-8 items-center justify-center rounded-full border border-hairline text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 pointer-coarse:h-11 pointer-coarse:w-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t('books.approvals.pageNext')}
            >
              {isAr ? <ChevronLeft className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
            </button>
          </div>
        )}
      </div>

      <ApprovalPreviewDialog
        item={preview}
        triggerRef={previewTriggerRef}
        onClose={() => setPreview(null)}
        context={context}
      />
    </div>
  )
}
