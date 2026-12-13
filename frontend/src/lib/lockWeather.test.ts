import { afterEach, describe, expect, it, vi } from 'vitest'

import { loadLockWeather, weatherCategory } from './lockWeather'

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const forecast = {
  current: { temperature_2m: 35, relative_humidity_2m: 50, weather_code: 2, is_day: 0 },
  daily: { temperature_2m_max: [39], temperature_2m_min: [28] },
}

describe('loadLockWeather', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('locates the browser by IP and requests current weather for those coordinates', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ latitude: 24.21, longitude: 54.69, city: 'Abu Dhabi', locality: 'Al Wathba' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          utc_offset_seconds: 14_400,
          current: {
            temperature_2m: 41.2,
            relative_humidity_2m: 42,
            weather_code: 0,
            is_day: 1,
          },
          daily: {
            temperature_2m_max: [43.1],
            temperature_2m_min: [31.2],
            sunrise: [1_797_130_565],
            sunset: [1_797_168_909],
          },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadLockWeather('en')).resolves.toEqual({
      location: 'Al Wathba',
      temperatureC: 41.2,
      highC: 43.1,
      lowC: 31.2,
      humidity: 42,
      weatherCode: 0,
      isDay: true,
      sunriseMs: 1_797_130_565_000,
      sunsetMs: 1_797_168_909_000,
      coordinates: { latitude: 24.2, longitude: 54.7 },
    })

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'https://api.bigdatacloud.net/data/reverse-geocode-client?localityLanguage=en',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    )
    const weatherUrl = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(weatherUrl.origin + weatherUrl.pathname).toBe('https://api.open-meteo.com/v1/forecast')
    expect(weatherUrl.searchParams.get('latitude')).toBe('24.21')
    expect(weatherUrl.searchParams.get('longitude')).toBe('54.69')
    expect(weatherUrl.searchParams.get('timezone')).toBe('auto')
    expect(weatherUrl.searchParams.get('timeformat')).toBe('unixtime')
    expect(weatherUrl.searchParams.get('current')).toContain('weather_code')
    expect(weatherUrl.searchParams.get('daily')?.split(',')).toEqual(
      expect.arrayContaining(['temperature_2m_max', 'sunrise', 'sunset']),
    )
  })

  it('requests a localized place name without changing the weather coordinates', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ latitude: 24.21, longitude: 54.69, city: 'أبوظبي', locality: 'الوثبة' }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          current: {
            temperature_2m: 35,
            relative_humidity_2m: 50,
            weather_code: 2,
            is_day: 0,
          },
          daily: { temperature_2m_max: [39], temperature_2m_min: [28] },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const result = await loadLockWeather('ar')

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('localityLanguage=ar')
    expect(result?.location).toBe('الوثبة')
    expect(result?.isDay).toBe(false)
    expect(result).not.toHaveProperty('sunriseMs')
    expect(result).not.toHaveProperty('sunsetMs')
  })

  it('fails closed when the location response has no usable coordinates', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ city: 'Unknown' }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadLockWeather('en')).resolves.toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('sends only coarse device coordinates and prefers the localized city to the neighborhood', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(forecast))
      .mockResolvedValueOnce(
        jsonResponse({ latitude: 24.99, longitude: 55.01, city: 'أبوظبي', locality: 'الوثبة' }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadLockWeather('ar', undefined, { latitude: 24.23419, longitude: 54.67711 }))
      .resolves.toMatchObject({ location: 'أبوظبي', temperatureC: 35 })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [request, options] of fetchMock.mock.calls) {
      const url = new URL(String(request))
      expect(url.searchParams.get('latitude')).toBe('24.2')
      expect(url.searchParams.get('longitude')).toBe('54.7')
      expect(options).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' })
    }
    const placeUrl = new URL(String(fetchMock.mock.calls[1]?.[0]))
    expect(placeUrl.searchParams.get('localityLanguage')).toBe('ar')
  })

  it('shows a device forecast without a name when the geocoder fails, without looking up the IP', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(forecast))
      .mockRejectedValue(new TypeError('Geocoder unavailable'))
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadLockWeather('en', undefined, { latitude: 24.2, longitude: 54.7 }))
      .resolves.toMatchObject({ location: '', temperatureC: 35 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).searchParams.get('latitude')).toBe('24.2')
  })

  it('does not request a place name for an unavailable device forecast', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(loadLockWeather('en', undefined, { latitude: 24.2, longitude: 54.7 })).resolves.toBeNull()
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).hostname).toBe('api.open-meteo.com')
  })
})

describe('weatherCategory', () => {
  it.each([
    [0, 'clear'],
    [2, 'cloudy'],
    [45, 'fog'],
    [63, 'rain'],
    [73, 'snow'],
    [95, 'storm'],
    [999, 'unknown'],
  ] as const)('maps WMO code %s to %s', (code, expected) => {
    expect(weatherCategory(code)).toBe(expected)
  })
})
