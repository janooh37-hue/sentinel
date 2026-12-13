import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo } from 'react'

import { useDashboardWeatherEnabled } from '@/lib/dashboardWeatherPreference'
import { loadLockWeather, type LockWeather } from '@/lib/lockWeather'
import { useWeatherLocationSelection } from '@/lib/weatherLocation'

const WEATHER_STALE_MS = 30 * 60_000
const DISABLED_WEATHER_KEY = ['local-weather', 'disabled'] as const
const weatherNumber = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0, numberingSystem: 'latn' })

export function formatWeatherNumber(value: number): string {
  return weatherNumber.format(value)
}

interface LoadedWeather {
  weather: LockWeather | null
  revision: number
}

function selectWeather(data: LoadedWeather): LockWeather | null {
  return data.weather
}

export function useLocalWeather(isAr: boolean, accountId: number | undefined) {
  const locale = isAr ? 'ar' : 'en'
  const weatherEnabled = useDashboardWeatherEnabled(accountId)
  const enabled = accountId !== undefined && weatherEnabled
  const { coordinates, revision } = useWeatherLocationSelection(enabled ? accountId : undefined)
  const queryKey = useMemo(
    () => enabled ? ['local-weather', accountId, locale, coordinates] : DISABLED_WEATHER_KEY,
    [accountId, coordinates, enabled, locale],
  )
  const client = useQueryClient()
  const query = useQuery({
    queryKey,
    queryFn: enabled
      ? async ({ signal }): Promise<LoadedWeather> => ({
          weather: await loadLockWeather(locale, signal, coordinates),
          revision,
        })
      : skipToken,
    select: selectWeather,
    enabled,
    staleTime: ({ state }) =>
      state.data?.revision === revision && state.data.weather?.location ? WEATHER_STALE_MS : 0,
    gcTime: WEATHER_STALE_MS * 2,
    retry: false,
  })

  // An explicit update in the same coarse area keeps the cache key but requests a fresh reading.
  const { fetchStatus, isSuccess, refetch } = query
  useEffect(() => {
    if (!enabled || !isSuccess || fetchStatus !== 'idle') return
    const cached = client.getQueryData<LoadedWeather>(queryKey)
    if (cached && cached.revision !== revision) void refetch({ cancelRefetch: false })
  }, [client, enabled, fetchStatus, isSuccess, queryKey, refetch, revision])

  return query
}
