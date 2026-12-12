import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WIDGET_SUPPORT } from '@/components/dashboard/WidgetFrame'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'

export const INLINE_LINK = 'rounded-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
export const RECORD_ROW = `flex min-h-11 min-w-0 items-center gap-3 rounded-md py-2 ${WIDGET_SUPPORT} hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`
export const BIG_NUMBER = 'text-[1.5em] font-semibold leading-tight text-foreground tabular-nums'

export function WidgetFeedback({ pending, retry }: { pending?: boolean; retry: () => unknown }): React.JSX.Element {
  const { t } = useTranslation()
  return pending ? (
    <div role="status" aria-label={t('common.loading')} className="flex min-h-0 flex-1 flex-col gap-2 motion-safe:animate-pulse">
      <div className="h-8 w-16 rounded bg-surface-tinted" />
      <div className="h-3 w-3/4 rounded bg-surface-tinted" />
    </div>
  ) : (
    <DashboardAlert compact message={t('common.loadError')} onRetry={retry} />
  )
}

export function MoreRecords({ count, to, labelKey }: { count: number; to: string; labelKey: string }): React.JSX.Element | null {
  const { t } = useTranslation()
  return count > 0 ? <Link to={to} className={`${INLINE_LINK} ${WIDGET_SUPPORT} inline-flex min-h-11 shrink-0 items-center font-medium text-primary-text sm:min-h-8`}>{t(labelKey, { count })}</Link> : null
}

