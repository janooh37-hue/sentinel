import { once } from 'node:events'

import { focusManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { setDashboardWeatherEnabled } from './dashboardWeatherPreference'
import type { LockWeather } from './lockWeather'
import { useLocalWeather, useLockDust } from './useLocalWeather'
import { setWeatherLocation } from './weatherLocation'

const accountId = 73
let client: QueryClient

function WeatherProvider({ children }: PropsWithChildren) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function forecast(temperature: number): Response {
  return Response.json({
    current: { temperature_2m: temperature, relative_humidity_2m: 40, weather_code: 0, is_day: 1 },
    daily: { temperature_2m_max: [40], temperature_2m_min: [25] },
  })
}

function place(city: string): Response {
  return Response.json({ latitude: 24.4, longitude: 54.6, city })
}

function useLockReading() {
  const { data: weather } = useLocalWeather(false, accountId, true)
  return { weather, dust: useLockDust(weather) }
}

beforeEach(() => {
  client = new QueryClient()
  setDashboardWeatherEnabled(accountId, true)
})

afterEach(() => {
  cleanup()
  client.clear()
  focusManager.setFocused(undefined)
  onlineManager.setOnline(true)
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('useLocalWeather', () => {
  it('shares one reading across surfaces, then refreshes once when a new fix rounds to the same place', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(forecast(30))
      .mockResolvedValueOnce(place('Abu Dhabi'))
      .mockResolvedValueOnce(forecast(32))
      .mockResolvedValueOnce(place('Abu Dhabi'))
    vi.stubGlobal('fetch', fetchMock)
    setWeatherLocation(accountId, { latitude: 24.22, longitude: 54.68 })
    const first = renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })
    const second = renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })

    await waitFor(() => {
      expect(first.result.current.data?.temperatureC).toBe(30)
      expect(second.result.current.data?.temperatureC).toBe(30)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    act(() => setWeatherLocation(accountId, { latitude: 24.24, longitude: 54.73 }))
    await waitFor(() => {
      expect(first.result.current.data?.temperatureC).toBe(32)
      expect(second.result.current.data?.temperatureC).toBe(32)
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(client.getQueryCache().getAll()).toHaveLength(1)
  })

  it('loads the requested locale, does not share a reading across accounts, and honors a return to network', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(forecast(30))
      .mockResolvedValueOnce(place('Abu Dhabi'))
      .mockResolvedValueOnce(forecast(30))
      .mockResolvedValueOnce(place('أبوظبي'))
      .mockResolvedValueOnce(place('دبي'))
      .mockResolvedValueOnce(forecast(34))
      .mockResolvedValueOnce(place('العين'))
      .mockResolvedValueOnce(forecast(33))
    vi.stubGlobal('fetch', fetchMock)
    setWeatherLocation(accountId, { latitude: 24.2, longitude: 54.7 })
    setDashboardWeatherEnabled(74, true)
    const { result, rerender } = renderHook(({ isAr, id }) => useLocalWeather(isAr, id), {
      initialProps: { isAr: false, id: accountId }, wrapper: WeatherProvider,
    })
    await waitFor(() => expect(result.current.data?.location).toBe('Abu Dhabi'))
    rerender({ isAr: true, id: accountId })
    await waitFor(() => expect(result.current.data?.location).toBe('أبوظبي'))
    expect(new URL(String(fetchMock.mock.calls[3]?.[0])).searchParams.get('localityLanguage')).toBe('ar')

    rerender({ isAr: true, id: 74 })
    expect(result.current.data).toBeUndefined()
    await waitFor(() => expect(result.current.data?.location).toBe('دبي'))
    rerender({ isAr: true, id: accountId })
    expect(result.current.data?.location).toBe('أبوظبي')
    expect(fetchMock).toHaveBeenCalledTimes(6)

    act(() => setWeatherLocation(accountId, null))
    await waitFor(() => expect(result.current.data?.location).toBe('العين'))
    const networkPlace = new URL(String(fetchMock.mock.calls[6]?.[0]))
    expect(networkPlace.searchParams.has('latitude')).toBe(false)
    expect(networkPlace.searchParams.has('longitude')).toBe(false)
  })

  it.each(['network', 'device'])('does not hold a failed %s lookup fresh across mounts', async (source) => {
    const fetchMock = vi.fn<typeof fetch>()
    const unavailable = new Response(null, { status: 503 })
    if (source === 'device') {
      setWeatherLocation(accountId, { latitude: 24.2, longitude: 54.7 })
      fetchMock
        .mockResolvedValueOnce(forecast(30))
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValueOnce(forecast(31))
        .mockResolvedValueOnce(place('Abu Dhabi'))
    } else {
      fetchMock
        .mockResolvedValueOnce(unavailable)
        .mockResolvedValueOnce(place('Abu Dhabi'))
        .mockResolvedValueOnce(forecast(31))
    }
    vi.stubGlobal('fetch', fetchMock)
    const first = renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })
    await waitFor(() => {
      if (source === 'device') expect(first.result.current.data).toMatchObject({ location: '', temperatureC: 30 })
      else expect(first.result.current.data).toBeNull()
    })
    expect(fetchMock).toHaveBeenCalledTimes(source === 'device' ? 2 : 1)
    first.unmount()

    const second = renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })
    await waitFor(() => expect(second.result.current.data).toMatchObject({ location: 'Abu Dhabi', temperatureC: 31 }))
    expect(fetchMock).toHaveBeenCalledTimes(source === 'device' ? 4 : 3)
  })

  it('hides a cached reading on opt-out and never requests weather for an anonymous account', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(place('Abu Dhabi'))
      .mockResolvedValueOnce(forecast(31))
    vi.stubGlobal('fetch', fetchMock)
    const initialProps: { id: number | undefined } = { id: undefined }
    const reading = renderHook(({ id }) => useLocalWeather(false, id), {
      initialProps, wrapper: WeatherProvider,
    })
    expect(reading.result.current.isEnabled).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    reading.rerender({ id: accountId })
    await waitFor(() => expect(reading.result.current.data?.temperatureC).toBe(31))
    act(() => setDashboardWeatherEnabled(accountId, false))
    expect(reading.result.current.isEnabled).toBe(false)
    expect(reading.result.current.data).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it.each(['gates off', 'unmounts'])('cancels the request when the last surface %s', async (action) => {
    const fetchMock = vi.fn<typeof fetch>(async (_request, options) => {
      if (!options?.signal) throw new Error('Expected a cancellable request')
      await once(options.signal, 'abort')
      return place('Abu Dhabi')
    })
    vi.stubGlobal('fetch', fetchMock)
    const first = renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })
    const second = renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    const signal = fetchMock.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)

    first.unmount()
    expect(signal?.aborted).toBe(false)
    await act(async () => {
      if (action === 'gates off') setDashboardWeatherEnabled(accountId, false)
      else second.unmount()
    })
    expect(signal?.aborted).toBe(true)
    expect(fetchMock).toHaveBeenCalledOnce()
  })
})

