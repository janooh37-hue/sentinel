import { coarseWeatherCoordinates, type WeatherCoordinates } from './weatherLocation'

export type WeatherCategory = 'clear' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'storm' | 'unknown'

export interface LockWeather {
  location: string
  temperatureC: number
  highC: number
  lowC: number
  humidity: number
  weatherCode: number
  isDay: boolean
}

interface LocationResponse {
  latitude?: unknown
  longitude?: unknown
  city?: unknown
  locality?: unknown
}

interface ForecastResponse {
  current?: {
    temperature_2m?: unknown
    relative_humidity_2m?: unknown
    weather_code?: unknown
    is_day?: unknown
  }
  daily?: {
    temperature_2m_max?: unknown
    temperature_2m_min?: unknown
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

async function fetchJson<T>(url: URL, signal?: AbortSignal): Promise<T | null> {
  signal?.throwIfAborted()
  try {
    const response = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      signal,
    })
    if (!response.ok || !response.headers.get('content-type')?.includes('json')) return null
    return (await response.json()) as T
  } catch (error) {
    if (signal?.aborted) throw error
    return null
  }
}

function fetchPlace(
  locale: 'en' | 'ar',
  signal?: AbortSignal,
  coordinates?: WeatherCoordinates,
): Promise<LocationResponse | null> {
  const url = new URL('https://api.bigdatacloud.net/data/reverse-geocode-client')
  url.searchParams.set('localityLanguage', locale)
  if (coordinates) {
    url.searchParams.set('latitude', String(coordinates.latitude))
    url.searchParams.set('longitude', String(coordinates.longitude))
  }
  return fetchJson<LocationResponse>(url, signal)
}

export function weatherCategory(code: number): WeatherCategory {
  if (code === 0) return 'clear'
  if (code >= 1 && code <= 3) return 'cloudy'
  if (code === 45 || code === 48) return 'fog'
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain'
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow'
  if (code >= 95 && code <= 99) return 'storm'
  return 'unknown'
}

export async function loadLockWeather(
  locale: 'en' | 'ar',
  signal?: AbortSignal,
  coordinates: WeatherCoordinates | null = null,
): Promise<LockWeather | null> {
  const device = coordinates && coarseWeatherCoordinates(coordinates.latitude, coordinates.longitude)
  if (coordinates && !device) return null

  const networkPlace = device ? null : await fetchPlace(locale, signal)
  const latitude = device?.latitude ?? finiteNumber(networkPlace?.latitude)
  const longitude = device?.longitude ?? finiteNumber(networkPlace?.longitude)
  if (latitude === null || Math.abs(latitude) > 90 || longitude === null || Math.abs(longitude) > 180) {
    return null
  }

  const forecastUrl = new URL('https://api.open-meteo.com/v1/forecast')
  forecastUrl.searchParams.set('latitude', String(latitude))
  forecastUrl.searchParams.set('longitude', String(longitude))
  forecastUrl.searchParams.set(
    'current',
    'temperature_2m,relative_humidity_2m,weather_code,is_day',
  )
  forecastUrl.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min')
  forecastUrl.searchParams.set('timezone', 'auto')
  forecastUrl.searchParams.set('forecast_days', '1')

  const forecast = await fetchJson<ForecastResponse>(forecastUrl, signal)
  const current = forecast?.current
  const daily = forecast?.daily
  const high = Array.isArray(daily?.temperature_2m_max)
    ? finiteNumber(daily.temperature_2m_max[0])
    : null
  const low = Array.isArray(daily?.temperature_2m_min)
    ? finiteNumber(daily.temperature_2m_min[0])
    : null
  const temperature = finiteNumber(current?.temperature_2m)
  const humidity = finiteNumber(current?.relative_humidity_2m)
  const weatherCode = finiteNumber(current?.weather_code)
  const isDay = finiteNumber(current?.is_day)
  if (
    temperature === null ||
    humidity === null ||
    weatherCode === null ||
    isDay === null ||
    high === null ||
    low === null
  ) {
    return null
  }

  // A device lookup only needs a place label once there is a forecast to show.
  const place = device ? await fetchPlace(locale, signal, device) : networkPlace
  const locality = typeof place?.locality === 'string' ? place.locality.trim() : ''
  const city = typeof place?.city === 'string' ? place.city.trim() : ''
  return {
    location: device ? city || locality : locality || city,
    temperatureC: temperature,
    highC: high,
    lowC: low,
    humidity,
    weatherCode,
    isDay: isDay === 1,
  }
}
