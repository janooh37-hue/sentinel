import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useSyncExternalStore } from 'react'

import { useDashboardWeatherEnabled } from '@/lib/dashboardWeatherPreference'
import { loadLockDust, loadLockWeather, type LockWeather } from '@/lib/lockWeather'
import { useWeatherLocationSelection } from '@/lib/weatherLocation'

const WEATHER_STALE_MS = 30 * 60_000
const DISABLED_WEATHER_KEY = ['local-weather', 'disabled'] as const
const DISABLED_DUST_KEY = ['lock-dust', 'disabled'] as const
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

export function useLocalWeather(isAr: boolean, accountId: number | undefined, poll = false) {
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
    refetchInterval: poll ? WEATHER_STALE_MS : false,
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

function subscribeOnline(notify: () => void): () => void {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => {
    window.removeEventListener('online', notify)
    window.removeEventListener('offline', notify)
  }
}

function isOnline(): boolean {
  return navigator.onLine
}

export function useLockDust(weather: LockWeather | null | undefined): boolean {
  const online = useSyncExternalStore(subscribeOnline, isOnline)
  const coordinates = online ? weather?.coordinates : undefined
  const { data } = useQuery({
    queryKey: coordinates ? ['lock-dust', coordinates] : DISABLED_DUST_KEY,
    queryFn: coordinates ? ({ signal }) => loadLockDust(coordinates, signal) : skipToken,
    staleTime: WEATHER_STALE_MS,
    gcTime: WEATHER_STALE_MS * 2,
    refetchInterval: WEATHER_STALE_MS,
    retry: false,
  })
  return data === true
}
