import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { setWeatherLocation, useWeatherLocation } from './weatherLocation'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('weather location preference', () => {
  it('stores and publishes only the coarse choice for the signed-in account', () => {
    const initialProps: { accountId: number | undefined } = { accountId: 1 }
    const { result, rerender } = renderHook(({ accountId }) => useWeatherLocation(accountId), { initialProps })

    expect(result.current).toBeNull()
    act(() => setWeatherLocation(1, { latitude: 24.23419, longitude: 54.67711 }))
    const coarse = { latitude: 24.2, longitude: 54.7 }
    expect(result.current).toEqual(coarse)
    expect(Object.values(localStorage)).toEqual([JSON.stringify(coarse)])

    act(() => setWeatherLocation(1, { latitude: 91, longitude: 54.7 }))
    expect(result.current).toEqual(coarse)
    rerender({ accountId: 2 })
    expect(result.current).toBeNull()
    rerender({ accountId: undefined })
    expect(result.current).toBeNull()
    rerender({ accountId: 1 })
    expect(result.current).toEqual(coarse)

    act(() => setWeatherLocation(1, null))
    expect(result.current).toBeNull()
    expect(localStorage.length).toBe(0)
  })

  it('observes changes and deletion by another tab without trusting precise or malformed stored values', () => {
    const key = 'gssg.weather.location.3'
    const { result } = renderHook(() => useWeatherLocation(3))
    const value = JSON.stringify({ latitude: -12.2491, longitude: 134.7563 })
    act(() => {
      localStorage.setItem(key, value)
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: value, storageArea: localStorage }))
    })
    expect(result.current).toEqual({ latitude: -12.2, longitude: 134.8 })

    act(() => {
      localStorage.setItem(key, '{')
      window.dispatchEvent(new StorageEvent('storage', { key, newValue: '{', storageArea: localStorage }))
    })
    expect(result.current).toBeNull()

    act(() => setWeatherLocation(3, { latitude: -12.2, longitude: 134.8 }))
    act(() => {
      localStorage.clear()
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }))
    })
    expect(result.current).toBeNull()
  })

  it('can choose and reset a location in this tab with browser storage blocked', () => {
    function blocked(): never { throw new DOMException('Blocked', 'SecurityError') }
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked)
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked)
    const { result, rerender } = renderHook(({ accountId }) => useWeatherLocation(accountId), {
      initialProps: { accountId: 4 },
    })
    expect(result.current).toBeNull()

    act(() => setWeatherLocation(4, { latitude: 24.23419, longitude: 54.67711 }))
    expect(result.current).toEqual({ latitude: 24.2, longitude: 54.7 })
    rerender({ accountId: 5 })
    expect(result.current).toBeNull()
    rerender({ accountId: 4 })
    expect(result.current).toEqual({ latitude: 24.2, longitude: 54.7 })

    act(() => setWeatherLocation(4, null))
    expect(result.current).toBeNull()
  })
})