describe('lock weather', () => {
  it('loads weather before dust, shares a coarse dust reading, and hides both on opt-out', async () => {
    const dustReady = new EventTarget()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ latitude: 24.419, longitude: 54.644, city: 'Abu Dhabi' }))
      .mockResolvedValueOnce(forecast(30))
      .mockImplementationOnce(async () => {
        await once(dustReady, 'reading')
        return Response.json({ current: { dust: 128.7 } })
      })
    vi.stubGlobal('fetch', fetchMock)

    const first = renderHook(useLockReading, { wrapper: WeatherProvider })
    const second = renderHook(useLockReading, { wrapper: WeatherProvider })
    await waitFor(() => {
      expect(first.result.current.weather?.temperatureC).toBe(30)
      expect(second.result.current.weather?.temperatureC).toBe(30)
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })
    expect(first.result.current.dust).toBe(false)
    const [request, options] = fetchMock.mock.calls[2] ?? []
    const url = new URL(String(request))
    expect(url.origin + url.pathname).toBe('https://air-quality-api.open-meteo.com/v1/air-quality')
    expect(Object.fromEntries(url.searchParams)).toEqual({ latitude: '24.4', longitude: '54.6', current: 'dust' })
    expect(options).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' })

    dustReady.dispatchEvent(new Event('reading'))
    await waitFor(() => {
      expect(first.result.current.dust).toBe(true)
      expect(second.result.current.dust).toBe(true)
    })

    act(() => setDashboardWeatherEnabled(accountId, false))
    expect(first.result.current).toEqual({ weather: undefined, dust: false })
    expect(second.result.current).toEqual({ weather: undefined, dust: false })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('skips dust with no forecast, no coordinates, or no connection and aborts on disconnect', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const fetchMock = vi.fn<typeof fetch>(async (_request, options) => {
      if (!options?.signal) throw new Error('Expected a cancellable request')
      await once(options.signal, 'abort')
      return Response.json({ current: { dust: 128.7 } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const initialProps: { weather: LockWeather | null } = { weather: null }
    const { result, rerender } = renderHook(({ weather }) => useLockDust(weather), {
      initialProps, wrapper: WeatherProvider,
    })
    const weather: LockWeather = {
      location: 'Abu Dhabi', temperatureC: 30, highC: 35, lowC: 24, humidity: 50, weatherCode: 0, isDay: true,
    }
    const located = { ...weather, coordinates: { latitude: 24.4, longitude: 54.6 } }
    rerender({ weather: located })
    expect(result.current).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    rerender({ weather: null })
    act(() => {
      online.mockReturnValue(true)
      window.dispatchEvent(new Event('online'))
    })
    rerender({ weather })
    expect(result.current).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    rerender({ weather: located })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
    const signal = fetchMock.mock.calls[0]?.[1]?.signal
    expect(signal?.aborted).toBe(false)
    act(() => {
      online.mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
    })
    expect(signal?.aborted).toBe(true)
    expect(result.current).toBe(false)
  })

  it('refreshes both readings only for the foreground lock and clears haze on a dust failure', async () => {
    vi.useFakeTimers()
    focusManager.setFocused(true)
    const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
    const interval = 30 * 60_000 + 50
    let temperature = 30
    let dust: number | null = 8
    const fetchMock = vi.fn<typeof fetch>(async (request) => {
      switch (new URL(String(request)).hostname) {
        case 'api.bigdatacloud.net': return place('Abu Dhabi')
        case 'air-quality-api.open-meteo.com':
          return dust === null ? new Response(null, { status: 503 }) : Response.json({ current: { dust } })
        default: return forecast(temperature)
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    renderHook(() => useLocalWeather(false, accountId), { wrapper: WeatherProvider })
    await tick(interval)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const lock = renderHook(useLockReading, { wrapper: WeatherProvider })
    await tick(50)
    expect(lock.result.current.weather?.temperatureC).toBe(30)
    expect(lock.result.current.dust).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(5)

    temperature = 33
    dust = 128.7
    await tick(interval)
    expect(lock.result.current.weather?.temperatureC).toBe(33)
    expect(lock.result.current.dust).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(8)

    temperature = 34
    dust = null
    await tick(interval)
    expect(lock.result.current.weather?.temperatureC).toBe(34)
    expect(lock.result.current.dust).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(11)

    focusManager.setFocused(false)
    await tick(interval)
    expect(fetchMock).toHaveBeenCalledTimes(11)
  })
})
