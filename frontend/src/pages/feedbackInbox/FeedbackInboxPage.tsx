import { useContext, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { AlertTriangle, ArrowLeft, Inbox, MessageSquare, Search } from 'lucide-react'

import { AppLockContext } from '@/lib/appLockContext'
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_KINDS,
  FEEDBACK_PRIORITIES,
  FEEDBACK_STATUSES,
  feedbackApi,
  feedbackDateLocale,
  type FeedbackInboxFilters,
  type FeedbackInboxItem,
} from '@/lib/feedback'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { FilterSheet } from '@/components/ui/filter-sheet'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Skeleton } from '@/components/ui/skeleton'

import { FeedbackInboxDetailPane } from './FeedbackInboxDetail'
import {
  INBOX_LIST_KEY,
  INBOX_PAGE_SIZE,
  INBOX_QUEUES,
  OVERDUE_MS,
  PATH_MAX,
  PRIORITY_TONE,
  STATUS_TONE,
  formatElapsed,
  formatShort,
  inboxStatusText,
  isInboxAccessError,
  pickName,
  statusLabel,
} from './inboxModel'

const SELECT = cn(NATIVE_SELECT, 'w-full pointer-coarse:min-h-[44px]')
const COMPACT_QUERY = '(width < 48rem)'
const SEARCH_MAX = 200
const FILTER_PARAMS = ['queue', 'status', 'kind', 'unread', 'q', 'route_pattern', 'priority', 'category', 'page']

type ListPosition = { search: string; top: number; id: number }

