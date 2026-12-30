/**
 * ExpiryPage — filterable list of Emirates ID, passport and training
 * certificate expiry across active employees. Gated on `expiry.view`.
 *
 * Filters:
 *  - type: all / uae_id / passport / training
 *  - window: ≤30d / ≤90d / expired-only / all (3650d)
 *  - search: client-side name/id filter
 *
 * Row click → /employees/:id, or the course for a training certificate
 */

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { AlertOctagon, AlertTriangle, CalendarClock, Clock } from 'lucide-react'

import { api, type ExpiryItem } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { hasResult } from '@/lib/queryFailure'
import { cn } from '@/lib/utils'
import { courseName, TRAINING_VIEW_CAP, trainingHref } from '@/lib/training'
import { useCapabilities } from '@/lib/useCapabilities'
import { BulkRenewal } from './BulkRenewal'
import { ExpiryBoard } from './ExpiryBoard'

// ─── types ───────────────────────────────────────────────────────────────────

type DocTypeFilter = 'all' | 'uae_id' | 'passport' | 'training'

/** Maps the UI window key to the `within` query arg and whether to apply a
 * client-side "expired only" filter. */
interface WindowOption {
  key: string
  within: number
  expiredOnly: boolean
}

const WINDOW_OPTIONS: WindowOption[] = [
  { key: 'window30', within: 30, expiredOnly: false },
  { key: 'window90', within: 90, expiredOnly: false },
  { key: 'windowExpired', within: 3650, expiredOnly: true },
  { key: 'windowAll', within: 3650, expiredOnly: false },
]

// ─── urgency helpers ──────────────────────────────────────────────────────────

interface UrgencyConfig {
  icon: React.ComponentType<{ className?: string }>
  colorClass: string
}

const URGENCY_CONFIG: Record<ExpiryItem['bucket'], UrgencyConfig> = {
  expired: { icon: AlertOctagon, colorClass: 'text-destructive-text' },
  critical: { icon: AlertTriangle, colorClass: 'text-warning' },
  soon: { icon: Clock, colorClass: 'text-muted-foreground' },
}

// ─── row ─────────────────────────────────────────────────────────────────────

interface ExpiryRowProps {
  item: ExpiryItem
  language: string
  onClick: () => void
}

function ExpiryRow({ item, language, onClick }: ExpiryRowProps): React.JSX.Element {
  const { t } = useTranslation()
  const { icon: Icon, colorClass } = URGENCY_CONFIG[item.bucket]
  const days = Math.abs(item.days_remaining)
  const urgencyLabel = t(`expiry.urgency.${item.bucket}`, { days })

  return (
    <button
      type="button"
      onClick={onClick}
      className="grid min-h-11 w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-3 text-start transition-colors hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4 md:grid-cols-[auto_minmax(0,1fr)_9rem_8rem_10rem] md:py-2"
    >
      <Icon className={cn('row-span-2 size-4 md:row-span-1', colorClass)} aria-hidden />
      <span className="min-w-0">
        <bdi className="block truncate text-sm font-semibold">{pickEmployeeName(item, language)}</bdi>
        <bdi dir="ltr" className="block w-fit font-mono text-xs text-muted-foreground">{item.employee_id}</bdi>
      </span>
      <span className="col-start-2 row-start-2 text-xs text-muted-foreground md:col-auto md:row-auto md:text-sm">
        {t(`expiry.docType.${item.doc_type}`)}{item.course_name && <> · <bdi>{courseName(t, item.course_name)}</bdi></>}
      </span>
      <time
        dateTime={item.expiry_date}
        dir="ltr"
        className="col-start-3 row-start-2 justify-self-end font-mono text-xs tabular-nums md:col-auto md:row-auto"
      >
        {item.expiry_date}
      </time>
      <span className={cn('col-start-3 row-start-1 text-end text-xs font-semibold tabular-nums md:col-auto md:row-auto md:text-sm', colorClass)}>
        {urgencyLabel}
      </span>
    </button>
  )
}

// ─── page ─────────────────────────────────────────────────────────────────────

