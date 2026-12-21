import { useCallback, useId, useMemo, useRef, type ReactNode } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useLocation, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, CalendarDays, Printer, X } from 'lucide-react'

import { api, ApiError, type LeaveListItem, type LeaveStatus } from '@/lib/api'
import { splitBilingual } from '@/lib/bilingualValue'
import { todayIso } from '@/lib/leaveDateMath'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { FilterSheet } from '@/components/ui/filter-sheet'
import { Input } from '@/components/ui/input'
import { SkeletonRow } from '@/components/ui/skeleton'
import { LeaveEmployeePicker } from './LeaveEmployeePicker'
import { LeaveRefreshNotice } from './LeaveRefreshNotice'
import { leaveEmployeeName } from './leaveEmployeeName'
import { StatusBadge } from './StatusBadge'
import { ReportView } from './report/ReportView'
import { classifyLeaveType } from './report/kinds'
import { useLeaveReportRows } from './report/useLeaveReport'

const ALL_STATUSES: LeaveStatus[] = ['Pending', 'Approved', 'Rejected', 'Cancelled', 'Completed']
const PAGE_SIZE = 50
const SEARCH_DELAY_MS = 300
const EMPTY_ROWS: LeaveListItem[] = []

type ListFilters = NonNullable<Parameters<typeof api.listLeaves>[0]>

interface Filters {
  employeeId: string | null
  statuses: LeaveStatus[]
  leaveType: string
  fromDate: string
  toDate: string
  q: string
}

const DEFAULT_FILTERS: Filters = {
  employeeId: null,
  statuses: [],
  leaveType: '',
  fromDate: '',
  toDate: '',
  q: '',
}

function useMobileFilters() {
  const [searchParams, setSearchParams] = useSearchParams()
  const { state } = useLocation()
  const statusParam = searchParams.get('status')
  const statuses = useMemo(() => {
    const requested = statusParam?.split(',') ?? []
    return ALL_STATUSES.filter((status) => requested.includes(status))
  }, [statusParam])
  const filters: Filters = {
    employeeId: searchParams.get('employee'),
    statuses,
    leaveType: searchParams.get('kind') ?? '',
    fromDate: searchParams.get('from') ?? '',
    toDate: searchParams.get('to') ?? '',
    q: searchParams.get('q') ?? '',
  }
  const setFilters = useCallback((next: Filters) => {
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev)
      if (next === DEFAULT_FILTERS) {
        for (const key of ['on', 'end_from', 'end_to']) params.delete(key)
      }
      const values = {
        employee: next.employeeId ?? '',
        status: next.statuses.join(','),
        kind: next.leaveType,
        from: next.fromDate,
        to: next.toDate,
        q: next.q,
      }
      for (const [key, value] of Object.entries(values)) {
        if (value) params.set(key, value)
        else params.delete(key)
      }
      return params
    }, { replace: true, state })
  }, [setSearchParams, state])
  const params: ListFilters = {
    employee_id: filters.employeeId ?? undefined,
    status: statuses.length === 1 ? statuses[0] : undefined,
    leave_type: filters.leaveType || undefined,
    from_date: filters.fromDate || undefined,
    to_date: filters.toDate || undefined,
    // Dashboard overlap and ending windows are independent of start-date filters.
    on_date: searchParams.get('on') || undefined,
    end_from: searchParams.get('end_from') || undefined,
    end_to: searchParams.get('end_to') || undefined,
    q: filters.q.trim() || undefined,
  }
  return { filters, setFilters, params }
}

function MobileLeaveFilters({ filters, onChange }: {
  filters: Filters
  onChange: (filters: Filters) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const hasFilters = !!(filters.employeeId || filters.statuses.length || filters.leaveType || filters.fromDate || filters.toDate || filters.q)
  function toggleStatus(status: LeaveStatus): void {
    const statuses = filters.statuses.includes(status)
      ? filters.statuses.filter((s) => s !== status)
      : [...filters.statuses, status]
    onChange({ ...filters, statuses })
  }

  return (
    <div className="flex flex-col gap-4" data-testid="leaves-filter-bar">
      <div className="[&_>*]:w-full">
        <LeaveEmployeePicker
          selectedId={filters.employeeId}
          onSelect={(id) => onChange({ ...filters, employeeId: id })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5" data-testid="status-filter">
        {ALL_STATUSES.map((status) => {
          const active = filters.statuses.includes(status)
          return (
            <button
              key={status}
              type="button"
              onClick={() => toggleStatus(status)}
              aria-pressed={active}
              className={cn(
                'inline-flex min-h-[44px] items-center rounded-full px-3 py-1.5 text-[0.78em] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background',
                active
                  ? 'bg-primary-soft font-semibold text-primary'
                  : 'bg-surface-tinted text-muted-foreground hover:bg-border hover:text-foreground',
              )}
            >
              {t(`leaves.status.${status}`)}
            </button>
          )
        })}
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] items-center gap-2">
        <input
          type="date"
          aria-label={t('leaves.filters.from')}
          value={filters.fromDate}
          onChange={(e) => onChange({ ...filters, fromDate: e.target.value })}
          className="h-11 w-full min-w-0 rounded-full border border-hairline bg-surface px-3 font-mono text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        <input
          type="date"
          aria-label={t('leaves.filters.to')}
          value={filters.toDate}
          onChange={(e) => onChange({ ...filters, toDate: e.target.value })}
          className="h-11 w-full min-w-0 rounded-full border border-hairline bg-surface px-3 font-mono text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
      {hasFilters && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onChange(DEFAULT_FILTERS)}
          className="h-11 w-full gap-1 rounded-full text-[0.78em] text-muted-foreground"
        >
          <X className="h-3.5 w-3.5" />
          {t('leaves.filters.clear')}
        </Button>
      )}
    </div>
  )
}

