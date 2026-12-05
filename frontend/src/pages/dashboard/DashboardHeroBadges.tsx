import { useId, useRef, useState } from 'react'
import { CloudSun, EyeOff, UsersRound } from 'lucide-react'
import { Trans, useTranslation } from 'react-i18next'

import { WeatherCondition, WeatherGlyph } from '@/components/WeatherCondition'
import { WorkforceCrewNames } from '@/components/WorkforceCrewNames'
import type { WorkforceCrewName } from '@/lib/api'
import { weatherCategory } from '@/lib/lockWeather'
import { formatWeatherNumber, useLocalWeather } from '@/lib/useLocalWeather'
import { useLocalStorage } from '@/lib/useLocalStorage'
import type { DutyBadgeState } from '@/lib/workforceGlance'

const badge = 'min-w-0 max-w-full rounded-lg bg-white/[0.08]'
const control = 'inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 font-medium text-white/95 hover:bg-white/[0.14] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white md:min-h-7'

function WeatherReading({ isAr }: { isAr: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const { data: weather, isPending } = useLocalWeather(isAr)
  const category = weather ? weatherCategory(weather.weatherCode) : null

  return (
    <span role="status" className="flex min-w-0 items-center gap-1.5 py-1.5 ps-2.5">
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

function WeatherBadge({ accountId, isAr }: { accountId: number; isAr: boolean }): React.JSX.Element {
  const { t } = useTranslation()
  const [preference, setPreference] = useLocalStorage(`gssg.dashboard.weather.${accountId}`, false)
  const enabled = preference === true
  const [disclosing, setDisclosing] = useState(false)
  const disclosureId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const hideLabel = t('dashboard.hero.weather.hide')

  function closeDisclosure(): void {
    setDisclosing(false)
    triggerRef.current?.focus()
  }

  return (
    <>
      <div className={`inline-flex items-center ${badge}`}>
        {enabled && <WeatherReading isAr={isAr} />}
        <button
          ref={triggerRef}
          type="button"
          className={`${control} ${enabled ? 'min-w-11 justify-center md:min-w-7' : ''}`}
          aria-label={enabled ? hideLabel : undefined}
          title={enabled ? hideLabel : undefined}
          aria-expanded={enabled ? undefined : disclosing}
          aria-controls={!enabled && disclosing ? disclosureId : undefined}
          onClick={() => {
            if (enabled) setPreference(false)
            else setDisclosing(!disclosing)
          }}
        >
          {enabled ? <EyeOff className="size-3.5" aria-hidden /> : (
            <>
              <CloudSun className="size-3.5" aria-hidden />
              {t('dashboard.hero.weather.show')}
            </>
          )}
        </button>
      </div>
      {disclosing && (
        <div id={disclosureId} className="basis-full pt-0.5">
          <div className="max-w-lg rounded-lg bg-white/[0.08] px-3 py-2">
            <p className="text-[0.875rem] leading-relaxed">{t('dashboard.hero.weather.disclosure')}</p>
            <div className="mt-1.5 flex flex-wrap gap-2">
              <button
                type="button"
                className={`${control} bg-white/[0.12]`}
                onClick={() => {
                  setPreference(true)
                  closeDisclosure()
                }}
              >
                {t('dashboard.hero.weather.enable')}
              </button>
              <button type="button" className={control} onClick={closeDisclosure}>{t('common.cancel')}</button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

export function DashboardHeroBadges({ crews, dutyState, accountId, isAr }: {
  crews: readonly WorkforceCrewName[] | undefined
  dutyState: DutyBadgeState
  accountId?: number
  isAr: boolean
}): React.JSX.Element | null {
  const { t } = useTranslation()
  if (dutyState === 'hidden' && accountId === undefined) return null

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
      {accountId !== undefined && <WeatherBadge accountId={accountId} isAr={isAr} />}
    </div>
  )
}
