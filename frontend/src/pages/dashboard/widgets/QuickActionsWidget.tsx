import { useContext } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WidgetFrame } from '@/components/dashboard/WidgetFrame'
import { ServiceArtwork } from '@/components/ui/service-artwork'
import { isQuickActionAllowed, type QuickActionId } from '@/lib/dashboardLayout'
import { AuthContext } from '@/lib/authContext'
import { canStartService } from '@/lib/paperAccess'
import { QUICK_ACTION_META } from '@/lib/quickActions'
import { cn } from '@/lib/utils'
import { useDashboardRuntime } from './dashboardWidgetContext'
import type { WidgetProps } from './types'

export function QuickActionsWidget({ tier }: WidgetProps): React.JSX.Element {
  const { t } = useTranslation()
  const user = useContext(AuthContext)?.user
  const { layout, has, box, editing } = useDashboardRuntime()
  const columns = box.cols === 2 ? 2 : Math.min(box.w * 2, 8)
  const count = tier === 'glance' ? 2 : columns * Math.max(box.h, 1)
  const actions = layout.quick_actions
    .filter((action) => action.visible && isQuickActionAllowed(action.id, has) && canStartService(action.id, has, user))
    .sort((a, b) => a.order - b.order)
    .slice(0, count)
  return (
    <WidgetFrame title={t('dashboard.widgets.quickActions.title')} viewAllTo="/services">
      {actions.length === 0 ? (
        <p className="text-[0.78em] text-muted-foreground">{t('dashboard.widgets.quickActions.empty')}</p>
      ) : (
        <div
          className="grid min-h-0 gap-x-2 gap-y-1"
          style={{ gridTemplateColumns: `repeat(${tier === 'glance' || tier === 'tall' ? 1 : Math.min(columns, actions.length)}, minmax(0, 1fr))` }}
        >
          {actions.map((action) => {
            const meta = QUICK_ACTION_META[action.id as QuickActionId]
            return (
              <Link
                key={action.id}
                to={meta.href}
                className={cn(
                  'flex min-h-11 min-w-0 items-center gap-2 rounded-md px-1 py-1 text-start text-[0.85em] font-medium leading-snug text-foreground hover:bg-surface-tinted focus-visible:bg-surface-tinted',
                  !editing && box.cols > 2 && actions.length > box.w && 'flex-col justify-center text-center',
                )}
              >
                {meta.artwork ? (
                  <ServiceArtwork artwork={meta.artwork} size={box.cols === 2 || box.w === 1 ? 'row' : 'gallery'} className="shrink-0" />
                ) : (
                  <span aria-hidden className="inline-flex size-8 shrink-0 items-center justify-center text-[1.75em]">{meta.emoji}</span>
                )}
                <span className="min-w-0 hyphens-auto [overflow-wrap:anywhere]">{t(`dashboard.quickActionLabels.${meta.slug}`)}</span>
              </Link>
            )
          })}
        </div>
      )}
    </WidgetFrame>
  )
}
