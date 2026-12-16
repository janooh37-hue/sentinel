import { useState, useSyncExternalStore } from 'react'
import { Bell } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { enablePush, pushStatus, watchPushStatus } from '@/lib/push'

const ROW = 'flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em]'

export function PushNotificationControl({ userId, feedbackOnly }: { userId: number; feedbackOnly: boolean }): React.JSX.Element | null {
  const { t } = useTranslation()
  const status = useSyncExternalStore(watchPushStatus, () => pushStatus(userId))
  const [result, setResult] = useState<'idle' | 'enabling' | 'failed' | 'denied'>('idle')
  if (status === null) return null

  const enabled = status === 'enabled'
  const blocked = status === 'denied' || (status === 'default' && result === 'denied')
  const pending = result === 'enabling'
  const enableLabel = t(feedbackOnly ? 'feedback.push.enableFeedback' : 'feedback.push.enable')
  const icon = <Bell className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} aria-hidden />

  async function enable(): Promise<void> {
    setResult('enabling')
    const outcome = await enablePush(userId).catch(() => 'failed' as const)
    setResult(outcome === 'failed' || outcome === 'denied' ? outcome : 'idle')
  }

  return (
    <div>
      {enabled ? (
        <p role="status" className={`${ROW} text-muted-foreground`}>
          {icon}
          <span>{t(feedbackOnly ? 'feedback.push.feedbackEnabled' : 'feedback.push.enabled')}</span>
        </p>
      ) : blocked ? (
        <p role="status" className={`${ROW} text-muted-foreground`}>
          {icon}
          <span>{t('feedback.push.blocked')}</span>
        </p>
      ) : (
        <>
          <button
            type="button"
            disabled={pending}
            aria-busy={pending}
            onClick={() => void enable()}
            className={`${ROW} text-foreground transition-colors motion-reduce:transition-none hover:bg-surface-tinted disabled:opacity-60`}
          >
            {icon}
            <span>{pending ? t('feedback.push.enabling') : enableLabel}</span>
          </button>
          {result === 'failed' && (
            <p role="status" className="pb-2.5 pe-4 ps-[2.625rem] text-[0.8em] text-muted-foreground">
              {t('feedback.push.failed')}
            </p>
          )}
        </>
      )}
    </div>
  )
}
