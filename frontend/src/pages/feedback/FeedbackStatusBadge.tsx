import type { VariantProps } from 'class-variance-authority'
import { useTranslation } from 'react-i18next'

import { Badge } from '@/components/ui/badge'
import type { badgeVariants } from '@/components/ui/badge-variants'
import type { ClosureReason, FeedbackStatus } from '@/lib/feedback'

const TONE: Record<FeedbackStatus, VariantProps<typeof badgeVariants>['tone']> = {
  received: 'outline',
  waiting_for_reply: 'warning',
  planned: 'info',
  awaiting_rollout: 'info',
  resolved: 'active',
  closed: 'outline',
}

/** A Feedback status as its Submitter reads it; Closed always names its Closure reason. */
export function FeedbackStatusBadge({
  status,
  closureReason,
}: {
  status: FeedbackStatus
  closureReason: ClosureReason | null
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge tone={TONE[status]} shape="square" className="normal-case tracking-normal">
        {t(`feedback.status.${status}`)}
      </Badge>
      {status === 'closed' && closureReason && (
        <span className="text-[0.75em] text-muted-foreground">{t(`feedback.closure.${closureReason}`)}</span>
      )}
    </span>
  )
}
