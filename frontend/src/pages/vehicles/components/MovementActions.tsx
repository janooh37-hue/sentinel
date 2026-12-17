import { useEffect, useState } from 'react'
import { Eye, RotateCcw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { parseUtcMs } from '@/lib/time'
import { isolateBidi } from '@/lib/useCapabilityCatalog'

import { formatCount } from '../vehicleUtils'

export function TimeOut({ since }: { since: string }): React.JSX.Element | null {
  const { t } = useTranslation()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const minutes = Math.max(0, Math.floor((now - parseUtcMs(since)) / 60_000))
  if (!Number.isFinite(minutes)) return null
  return (
    <span className="text-xs font-medium tabular-nums text-primary-text">
      {minutes >= 60
        ? t('vehicles.movements.outHours', {
            hours: formatCount(Math.floor(minutes / 60)), minutes: formatCount(minutes % 60),
          })
        : t('vehicles.movements.outMinutes', { minutes: formatCount(minutes) })}
    </span>
  )
}

export function MovementActions({
  plate, onInspect, onReturn,
}: {
  plate: string
  onInspect: () => void
  onReturn?: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const label = i18n.dir() === 'rtl' ? isolateBidi(plate) : plate
  const view = t(onReturn ? 'vehicles.movements.details' : 'vehicles.movements.viewRecord')
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button
        type="button"
        data-movement-preview
        variant={onReturn ? 'ghost' : 'secondary'}
        size="sm"
        className="pointer-coarse:min-h-11"
        aria-label={`${view} · ${label}`}
        aria-haspopup="dialog"
        onClick={(event) => {
          // Touch browsers do not always focus a tapped button before opening a dialog.
          event.currentTarget.focus({ preventScroll: true })
          onInspect()
        }}
      >
        <Eye className="h-3.5 w-3.5" aria-hidden />
        {view}
      </Button>
      {onReturn && (
        <Button
          type="button"
          data-handover
          size="sm"
          className="pointer-coarse:min-h-11"
          aria-label={`${t('vehicles.movements.recordReturn')} · ${label}`}
          onClick={onReturn}
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden />
          {t('vehicles.movements.recordReturn')}
        </Button>
      )}
    </div>
  )
}
