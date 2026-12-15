import { CloudSun, UsersRound } from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'

import { WeatherCondition, WeatherGlyph } from '@/components/WeatherCondition'
import { WorkforceCrewNames } from '@/components/WorkforceCrewNames'
import type { WorkforceCrewName } from '@/lib/api'
import { weatherCategory } from '@/lib/lockWeather'
import { formatWeatherNumber, useLocalWeather } from '@/lib/useLocalWeather'
import type { DutyBadgeState } from '@/lib/workforceGlance'

const badge = 'inline-flex min-w-0 max-w-full items-center gap-1.5'

export function DashboardWeather({ isAr, accountId }: { isAr: boolean; accountId?: number }): React.JSX.Element | null {
  const { t } = useTranslation()
  const { data: weather, isPending, isEnabled } = useLocalWeather(isAr, accountId)
  if (!isEnabled) return null
  const category = weather ? weatherCategory(weather.weatherCode) : null

  return (
    <span role="status" className={`${badge} text-sm leading-relaxed text-muted-foreground`}>
      {weather && category ? (
        <>
          <WeatherGlyph category={category} isDay={weather.isDay} className="size-3.5 shrink-0" />
          <span className="shrink-0 font-semibold text-foreground">
            <Trans
              i18nKey="dashboard.hero.weather.temperature"
              values={{ value: formatWeatherNumber(weather.temperatureC) }}
              components={{ reading: <bdi dir="ltr" /> }}
            />
          </span>
          <span className="[overflow-wrap:anywhere]">
            <WeatherCondition category={category} location={weather.location} />
          </span>
        </>
      ) : (
        <>
          <CloudSun className="size-3.5 shrink-0" aria-hidden />
          {t(isPending ? 'dashboard.hero.weather.loading' : 'dashboard.hero.weather.unavailable')}
        </>
      )}
    </span>
  )
}

export function DashboardHeroBadges({ crews, dutyState, accountId, isAr }: {
  crews: readonly WorkforceCrewName[] | undefined
  dutyState: DutyBadgeState
  accountId?: number
  isAr: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()

  return (
    <>
      {dutyState !== 'hidden' && (
        <div role="status" className={badge}>
          <UsersRound className="size-3.5 shrink-0" aria-hidden />
          {dutyState === 'ready' && crews?.length ? (
            <span className="[overflow-wrap:anywhere]">
              {t('dashboard.hero.onDuty.label')}{' · '}
              <strong className="font-semibold text-foreground"><WorkforceCrewNames crews={crews} isAr={isAr} /></strong>
            </span>
          ) : (
            <span>{t(dutyState === 'ready' ? 'dashboard.hero.onDuty.empty' : `dashboard.hero.onDuty.${dutyState}`)}</span>
          )}
        </div>
      )}
      <DashboardWeather isAr={isAr} accountId={accountId} />
    </>
  )
}
