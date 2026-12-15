import { lockSun, type LockSun } from '@/lib/lockSun'
import { weatherCategory, type LockWeather, type WeatherCategory } from '@/lib/lockWeather'
import { useLocalWeather, useLockDust } from '@/lib/useLocalWeather'

export interface Sky {
  sun: LockSun
  category: WeatherCategory | 'dust'
  weather: LockWeather | null | undefined
}

export function useLockSky(now: Date, isAr: boolean, accountId: number | undefined): Sky {
  const { data: weather } = useLocalWeather(isAr, accountId, true)
  const reported = weather ? weatherCategory(weather.weatherCode) : 'unknown'
  // Never overwrite precipitation or fog with a secondary air-quality reading.
  const dusty = useLockDust(reported === 'clear' || reported === 'cloudy' ? weather : null)
  return { weather, category: dusty ? 'dust' : reported, sun: lockSun(now, weather) }
}