function MobileLeaveList({ rows, onRowClick, children }: {
  rows: LeaveListItem[]
  onRowClick: (id: number, previewButton: HTMLButtonElement) => void
  children: ReactNode
}): React.JSX.Element {
  const parentRef = useRef<HTMLDivElement>(null)
  const getItemKey = useCallback((index: number) => rows[index].id, [rows])
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    getItemKey,
    // Initial card size; measureElement reconciles wrapping.
    estimateSize: () => 136,
    overscan: 6,
  })

  return (
    <div ref={parentRef} className="h-full overflow-auto pb-24">
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((item) => (
          <div
            key={item.key}
            ref={virtualizer.measureElement}
            data-index={item.index}
            style={{
              position: 'absolute',
              top: 0,
              insetInlineStart: 0,
              width: '100%',
              transform: `translateY(${item.start}px)`,
              paddingBottom: 8,
            }}
          >
            <LeaveMobileCard row={rows[item.index]} onRowClick={onRowClick} />
          </div>
        ))}
      </div>
      {children}
    </div>
  )
}

function LeaveMobileCard({ row, onRowClick }: {
  row: LeaveListItem
  onRowClick: (id: number, previewButton: HTMLButtonElement) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  return (
    <button
      type="button"
      onClick={(event) => onRowClick(row.id, event.currentTarget)}
      className="flex w-full flex-col gap-2 rounded-2xl border border-hairline bg-surface p-3.5 text-start transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[0.78em] text-muted-foreground">#{row.id}</span>
        <StatusBadge status={row.status} leaveType={row.leave_type} endDate={row.end_date} hasCertificate={row.has_certificate} />
      </div>
      <div className="flex min-w-0 flex-col">
        <span className="wrap-anywhere text-[0.85em] font-medium text-foreground" dir="auto">
          {leaveEmployeeName(row, i18n.language)}
        </span>
        <span className="truncate font-mono text-[0.72em] text-muted-foreground">
          {row.employee_id}
        </span>
      </div>
      <span className="text-[0.85em] text-foreground">
        {t(`leaves.type.${row.leave_type}`, {
          defaultValue: splitBilingual(row.leave_type, i18n.language),
        })}
      </span>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[0.78em] text-muted-foreground">
        <span>{row.start_date}</span>
        <span aria-hidden="true" className="rtl:rotate-180">→</span>
        <span>{row.end_date}</span>
        <span className="ms-auto font-sans text-[0.95em] font-medium text-foreground">
          {row.days} {t('leaves.columns.days')}
        </span>
      </div>
    </button>
  )
}

export function MobileLeaveRecords({ onRowClick, onShowReport }: {
  onRowClick: (id: number, previewButton: HTMLButtonElement) => void
  onShowReport: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { filters, setFilters, params } = useMobileFilters()
  const { statuses } = filters
  const q = useDebouncedValue(params.q, SEARCH_DELAY_MS)
  const searchPending = q !== params.q
  const requestParams = { ...params, q, limit: PAGE_SIZE }
  const list = useInfiniteQuery({
    queryKey: ['leaves-list', 'mobile', requestParams],
    enabled: !searchPending,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => api.listLeaves({ ...requestParams, offset: pageParam || undefined }, signal),
    getNextPageParam: (page) => {
      const next = page.offset + page.items.length
      return page.items.length > 0 && next < page.total ? next : undefined
    },
  })

  // The server accepts one status. For a union, scan the same ordered pages
  // without a status predicate and only display matches from the pages loaded.
  const multiStatus = statuses.length > 1
  const pages = list.data?.pages
  const rows = useMemo(() => {
    if (!pages) return EMPTY_ROWS
    if (pages.length === 1 && !multiStatus) return pages[0].items
    const visible: LeaveListItem[] = []
    const seen = new Set<number>()
    for (const { items } of pages) {
      for (const row of items) {
        if ((multiStatus && !statuses.includes(row.status as LeaveStatus)) || seen.has(row.id)) continue
        seen.add(row.id)
        visible.push(row)
      }
    }
    return visible
  }, [pages, multiStatus, statuses])
  const lastPage = pages?.at(-1)
  const total = lastPage?.total ?? 0
  const scanned = lastPage ? lastPage.offset + lastPage.items.length : 0
  const dashboardScope = !!(params.on_date || params.end_from || params.end_to)
  const activeFilterCount = [
    !!filters.employeeId,
    statuses.length > 0,
    !!filters.leaveType,
    !!filters.fromDate || !!filters.toDate,
    dashboardScope,
  ].filter(Boolean).length
  const unavailable = list.error instanceof ApiError && [401, 403].includes(list.error.status)
  const hasPageError = list.isFetchNextPageError && !unavailable
  const filterScopeId = useId()

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2" data-print-hide>
        <Input
          type="search"
          aria-label={t('leaves.filters.search')}
          placeholder={t('leaves.filters.search')}
          value={filters.q}
          onChange={(e) => setFilters({ ...filters, q: e.target.value })}
          className="h-11 min-w-0 grow basis-44 rounded-md border-input bg-surface text-base"
        />
        <FilterSheet
          title={t('leaves.filters.title')}
          triggerLabel={t('leaves.filters.button')}
          activeCount={activeFilterCount}
        >
          <MobileLeaveFilters filters={filters} onChange={setFilters} />
        </FilterSheet>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-[44px] shrink-0"
          aria-label={t('leaves.report.view_report')}
          title={t('leaves.report.view_report')}
          onClick={onShowReport}
        >
          <Printer aria-hidden className="size-4" />
        </Button>
      </div>
      <div className="-mb-1 px-1" data-print-hide>
        <span id={filterScopeId} role="status" className="text-xs tabular-nums text-muted-foreground">
          {list.isPending ? t('common.loading') : !list.isError || hasPageError ? (
            multiStatus
              ? t('leaves.matchedProgress', { matched: rows.length, scanned, total })
              : <bdi dir="ltr">{rows.length} / {total}</bdi>
          ) : null}
        </span>
        {dashboardScope && <button type="button" className="ms-2 text-[0.72em] text-primary underline" onClick={() => setFilters(DEFAULT_FILTERS)}>{t('dashboard.widgets.workspace.clearFilters')}</button>}
      </div>
      <div className="flex-1 overflow-hidden" data-print-hide aria-busy={searchPending || list.isFetching}>
        {list.isPending ? (
          <div className="flex flex-col overflow-hidden rounded-2xl border border-hairline bg-surface">
            {Array.from({ length: 6 }).map((_, i) => <SkeletonRow key={i} cols={7} />)}
          </div>
        ) : list.isError && !hasPageError ? (
          <div role="alert" className="h-full overflow-auto rounded-md border border-hairline bg-surface px-4">
            <EmptyState message={t('common.loadError')} actionLabel={t('common.retry')} onAction={() => void list.refetch()} />
          </div>
        ) : rows.length === 0 && !list.hasNextPage && !hasPageError ? (
          <div className="flex h-full items-center justify-center rounded-2xl border border-hairline bg-surface">
            <EmptyState icon={CalendarDays} message={activeFilterCount > 0 || q ? t('leaves.empty') : t('leaves.emptyUnfiltered')} />
          </div>
        ) : (
          <MobileLeaveList rows={rows} onRowClick={onRowClick}>
            {(list.hasNextPage || hasPageError) && (
              <div className="flex flex-col items-start gap-2 py-2">
                {hasPageError && <p role="alert" className="text-sm text-muted-foreground">{t('common.loadError')}</p>}
                <Button
                  type="button"
                  variant="secondary"
                  className="min-h-11 w-full"
                  aria-describedby={filterScopeId}
                  disabled={list.isFetching || searchPending}
                  onClick={() => void list.fetchNextPage({ cancelRefetch: false })}
                >
                  {list.isFetchingNextPage ? t('common.loading') : hasPageError ? t('common.retry') : t('leaves.loadMore')}
                </Button>
              </div>
            )}
          </MobileLeaveList>
        )}
      </div>
    </>
  )
}

/** A printable report needs the entire scope, never just the cached list pages. */
export function MobileLeavePrintReport({ onBack }: { onBack: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const { filters, params } = useMobileFilters()
  // Report controls own employee, status and kind. Free text only searches
  // the register; silently applying it here would mislabel printed totals.
  const report = useLeaveReportRows({
    from_date: params.from_date, to_date: params.to_date,
    on_date: params.on_date, end_from: params.end_from, end_to: params.end_to,
  })
  return (
    <div className="h-full overflow-auto pb-24 print:pb-0">
      <Button type="button" variant="ghost" className="mb-3 min-h-11" onClick={onBack} data-print-hide>
        <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />
        {t('leaves.tabs.records')}
      </Button>
      {report.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">{t('common.loading')}</p>
      ) : report.data === undefined ? (
        <div role="alert">
          <EmptyState message={t('common.loadError')} actionLabel={t('common.retry')} onAction={() => void report.refetch()} />
        </div>
      ) : (
        <>
          {report.refreshFailed && <div data-print-hide><LeaveRefreshNotice retry={() => void report.refetch()} /></div>}
          <ReportView
            all={report.data}
            today={todayIso()}
            seed={{
              kinds: filters.leaveType ? [classifyLeaveType(filters.leaveType)] : [],
              statuses: filters.statuses, employeeId: filters.employeeId, month: null,
            }}
          />
        </>
      )}
    </div>
  )
}
