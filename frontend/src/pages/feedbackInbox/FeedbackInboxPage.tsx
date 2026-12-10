/**
 * Feedback inbox — the owner's queue of Feedback submissions
 * (`/feedback-inbox`, `/feedback-inbox/:id`), gated by FEEDBACK_MANAGE_CAP in
 * App.tsx. Unread first, then newest activity (server order).
 *
 * Desktop: the list and the selected submission side by side. Phone: the list,
 * or the selected submission as its own page with a way back; the filters move
 * into a bottom sheet beside the search field.
 */
import { useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'
import { AlertTriangle, Inbox, MessageSquare, Search } from 'lucide-react'

import {
  FEEDBACK_KINDS,
  FEEDBACK_STATUSES,
  feedbackApi,
  type FeedbackInboxFilters,
  type FeedbackKind,
  type FeedbackStatus,
} from '@/lib/feedback'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { EmptyState } from '@/components/ui/empty-state'
import { FilterSheet } from '@/components/ui/filter-sheet'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Skeleton } from '@/components/ui/skeleton'

import { FeedbackInboxDetail } from './FeedbackInboxDetail'
import { INBOX_LIST_KEY, STATUS_TONE, formatShort, inboxStatusText, pickName, statusLabel } from './inboxModel'

const SELECT = cn(NATIVE_SELECT, 'w-full pointer-coarse:min-h-[44px]')

