import { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, CloudSun, LocateFixed } from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'

import { setDashboardWeatherEnabled, useDashboardWeatherEnabled } from '@/lib/dashboardWeatherPreference'
import { setWeatherLocation, useWeatherLocation } from '@/lib/weatherLocation'

const actionClass = 'min-h-11 min-w-11 max-w-full rounded-lg px-2 py-1 text-start hover:bg-surface'

function WeatherPrivacy({ id }: { id?: string }): React.JSX.Element {
  return (
    <p id={id} className="text-muted-foreground">
      <Trans i18nKey="appBar.weather.disclosure" components={{ provider: <bdi dir="ltr" /> }} />
    </p>
  )
}

type LocationStatus = 'locating' | 'updated' | 'denied' | 'unavailable' | 'unsupported'

function WeatherLocationControl({ accountId }: { accountId: number }): React.JSX.Element {
  const { t } = useTranslation()
  const location = useWeatherLocation(accountId)
  const [status, setStatus] = useState<LocationStatus | null>(null)
  const privacyId = useId()
  const updateButton = useRef<HTMLButtonElement>(null)
  const ticket = useRef<symbol | null>(null)

  // The browser request can't be canceled. Discard its result when the settings
  // close, weather is hidden, or this control is replaced for another account.
  useLayoutEffect(() => () => { ticket.current = null }, [])

  function updateLocation(): void {
    if (ticket.current !== null) return
    const { geolocation } = navigator
    if (window.isSecureContext === false || !geolocation) {
      setStatus('unsupported')
      return
    }

    const current = Symbol()
    ticket.current = current
    setStatus('locating')
    geolocation.getCurrentPosition(
      ({ coords: { latitude, longitude } }) => {
        if (ticket.current !== current) return
        ticket.current = null
        setWeatherLocation(accountId, { latitude, longitude })
        setStatus('updated')
      },
      (error) => {
        if (ticket.current !== current) return
        ticket.current = null
        setStatus(error.code === error.PERMISSION_DENIED ? 'denied' : 'unavailable')
      },
      { timeout: 10_000 },
    )
  }

  return (
    <div className="space-y-2 pt-1">
      <div role="status">
        <p className="font-semibold">{t(location ? 'appBar.weather.locationDevice' : 'appBar.weather.locationNetwork')}</p>
        {status && <p className="mt-1 text-muted-foreground">{t(`appBar.weather.${status}`)}</p>}
      </div>
      <WeatherPrivacy id={privacyId} />
      <div className="flex flex-wrap gap-x-2">
        <button
          type="button"
          ref={updateButton}
          aria-describedby={privacyId}
          aria-disabled={status === 'locating'}
          className={`${actionClass} flex items-center gap-2 bg-surface font-semibold text-primary-text hover:underline active:bg-primary-soft aria-disabled:text-muted-foreground`}
          onClick={updateLocation}
        >
          <LocateFixed aria-hidden className="size-4 shrink-0" />
          {t('appBar.weather.update')}
        </button>
        {(location || status === 'locating') && (
          <button
            type="button"
            className={actionClass}
            onClick={() => {
              ticket.current = null
              setStatus(null)
              setWeatherLocation(accountId, null)
              updateButton.current?.focus()
            }}
          >
            {t('appBar.weather.useNetwork')}
          </button>
        )}
      </div>
    </div>
  )
}

export function DashboardWeatherControl({ accountId }: { accountId: number }): React.JSX.Element {
  const { t } = useTranslation()
  const enabled = useDashboardWeatherEnabled(accountId)
  const [expanded, setExpanded] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const panelId = useId()
  const statusId = useId()
  const disclosureId = useId()
  const visibilityButton = useRef<HTMLButtonElement>(null)
  const title = t('appBar.weather.title')

  function closeDisclosure(): void {
    setConfirming(false)
    visibilityButton.current?.focus()
  }

  return (
    <div>
      <button
        type="button"
        aria-label={title}
        aria-describedby={statusId}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground hover:bg-surface-tinted"
        onClick={() => {
          if (expanded) setConfirming(false)
          setExpanded(!expanded)
        }}
      >
        <CloudSun aria-hidden className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.7} />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{title}</span>
        <span id={statusId} className="min-w-0 text-[0.85em] text-muted-foreground [overflow-wrap:anywhere]">
          {t(enabled ? 'appBar.weather.enabled' : 'appBar.weather.disabled')}
        </span>
        <ChevronDown
          aria-hidden
          className={`size-3.5 shrink-0 text-muted-foreground ${expanded ? 'rotate-180' : ''}`}
          strokeWidth={1.7}
        />
      </button>
      {expanded && (
        <div
          id={panelId}
          role="group"
          aria-label={title}
          className="bg-surface-tinted px-4 py-2 text-start text-[0.85em] text-foreground [overflow-wrap:anywhere]"
        >
          <p className="text-muted-foreground">{t('appBar.weather.scope')}</p>
          <button
            type="button"
            ref={visibilityButton}
            aria-expanded={enabled ? undefined : confirming}
            aria-controls={!enabled && confirming ? disclosureId : undefined}
            className={actionClass}
            onClick={() => {
              if (enabled) {
                setDashboardWeatherEnabled(accountId, false)
                setWeatherLocation(accountId, null)
              } else setConfirming(!confirming)
            }}
          >
            {t(enabled ? 'appBar.weather.hide' : 'appBar.weather.show')}
          </button>
          {enabled ? (
            <WeatherLocationControl key={accountId} accountId={accountId} />
          ) : confirming && (
            <div id={disclosureId}>
              <WeatherPrivacy />
              <div className="mt-1 flex flex-wrap gap-x-2">
                <button
                  type="button"
                  className={`${actionClass} font-semibold text-primary`}
                  onClick={() => {
                    setDashboardWeatherEnabled(accountId, true)
                    closeDisclosure()
                  }}
                >
                  {t('appBar.weather.enable')}
                </button>
                <button type="button" className={actionClass} onClick={closeDisclosure}>
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