export function ExpiryPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { has } = useCapabilities()
  const [searchParams, setSearchParams] = useSearchParams()
  const view = searchParams.get('view') === 'board' ? 'board' : 'list'

  const [docType, setDocType] = useState<DocTypeFilter>('all')
  const [windowKey, setWindowKey] = useState('window90')
  const [search, setSearch] = useState('')

  const windowOption = WINDOW_OPTIONS.find((o) => o.key === windowKey) ?? WINDOW_OPTIONS[1]!

  function setView(next: 'list' | 'board'): void {
    const params = new URLSearchParams(searchParams)
    if (next === 'board') params.set('view', 'board')
    else params.delete('view')
    setSearchParams(params, { replace: true })
  }

  const query = useQuery({
    queryKey: ['expiry', windowOption.within, docType],
    queryFn: () => api.getExpiry(windowOption.within, docType),
    enabled: view === 'list',
  })

  const rows = useMemo(() => {
    let items = query.data ?? []
    // Client-side "expired only" for the windowExpired option
    if (windowOption.expiredOnly) {
      items = items.filter((i) => i.days_remaining < 0)
    }
    // Client-side search filter
    if (search.trim()) {
      const q = search.trim().toLowerCase()
      items = items.filter(
        (i) =>
          i.name_en.toLowerCase().includes(q) ||
          (i.name_ar?.toLowerCase().includes(q) ?? false) ||
          i.employee_id.toLowerCase().includes(q),
      )
    }
    return items
  }, [query.data, windowOption.expiredOnly, search])

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1180px] flex-1 px-3 pb-10 pt-3 sm:px-6 sm:pt-6 md:px-8">
        {/* ───── Header ───── */}
        <header className="mb-3 flex flex-wrap items-center justify-between gap-3 sm:mb-5">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-foreground rtl:tracking-normal sm:text-[1.7em]">
              {t(view === 'board' ? 'expiry.board.title' : 'expiry.title')}
            </h1>
            <div className="mt-0.5 text-[0.8em] text-muted-foreground sm:mt-1 sm:text-[0.86em]">
              {t(view === 'board' ? 'expiry.board.subtitle' : 'expiry.subtitle')}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="tablist"
              aria-label={t('expiry.board.viewLabel')}
              className="inline-flex rounded-md border border-hairline bg-surface p-0.5"
            >
              {(['board', 'list'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={view === mode}
                  data-testid={`expiry-view-${mode}`}
                  onClick={() => setView(mode)}
                  className={cn(
                    'min-h-8 rounded px-3 py-1.5 text-sm font-semibold transition-colors pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring',
                    view === mode
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t(mode === 'board' ? 'expiry.board.viewBoard' : 'expiry.board.viewList')}
                </button>
              ))}
            </div>
            {view === 'list' && has('expiry.view') && has('employees.edit') && has('employees.vault.manage') && has('documents.scan') && (
              <BulkRenewal />
            )}
          </div>
        </header>

        {/* ───── Filter bar ───── */}
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {/* Search */}
          <Input
            type="search"
            aria-label={t('expiry.filters.searchPlaceholder')}
            placeholder={t('expiry.filters.searchPlaceholder')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="h-11 min-w-0 basis-full bg-surface text-base sm:h-9 sm:min-w-44 sm:flex-1 sm:text-sm"
          />

          {/* Document type */}
          {view === 'list' && (
            <Select value={docType} onValueChange={(v) => setDocType(v as DocTypeFilter)}>
              <SelectTrigger
                aria-label={t('expiry.filters.type')}
                className="min-w-36 flex-1 sm:w-44 sm:flex-none"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('expiry.filters.typeAll')}</SelectItem>
                <SelectItem value="uae_id">{t('expiry.filters.typeUaeId')}</SelectItem>
                <SelectItem value="passport">{t('expiry.filters.typePassport')}</SelectItem>
                {has(TRAINING_VIEW_CAP) && <SelectItem value="training">{t('expiry.filters.typeTraining')}</SelectItem>}
              </SelectContent>
            </Select>
          )}

          {/* Window */}
          <Select value={windowKey} onValueChange={setWindowKey}>
            <SelectTrigger
              aria-label={t('expiry.filters.window')}
              className="h-auto min-h-9 min-w-56 flex-1 py-2 text-start sm:w-64 sm:flex-none"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {WINDOW_OPTIONS.map((o) => (
                <SelectItem key={o.key} value={o.key}>
                  {t(`expiry.filters.${o.key}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Result count */}
          {view === 'list' && hasResult(query) && (
            <span role="status" className="ms-auto px-1 text-sm tabular-nums text-muted-foreground">
              {t('expiry.filters.results', { total: rows.length })}
            </span>
          )}
        </div>

        {view === 'board' ? (
          <ExpiryBoard
            within={windowOption.within}
            expiredOnly={windowOption.expiredOnly}
            search={search}
          />
        ) : (
          <>
            {query.isError && hasResult(query) && (
              <DashboardAlert className="mb-3" message={t('common.refreshFailed')} onRetry={query.refetch} />
            )}

            {/* ───── List ───── */}
            <div className="overflow-hidden rounded-lg border border-hairline bg-surface">
              {query.isPending ? (
                <div className="flex flex-col">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="flex items-center gap-3 px-4 py-3">
                      <Skeleton className="h-4 w-4 rounded-full" />
                      <div className="flex-1 space-y-1.5">
                        <Skeleton className="h-3 w-1/3" />
                        <Skeleton className="h-2.5 w-1/5" />
                      </div>
                      <Skeleton className="h-5 w-20" />
                      <Skeleton className="h-3 w-24" />
                    </div>
                  ))}
                </div>
              ) : !hasResult(query) ? (
                <EmptyState
                  icon={CalendarClock}
                  message={t('common.loadError')}
                  actionLabel={t('common.retry')}
                  onAction={() => void query.refetch()}
                />
              ) : rows.length === 0 ? (
                <EmptyState icon={CalendarClock} message={t('expiry.empty')} />
              ) : (
                <div className="divide-y divide-hairline">
                  {rows.map((item) => (
                    <ExpiryRow
                      key={`${item.employee_id}-${item.doc_type}-${item.course_id ?? ''}`}
                      item={item}
                      language={i18n.language}
                      onClick={() => navigate(item.course_id != null ? trainingHref(item) : `/employees/${encodeURIComponent(item.employee_id)}`)}
                    />
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
