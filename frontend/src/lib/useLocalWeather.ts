import { useQuery } from '@tanstack/react-query'

import { loadLockWeather } from '@/lib/lockWeather'

const WEATHER_STALE_MS = 30 * 60_000
const weatherNumber = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 0, numberingSystem: 'latn' })

export function formatWeatherNumber(value: number): string {
  return weatherNumber.format(value)
}

export function useLocalWeather(isAr: boolean) {
  const locale = isAr ? 'ar' : 'en'
  return useQuery({
    queryKey: ['lock-screen', 'weather', locale],
    queryFn: ({ signal }) => loadLockWeather(locale, signal),
    staleTime: WEATHER_STALE_MS,
    gcTime: WEATHER_STALE_MS * 2,
    retry: false,
  })
}
