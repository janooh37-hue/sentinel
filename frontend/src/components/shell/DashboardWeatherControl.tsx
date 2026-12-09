import { useId, useRef, useState } from 'react'
import { CloudSun } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { setDashboardWeatherEnabled, useDashboardWeatherEnabled } from '@/lib/dashboardWeatherPreference'

export function DashboardWeatherControl({ accountId }: { accountId: number }): React.JSX.Element {
  const { t } = useTranslation()
  const enabled = useDashboardWeatherEnabled(accountId)
  const [confirming, setConfirming] = useState(false)
  const disclosure = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  function close(): void {
    setConfirming(false)
    trigger.current?.focus()
  }
  return (
    <div>
      <button type="button" ref={trigger} aria-expanded={enabled ? undefined : confirming}
        aria-controls={confirming && !enabled ? disclosure : undefined}
        className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground hover:bg-surface-tinted"
        onClick={() => { if (enabled) { setDashboardWeatherEnabled(accountId, false); close() } else setConfirming(!confirming) }}>
        <CloudSun aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        {t(enabled ? 'dashboard.hero.weather.hide' : 'dashboard.hero.weather.show')}
      </button>
      {confirming && !enabled && <div id={disclosure} className="bg-surface-tinted px-4 py-2 text-start text-[0.85em]">
        <p>{t('dashboard.hero.weather.disclosure')}</p>
        <div className="mt-1 flex flex-wrap gap-2">
          <button type="button" className="min-h-11 rounded-lg px-2 font-semibold text-primary" onClick={() => { setDashboardWeatherEnabled(accountId, true); close() }}>{t('dashboard.hero.weather.enable')}</button>
          <button type="button" className="min-h-11 rounded-lg px-2" onClick={close}>{t('common.cancel')}</button>
        </div>
      </div>}
    </div>
  )
}
