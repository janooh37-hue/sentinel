import { CloudSun, UsersRound } from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'

import { WeatherCondition, WeatherGlyph } from '@/components/WeatherCondition'
import { WorkforceCrewNames } from '@/components/WorkforceCrewNames'
import type { WorkforceCrewName } from '@/lib/api'
import { weatherCategory } from '@/lib/lockWeather'
import { formatWeatherNumber, useLocalWeather } from '@/lib/useLocalWeather'
import { useDashboardWeatherEnabled } from '@/lib/dashboardWeatherPreference'
import type { DutyBadgeState } from '@/lib/workforceGlance'

const badge = 'min-w-0 max-w-full rounded-lg bg-white/[0.08]'

function WeatherReading({ isAr }: { isAr: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const { data: weather, isPending } = useLocalWeather(isAr)
  const category = weather ? weatherCategory(weather.weatherCode) : null

  return (
    <span role="status" className={`inline-flex min-w-0 items-center gap-1.5 px-2.5 py-1.5 ${badge}`}>
      {weather && category ? (
        <>
          <WeatherGlyph category={category} isDay={weather.isDay} className="size-3.5 shrink-0" />
          <span className="shrink-0 font-semibold text-white">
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
  const weatherEnabled = useDashboardWeatherEnabled(accountId)
  if (dutyState === 'hidden' && !weatherEnabled) return null

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-[0.78em] text-white/90">
      {dutyState !== 'hidden' && (
        <div role="status" className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 ${badge}`}>
          <UsersRound className="size-3.5 shrink-0" aria-hidden />
          {dutyState === 'ready' && crews?.length ? (
            <span className="[overflow-wrap:anywhere]">
              {t('dashboard.hero.onDuty.label')}{' · '}
              <strong className="font-semibold text-white"><WorkforceCrewNames crews={crews} isAr={isAr} /></strong>
            </span>
          ) : (
            <span>{t(dutyState === 'ready' ? 'dashboard.hero.onDuty.empty' : `dashboard.hero.onDuty.${dutyState}`)}</span>
          )}
        </div>
      )}
      {weatherEnabled && <WeatherReading isAr={isAr} />}
    </div>
  )
}
