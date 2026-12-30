import { useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { ChevronRight } from 'lucide-react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { hasResult, type QueryResult } from '@/lib/queryFailure'
import { DashboardRuntimeContext } from '@/pages/dashboard/widgets/dashboardWidgetContext'
import { DashboardAlert } from './DashboardAlert'

export const WIDGET_SUPPORT = 'text-[0.8125em] leading-snug'

export function WidgetEmpty({ message, to, action }: { message: string; to?: string; action: string }): React.JSX.Element {
  return (
    <div className={`${WIDGET_SUPPORT} flex shrink-0 flex-wrap items-center justify-between gap-x-3 text-muted-foreground`}>
      <p>{message}</p>
      {to && <Link to={to} className="inline-flex min-h-11 items-center rounded-sm font-medium text-primary-text hover:underline sm:min-h-8 [@media(pointer:coarse)]:min-h-11">{action}</Link>}
    </div>
  )
}

export interface WidgetFrameProps {
  title: string
  count?: number
  viewAllTo?: string
  compact?: boolean
  /** What the widget shows: when a refresh failed, the frame says the content is the last loaded. */
  query?: QueryResult & { refetch: () => unknown }
  children: ReactNode
}

export function WidgetFrame({ title, count, viewAllTo, compact = false, query, children }: WidgetFrameProps): React.JSX.Element {
  const { t } = useTranslation()
  const editing = useContext(DashboardRuntimeContext)?.editing ?? false
  const viewAllLabel = t('dashboard.widgets.viewAll', { title })
  return (
    <section className={`@container/widget flex min-w-0 flex-col [overflow-wrap:anywhere] ${editing ? 'h-full min-h-0 overflow-hidden px-3 py-2' : 'px-3 py-2 sm:px-4 sm:py-3'}`} aria-label={title}>
      {!editing && <header className="flex min-h-9 items-center justify-between gap-1">
        <h3 className="min-w-0 text-[0.9375em] font-semibold leading-snug text-foreground">
          {title}
          {count != null && <bdi dir="ltr" className="ms-2 inline-block tabular-nums text-muted-foreground">{count}</bdi>}
        </h3>
        {viewAllTo && <TooltipProvider><Tooltip>
          <TooltipTrigger asChild>
            <Link to={viewAllTo} aria-label={viewAllLabel} className="-me-2 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-[0.8125em] font-medium text-primary-text hover:bg-surface-tinted sm:min-h-8 sm:min-w-8 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11">
              {!compact && <span className="hidden @[17rem]/widget:inline">{t('dashboard.viewAll')}</span>}
              <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
            </Link>
          </TooltipTrigger>
          {createPortal(<TooltipContent>{viewAllLabel}</TooltipContent>, document.body)}
        </Tooltip></TooltipProvider>}
      </header>}
      <div className={`flex min-w-0 flex-col ${editing ? 'min-h-0 flex-1 overflow-hidden' : ''}`}>
        {query?.isError && hasResult(query) && <DashboardAlert compact className="mb-1 shrink-0" message={t('common.refreshFailed')} onRetry={query.refetch} />}
        {children}
      </div>
    </section>
  )
}