function subscribeCompact(onChange: () => void): () => void {
  const media = window.matchMedia(COMPACT_QUERY)
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

function compactSnapshot(): boolean {
  return window.matchMedia(COMPACT_QUERY).matches
}

function positiveId(value: string | null | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}

export function FeedbackInboxPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { id: idParam } = useParams()
  const selectedId = positiveId(idParam)
  const { search, state } = useLocation()
  const navigate = useNavigate()
  const compact = useSyncExternalStore(subscribeCompact, compactSnapshot, () => false)
  const locked = useContext(AppLockContext)
  const [params, setParams] = useSearchParams()

  const status = FEEDBACK_STATUSES.find((value) => value === params.get('status'))
  const kind = FEEDBACK_KINDS.find((value) => value === params.get('kind'))
  const priority = FEEDBACK_PRIORITIES.find((value) => value === params.get('priority'))
  const category = FEEDBACK_CATEGORIES.find((value) => value === params.get('category'))
  const queue = INBOX_QUEUES.find((value) => value === params.get('queue'))
  const unread = params.get('unread') === '1'
  const q = (params.get('q') ?? '').slice(0, SEARCH_MAX)
  const route = (params.get('route_pattern') ?? '').slice(0, PATH_MAX)
  const debouncedQ = useDebouncedValue(q.trim(), 300)
  const debouncedRoute = useDebouncedValue(route.trim(), 300)
  const searchSettled = debouncedQ === q.trim() && debouncedRoute === route.trim()
  const page = Math.min(positiveId(params.get('page')) ?? 1, Math.floor(Number.MAX_SAFE_INTEGER / INBOX_PAGE_SIZE))
  const offset = (page - 1) * INBOX_PAGE_SIZE
  const filters: FeedbackInboxFilters = {
    status,
    kind,
    priority,
    category,
    queue,
    unread: unread || undefined,
    q: debouncedQ || undefined,
    route_pattern: debouncedRoute || undefined,
    limit: INBOX_PAGE_SIZE,
    offset,
  }
  const listQuery = useQuery({
    queryKey: [...INBOX_LIST_KEY, filters],
    queryFn: () => feedbackApi.listInbox(filters),
    enabled: !locked && searchSettled,
    placeholderData: keepPreviousData,
    refetchInterval: locked ? false : 30_000,
  })

  const sheetFilterCount = [status, kind, priority, category, unread, route.trim()].filter(Boolean).length
  const filtered = sheetFilterCount > 0 || q.trim() !== '' || queue !== undefined
  const listDenied = isInboxAccessError(listQuery.error)
  const data = listDenied ? undefined : listQuery.data
  const listReady = data !== undefined && !listQuery.isPlaceholderData && searchSettled
  const lastPage = listReady ? Math.max(1, Math.ceil(data.total / INBOX_PAGE_SIZE)) : null
  const formatNumber = new Intl.NumberFormat(feedbackDateLocale(i18n.language))

  const listPane = useRef<HTMLElement>(null)
  const detailPane = useRef<HTMLDivElement>(null)
  const listHeading = useRef<HTMLHeadingElement>(null)
  const listPosition = useRef<ListPosition | null>(null)
  const lastView = useRef({ selectedId, search })
  const restoring = useRef(false)
  useLayoutEffect(() => {
    const previous = lastView.current
    lastView.current = { selectedId, search }
    if (previous.search !== search) {
      restoring.current = false
      if (listPane.current) listPane.current.scrollTop = 0
    }
    if (previous.selectedId !== selectedId) {
      if (selectedId !== null) {
        restoring.current = false
        if (detailPane.current) {
          detailPane.current.scrollTop = 0
          if (compact) detailPane.current.focus({ preventScroll: true })
        }
      } else {
        restoring.current = true
      }
    }
    if (restoring.current && (listReady || listQuery.isError) && listPane.current) {
      restoring.current = false
      const previousPosition = listPosition.current
      const restore = previousPosition?.search === search ? previousPosition : null
      listPane.current.scrollTop = restore?.top ?? 0
      const row = restore ? listPane.current.querySelector<HTMLAnchorElement>(`[data-feedback-id="${restore.id}"]`) : null
      const focusTarget = row ?? listHeading.current
      focusTarget?.focus({ preventScroll: true })
    }
  }, [selectedId, search, compact, listReady, listQuery.isError])

  useEffect(() => {
    // A saved URL can outlive the results, e.g. after the last row on an unread page is read.
    if (lastPage === null || page <= lastPage) return
    setParams((previous) => {
      const next = new URLSearchParams(previous)
      if (lastPage === 1) next.delete('page')
      else next.set('page', String(lastPage))
      return next
    }, { replace: true })
  }, [lastPage, page, setParams])

  function setFilter(name: string, value: string, replace = false): void {
    setParams((previous) => {
      const next = new URLSearchParams(previous)
      next.delete('page')
      if (name === 'queue' && value) next.delete('status')
      if (value) next.set(name, value)
      else next.delete(name)
      return next
    }, { replace })
  }

  function goToPage(nextPage: number): void {
    setParams((previous) => {
      const next = new URLSearchParams(previous)
      if (nextPage === 1) next.delete('page')
      else next.set('page', String(nextPage))
      return next
    })
    listHeading.current?.focus({ preventScroll: true })
  }

  const filterControls = (
    <div className="grid grid-cols-2 gap-2">
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.filters.status')}
        <select className={SELECT} value={status ?? ''} onChange={(event) => setFilter('status', event.target.value)}>
          <option value="">{t('feedback.inbox.filters.allStatuses')}</option>
          {FEEDBACK_STATUSES.map((value) => <option key={value} value={value}>{inboxStatusText(t, value)}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.filters.kind')}
        <select className={SELECT} value={kind ?? ''} onChange={(event) => setFilter('kind', event.target.value)}>
          <option value="">{t('feedback.inbox.filters.allKinds')}</option>
          {FEEDBACK_KINDS.map((value) => <option key={value} value={value}>{t(`feedback.kind.${value}`)}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.queue.category')}
        <select className={SELECT} value={category ?? ''} onChange={(event) => setFilter('category', event.target.value)}>
          <option value="">{t('feedback.queue.allCategories')}</option>
          {FEEDBACK_CATEGORIES.map((value) => <option key={value} value={value}>{t(`feedback.category.${value}`)}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.queue.priority')}
        <select className={SELECT} value={priority ?? ''} onChange={(event) => setFilter('priority', event.target.value)}>
          <option value="">{t('feedback.queue.allPriorities')}</option>
          {FEEDBACK_PRIORITIES.map((value) => <option key={value} value={value}>{t(`feedback.priority.${value}`)}</option>)}
        </select>
      </label>
      <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.filters.route')}
        <Input
          dir="ltr"
          value={route}
          maxLength={PATH_MAX}
          placeholder="/books/:id"
          onChange={(event) => setFilter('route_pattern', event.target.value, true)}
          className="font-mono"
        />
      </label>
      <label className="col-span-2 inline-flex items-center gap-2 text-sm text-foreground pointer-coarse:min-h-[44px]">
        <input
          type="checkbox"
          className="h-4 w-4 accent-primary"
          checked={unread}
          onChange={(event) => setFilter('unread', event.target.checked ? '1' : '')}
        />
        {t('feedback.inbox.filters.unread')}
      </label>
    </div>
  )
  const clearButton = filtered ? (
    <Button
      type="button"
      variant="link"
      size="sm"
      onClick={() => setParams((previous) => {
        const next = new URLSearchParams(previous)
        for (const name of FILTER_PARAMS) next.delete(name)
        return next
      })}
    >
      {t('feedback.inbox.filters.clear')}
    </Button>
  ) : null
  const back = compact ? (
    <Link
      to={{ pathname: '/feedback-inbox', search }}
      replace
      onClick={(event) => {
        if (state?.fromFeedbackList && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          event.preventDefault()
          void navigate(-1)
        }
      }}
      className="inline-flex min-h-[44px] items-center gap-1.5 self-start rounded-md text-sm font-medium text-primary"
    >
      <ArrowLeft className="h-4 w-4 rtl:rotate-180" strokeWidth={1.8} aria-hidden />
      {t('feedback.inbox.back')}
    </Link>
  ) : null

  return (
    <div className="mx-auto flex min-h-0 w-full max-w-[1680px] flex-1 flex-col bg-background px-4 pt-4 md:px-8 md:pt-6">
      <header className={compact && selectedId !== null ? 'sr-only' : 'mb-4'}>
        <h1 ref={listHeading} tabIndex={-1} className="text-[1.7em] font-bold tracking-tight text-foreground">
          {t('feedback.inbox.title')}
        </h1>
        {listReady && <p className="text-sm text-muted-foreground">{t('feedback.inbox.total', { count: data.total })}</p>}
      </header>

      <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] gap-5 md:grid-cols-[clamp(18rem,30%,28rem)_minmax(0,1fr)]">
        <section
          ref={listPane}
          hidden={compact && selectedId !== null}
          aria-label={t('feedback.inbox.title')}
          className="min-w-0 overflow-y-auto overscroll-contain px-0.5 pb-8"
        >
          <div className="flex flex-col gap-3">
            <div role="group" aria-label={t('feedback.queue.overview')} className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-hairline bg-hairline">
              {INBOX_QUEUES.map((bucket) => (
                <button
                  key={bucket}
                  type="button"
                  aria-pressed={bucket === queue}
                  onClick={() => setFilter('queue', bucket === queue ? '' : bucket)}
                  className={cn(
                    'flex min-h-[44px] min-w-0 items-center justify-between gap-1 px-3 py-2 text-start text-xs font-medium text-foreground hover:bg-surface-tinted focus-visible:outline-offset-[-3px]',
                    bucket === queue ? 'bg-primary-soft text-primary' : 'bg-surface',
                  )}
                >
                  <span>{t(`feedback.queue.overviewLabels.${bucket}`)}</span>
                  <span className="shrink-0 text-sm font-semibold tabular-nums">
                    {data?.overview ? formatNumber.format(data.overview[bucket]) : '—'}
                  </span>
                </button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <label className="relative min-w-0 flex-1">
                <span className="sr-only">{t('feedback.inbox.filters.search')}</span>
                <Search
                  className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                  strokeWidth={1.8}
                  aria-hidden
                />
                <Input
                  type="search"
                  dir="auto"
                  value={q}
                  maxLength={SEARCH_MAX}
                  placeholder={t('feedback.inbox.filters.search')}
                  onChange={(event) => setFilter('q', event.target.value, true)}
                  className="px-9"
                />
              </label>
              {compact && (
                <FilterSheet
                  title={t('feedback.inbox.filters.title')}
                  triggerLabel={t('feedback.inbox.filters.button')}
                  activeCount={sheetFilterCount}
                  footer={clearButton}
                >
                  {filterControls}
                </FilterSheet>
              )}
            </div>
            {!compact && (
              <div className="flex flex-col gap-2 rounded-2xl border border-hairline bg-surface p-3">
                {filterControls}
                {clearButton && <div className="flex justify-end">{clearButton}</div>}
              </div>
            )}

            {listQuery.isError && listReady && (
              <div role="status" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
                {t('feedback.queue.refreshFailed')}
                <Button type="button" variant="link" size="sm" onClick={() => void listQuery.refetch()}>{t('feedback.queue.retry')}</Button>
              </div>
            )}
            {listQuery.isError && !data ? (
              <EmptyState
                icon={Inbox}
                message={t('feedback.inbox.loadError')}
                actionLabel={t('feedback.queue.retry')}
                onAction={() => void listQuery.refetch()}
                className="py-12"
              />
            ) : !listReady || (lastPage !== null && page > lastPage) ? (
              <div className="flex flex-col gap-2" aria-busy="true">
                {[1, 2, 3].map((i) => <Skeleton key={i} className="h-24 w-full rounded-xl" />)}
              </div>
            ) : data.items.length === 0 ? (
              <EmptyState
                icon={Inbox}
                message={filtered ? t('feedback.inbox.emptyFiltered') : t('feedback.inbox.empty')}
                className="py-12"
              />
            ) : (
              <ul className="flex flex-col gap-2">
                {data.items.map((item) => (
                  <InboxRow
                    key={item.id}
                    item={item}
                    now={listQuery.dataUpdatedAt}
                    search={search}
                    selectedId={selectedId}
                    onOpen={() => { listPosition.current = { search, top: listPane.current?.scrollTop ?? 0, id: item.id } }}
                  />
                ))}
              </ul>
            )}
            {lastPage !== null && lastPage > 1 && page <= lastPage && (
              <nav aria-label={t('feedback.queue.pagination')} className="flex flex-wrap items-center justify-between gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => goToPage(page - 1)} disabled={page === 1}>
                  {t('feedback.queue.previous')}
                </Button>
                <span aria-live="polite" className="text-center text-xs tabular-nums text-muted-foreground">
                  {t('feedback.queue.page', { page: formatNumber.format(page), total: formatNumber.format(lastPage) })}
                </span>
                <Button type="button" variant="secondary" size="sm" onClick={() => goToPage(page + 1)} disabled={page === lastPage}>
                  {t('feedback.queue.next')}
                </Button>
              </nav>
            )}
          </div>
        </section>

        <div
          ref={detailPane}
          hidden={compact && selectedId === null}
          tabIndex={-1}
          role="region"
          aria-label={t('feedback.queue.detail')}
          className="min-w-0 overflow-y-auto overscroll-contain px-0.5 pb-8"
        >
          {selectedId === null ? (
            <EmptyState
              icon={MessageSquare}
              message={t('feedback.inbox.selectPrompt')}
              className="rounded-2xl border border-dashed border-hairline py-16"
            />
          ) : back}
          <FeedbackInboxDetailPane id={selectedId} search={search} />
        </div>
      </div>
    </div>
  )
}

function InboxRow({ item, selectedId, search, now, onOpen }: {
  item: FeedbackInboxItem
  selectedId: number | null
  search: string
  now: number
  onOpen: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const selected = item.id === selectedId
  const submitter = pickName(item.submitter_name, item.submitter_name_ar, i18n.language) ?? t('feedback.inbox.unknownUser')
  const wait = item.waiting_since ? now - Date.parse(item.waiting_since) : null
  const response = item.first_response_at ? Date.parse(item.first_response_at) - Date.parse(item.created_at) : null

  return (
    <li>
      <Link
        to={{ pathname: `/feedback-inbox/${item.id}`, search }}
        state={{ fromFeedbackList: selectedId === null }}
        onClick={onOpen}
        data-feedback-id={item.id}
        aria-current={selected ? 'page' : undefined}
        className={cn(
          'flex flex-col gap-1.5 rounded-xl border px-3.5 py-3 text-start transition-colors hover:bg-surface-tinted focus-visible:outline-offset-[-3px]',
          selected ? 'border-primary bg-primary-soft' : 'border-hairline bg-surface',
        )}
      >
        <span className="flex min-w-0 items-center gap-2 text-xs">
          {item.unread && <span className="h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden />}
          {item.unread && <span className="sr-only">{t('feedback.inbox.unread')}</span>}
          <bdi dir="ltr" className="font-mono font-semibold tabular-nums text-foreground">{item.ref}</bdi>
          <span className="min-w-0 truncate text-muted-foreground">{t(`feedback.kind.${item.kind}`)}</span>
          <time dateTime={item.activity_at} className="ms-auto shrink-0 tabular-nums text-muted-foreground">
            {formatShort(item.activity_at, i18n.language)}
          </time>
        </span>
        <span dir="auto" className={cn('line-clamp-2 text-sm text-foreground [overflow-wrap:anywhere]', item.unread && 'font-semibold')}>
          {item.summary}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge tone={STATUS_TONE[item.status]} className="whitespace-normal">{statusLabel(t, item.status, item.closure_reason)}</Badge>
          <Badge tone={PRIORITY_TONE[item.priority]}>{t(`feedback.priority.${item.priority}`)}</Badge>
          {item.stops_work && (
            <Badge tone="danger">
              <AlertTriangle className="h-3 w-3" strokeWidth={2} aria-hidden />
              {t('feedback.inbox.stopsWork')}
            </Badge>
          )}
          {item.confirmed_at && <Badge tone="active">{t('feedback.queue.confirmed')}</Badge>}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span>{t(`feedback.category.${item.category}`)}</span>
          <span aria-hidden>·</span>
          <bdi className="min-w-0 truncate">{submitter}</bdi>
          {wait !== null ? (
            <span className={cn('tabular-nums', wait >= OVERDUE_MS && 'font-medium text-warning')}>
              {t(wait >= OVERDUE_MS ? 'feedback.queue.overdueAge' : 'feedback.queue.waitingAge', { duration: formatElapsed(wait, i18n.language) })}
            </span>
          ) : response !== null && (
            <span className="tabular-nums">
              {t('feedback.queue.responseAge', { duration: formatElapsed(response, i18n.language) })}
            </span>
          )}
        </span>
      </Link>
    </li>
  )
}
