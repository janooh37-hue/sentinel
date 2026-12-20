import { Ban, Check, Circle, Clock, CornerDownRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'
import type { CoverStatusKey } from './dutyCoverList'

const STATUS_STYLE: Record<CoverStatusKey, string> = {
  active: 'bg-success-soft text-success',
  endsToday: 'bg-warning-soft text-warning',
  scheduled: 'bg-info-soft text-info',
  endedState: 'bg-surface-tinted text-muted-foreground',
  returnedState: 'bg-surface-tinted text-muted-foreground',
  cancelledState: 'bg-surface-tinted text-muted-foreground',
}

const STATUS_LABEL_KEY: Record<CoverStatusKey, string> = {
  active: 'dutyLocations.cover.active',
  endsToday: 'dutyLocations.cover.manage.endsToday',
  scheduled: 'dutyLocations.cover.scheduled',
  endedState: 'dutyLocations.cover.manage.endedState',
  returnedState: 'dutyLocations.cover.manage.returnedState',
  cancelledState: 'dutyLocations.cover.manage.cancelledState',
}

function StatusGlyph({ status }: { status: CoverStatusKey }): React.JSX.Element {
  switch (status) {
    case 'active':
      return <span className="size-2 shrink-0 rounded-full bg-current" aria-hidden />
    case 'endsToday':
      return <Clock className="size-3.5 shrink-0" strokeWidth={1.9} aria-hidden />
    case 'scheduled':
      return <Circle className="size-3 shrink-0" strokeWidth={2.2} aria-hidden />
    case 'endedState':
      return <Check className="size-3.5 shrink-0" strokeWidth={2} aria-hidden />
    case 'returnedState':
      return <CornerDownRight className="size-3.5 shrink-0 rtl:-scale-x-100" strokeWidth={1.9} aria-hidden />
    case 'cancelledState':
      return <Ban className="size-3.5 shrink-0" strokeWidth={1.9} aria-hidden />
  }
}

export function DutyCoverStatusMark({ status, className }: {
  status: CoverStatusKey
  className?: string
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span
      data-status={status}
      className={cn(
        'inline-flex w-fit items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-semibold leading-snug',
        STATUS_STYLE[status],
        className,
      )}
    >
      <StatusGlyph status={status} />
      {t(STATUS_LABEL_KEY[status])}
    </span>
  )
}
