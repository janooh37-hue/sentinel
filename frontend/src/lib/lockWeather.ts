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
  sunriseMs?: number
  sunsetMs?: number
  coordinates?: WeatherCoordinates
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
    sunrise?: unknown
    sunset?: unknown
  }
}

interface AirQualityResponse {
  current?: { dust?: unknown }
}

// The haze is a visual cue, not an air-quality rating.
const DUST_HAZE_THRESHOLD_UG_M3 = 100

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function firstDailyNumber(values: unknown): number | null {
  return Array.isArray(values) ? finiteNumber(values[0]) : null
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
  const latitude = device?.latitude ?? networkPlace?.latitude
  const longitude = device?.longitude ?? networkPlace?.longitude
  const dustCoordinates = device ?? coarseWeatherCoordinates(latitude, longitude)
  if (!dustCoordinates) return null

  const forecastUrl = new URL('https://api.open-meteo.com/v1/forecast')
  forecastUrl.searchParams.set('latitude', String(latitude))
  forecastUrl.searchParams.set('longitude', String(longitude))
  forecastUrl.searchParams.set(
    'current',
    'temperature_2m,relative_humidity_2m,weather_code,is_day',
  )
  forecastUrl.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min,sunrise,sunset')
  forecastUrl.searchParams.set('timezone', 'auto')
  forecastUrl.searchParams.set('timeformat', 'unixtime')
  forecastUrl.searchParams.set('forecast_days', '1')

  const forecast = await fetchJson<ForecastResponse>(forecastUrl, signal)
  const current = forecast?.current
  const daily = forecast?.daily
  const high = firstDailyNumber(daily?.temperature_2m_max)
  const low = firstDailyNumber(daily?.temperature_2m_min)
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
  const weather: LockWeather = {
    location: device ? city || locality : locality || city,
    temperatureC: temperature,
    highC: high,
    lowC: low,
    humidity,
    weatherCode,
    isDay: isDay === 1,
    coordinates: dustCoordinates,
  }
  const sunrise = firstDailyNumber(daily?.sunrise)
  const sunset = firstDailyNumber(daily?.sunset)
  if (sunrise !== null) weather.sunriseMs = sunrise * 1_000
  if (sunset !== null) weather.sunsetMs = sunset * 1_000
  return weather
}

export async function loadLockDust(
  { latitude, longitude }: WeatherCoordinates,
  signal: AbortSignal,
): Promise<boolean> {
  const url = new URL('https://air-quality-api.open-meteo.com/v1/air-quality')
  url.searchParams.set('latitude', String(latitude))
  url.searchParams.set('longitude', String(longitude))
  url.searchParams.set('current', 'dust')
  const quality = await fetchJson<AirQualityResponse>(url, signal)
  const dust = finiteNumber(quality?.current?.dust)
  return dust !== null && dust >= DUST_HAZE_THRESHOLD_UG_M3
}