export function FeedbackInboxPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { id: idParam } = useParams()
  const selectedId = idParam !== undefined && /^\d+$/.test(idParam) ? Number(idParam) : null
  const isMobile = useIsMobile()

  const [status, setStatus] = useState<FeedbackStatus | ''>('')
  const [kind, setKind] = useState<FeedbackKind | ''>('')
  const [unread, setUnread] = useState(false)
  const [q, setQ] = useState('')
  const [route, setRoute] = useState('')
  const debouncedQ = useDebouncedValue(q.trim(), 300)
  const debouncedRoute = useDebouncedValue(route.trim(), 300)
  const filters: FeedbackInboxFilters = {
    status: status || undefined,
    kind: kind || undefined,
    unread: unread || undefined,
    q: debouncedQ || undefined,
    route_pattern: debouncedRoute || undefined,
  }
  const listQuery = useQuery({
    queryKey: [...INBOX_LIST_KEY, filters],
    queryFn: () => feedbackApi.listInbox(filters),
    placeholderData: keepPreviousData,
  })
  const sheetFilterCount = (status ? 1 : 0) + (kind ? 1 : 0) + (unread ? 1 : 0) + (route.trim() ? 1 : 0)
  const filtered = sheetFilterCount > 0 || q.trim() !== ''
  const clearFilters = (): void => {
    setStatus('')
    setKind('')
    setUnread(false)
    setQ('')
    setRoute('')
  }
  const items = listQuery.data?.items ?? []

  const filterControls = (
    <div className="grid grid-cols-2 gap-2">
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.filters.status')}
        <select
          className={SELECT}
          value={status}
          onChange={(event) => setStatus(FEEDBACK_STATUSES.find((s) => s === event.target.value) ?? '')}
        >
          <option value="">{t('feedback.inbox.filters.allStatuses')}</option>
          {FEEDBACK_STATUSES.map((value) => (
            <option key={value} value={value}>
              {inboxStatusText(t, value)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.filters.kind')}
        <select
          className={SELECT}
          value={kind}
          onChange={(event) => setKind(FEEDBACK_KINDS.find((k) => k === event.target.value) ?? '')}
        >
          <option value="">{t('feedback.inbox.filters.allKinds')}</option>
          {FEEDBACK_KINDS.map((value) => (
            <option key={value} value={value}>
              {t(`feedback.kind.${value}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="col-span-2 flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground">
        {t('feedback.inbox.filters.route')}
        <Input
          dir="ltr"
          value={route}
          placeholder="/books/:id"
          onChange={(event) => setRoute(event.target.value)}
          className="font-mono"
        />
      </label>
      <label className="col-span-2 inline-flex items-center gap-2 text-sm text-foreground pointer-coarse:min-h-[44px]">
        <input
          type="checkbox"
          className="h-4 w-4 accent-primary"
          checked={unread}
          onChange={(event) => setUnread(event.target.checked)}
        />
        {t('feedback.inbox.filters.unread')}
      </label>
    </div>
  )
  const clearButton = filtered ? (
    <button
      type="button"
      onClick={clearFilters}
      className="text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm pointer-coarse:min-h-[44px]"
    >
      {t('feedback.inbox.filters.clear')}
    </button>
  ) : null

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1180px] flex-1 px-4 pb-10 pt-4 md:px-8 md:pt-6">
        <header className={cn('mb-5', selectedId !== null && 'max-md:hidden')}>
          <div className="text-[0.75em] font-medium uppercase tracking-[0.18em] text-muted-foreground rtl:normal-case rtl:tracking-normal">
            {t('feedback.inbox.eyebrow')}
          </div>
          <h1 className="mt-1 text-[1.7em] font-bold tracking-tight text-foreground">{t('feedback.inbox.title')}</h1>
          {listQuery.data && (
            <p className="mt-1 text-[0.86em] text-muted-foreground">
              {t('feedback.inbox.total', { count: listQuery.data.total })}
            </p>
          )}
        </header>

        <div className="grid gap-5 md:grid-cols-[minmax(0,23rem)_minmax(0,1fr)] md:items-start">
          <section
            aria-label={t('feedback.inbox.title')}
            className={cn('flex min-w-0 flex-col gap-3', selectedId !== null && 'max-md:hidden')}
          >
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
                  placeholder={t('feedback.inbox.filters.search')}
                  onChange={(event) => setQ(event.target.value)}
                  className="ps-9"
                />
              </label>
              {isMobile && (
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
            {!isMobile && (
              <div className="flex flex-col gap-2 rounded-2xl border border-hairline bg-surface p-3">
                {filterControls}
                {clearButton && <div className="flex justify-end">{clearButton}</div>}
              </div>
            )}

            {listQuery.isPending ? (
              <div className="flex flex-col gap-2">
                {[1, 2, 3].map((i) => (
                  <Skeleton key={i} className="h-24 w-full rounded-xl" />
                ))}
              </div>
            ) : listQuery.isError ? (
              <EmptyState icon={Inbox} message={t('feedback.inbox.loadError')} className="py-12" />
            ) : items.length === 0 ? (
              <EmptyState
                icon={Inbox}
                message={filtered ? t('feedback.inbox.emptyFiltered') : t('feedback.inbox.empty')}
                className="py-12"
              />
            ) : (
              <ul className="flex flex-col gap-2">
                {items.map((item) => {
                  const selected = item.id === selectedId
                  const submitter =
                    pickName(item.submitter_name, item.submitter_name_ar, i18n.language) ??
                    t('feedback.inbox.unknownUser')
                  return (
                    <li key={item.id}>
                      <Link
                        to={`/feedback-inbox/${item.id}`}
                        aria-current={selected ? 'page' : undefined}
                        className={cn(
                          'flex flex-col gap-1.5 rounded-xl border px-3.5 py-3 text-start transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                          selected ? 'border-primary bg-primary-soft' : 'border-hairline bg-surface',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2 text-xs">
                          {item.unread && (
                            <span className="h-2 w-2 shrink-0 rounded-full bg-primary" aria-hidden />
                          )}
                          {item.unread && <span className="sr-only">{t('feedback.inbox.unread')}</span>}
                          <bdi dir="ltr" className="font-mono font-semibold tabular-nums text-foreground">
                            {item.ref}
                          </bdi>
                          <span className="min-w-0 truncate text-muted-foreground">
                            {t(`feedback.kind.${item.kind}`)}
                          </span>
                          <time dateTime={item.activity_at} className="ms-auto shrink-0 tabular-nums text-muted-foreground">
                            {formatShort(item.activity_at, i18n.language)}
                          </time>
                        </span>
                        <span
                          dir="auto"
                          className={cn(
                            'line-clamp-2 text-sm text-foreground [overflow-wrap:anywhere]',
                            item.unread && 'font-semibold',
                          )}
                        >
                          {item.summary}
                        </span>
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <Badge tone={STATUS_TONE[item.status]} className="whitespace-normal">
                            {statusLabel(t, item.status, item.closure_reason)}
                          </Badge>
                          {item.stops_work && (
                            <Badge tone="danger">
                              <AlertTriangle className="h-3 w-3" strokeWidth={2} aria-hidden />
                              {t('feedback.inbox.stopsWork')}
                            </Badge>
                          )}
                          <bdi className="min-w-0 truncate text-xs text-muted-foreground">{submitter}</bdi>
                        </span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <div className={cn('min-w-0', selectedId === null && 'max-md:hidden')}>
            {selectedId === null ? (
              <EmptyState
                icon={MessageSquare}
                message={t('feedback.inbox.selectPrompt')}
                className="rounded-2xl border border-dashed border-hairline py-16"
              />
            ) : (
              <FeedbackInboxDetail key={selectedId} id={selectedId} />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
