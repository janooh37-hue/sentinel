import { CircleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'

/**
 * A failed Dashboard read. Errors are tinted and marked so they never read as
 * an empty or quiet state; `compact` fits inside a widget cell.
 */
export function DashboardAlert({ message, onRetry, compact = false, className }: {
  message: string
  onRetry?: () => unknown
  compact?: boolean
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div
      role="alert"
      className={cn(
        'flex min-w-0 items-start gap-2 rounded-md border border-destructive/35 bg-destructive/10 text-foreground',
        compact ? 'px-2 py-1.5 text-[0.8125em] leading-snug' : 'px-3 py-2 text-sm',
        className,
      )}
    >
      <CircleAlert aria-hidden className={cn('shrink-0 text-destructive-text', compact ? 'mt-px size-3.5' : 'mt-0.5 size-4')} />
      <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {message}
        {onRetry && <>
          {' '}
          <button
            type="button"
            onClick={() => void onRetry()}
            className="inline-flex min-h-11 items-center rounded-sm font-semibold text-primary-text underline underline-offset-2 hover:no-underline sm:min-h-6 [@media(pointer:coarse)]:min-h-11"
          >
            {t('common.retry')}
          </button>
        </>}
      </p>
    </div>
  )
}
