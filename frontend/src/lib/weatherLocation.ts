import { useCallback, useSyncExternalStore } from 'react'

export type WeatherCoordinates = { latitude: number; longitude: number }

interface LocationSelection {
  coordinates: WeatherCoordinates | null
  revision: number
}

interface StoredSelection extends LocationSelection {
  serialized: string | null
  volatile?: boolean
}

const networkSelection: LocationSelection = { coordinates: null, revision: 0 }
const selections = new Map<number, StoredSelection>()

export function coarseWeatherCoordinates(latitude: unknown, longitude: unknown): WeatherCoordinates | null {
  if (
    typeof latitude !== 'number' || !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
    typeof longitude !== 'number' || !Number.isFinite(longitude) || Math.abs(longitude) > 180
  ) {
    return null
  }
  // Weather does not need a street-level location: a tenth of a degree is about 11 km of latitude.
  return {
    latitude: Math.round(latitude * 10) / 10 || 0,
    longitude: Math.round(longitude * 10) / 10 || 0,
  }
}

function key(accountId: number): string {
  return `gssg.weather.location.${accountId}`
}

function parseCoordinates(serialized: string | null): WeatherCoordinates | null {
  if (serialized === null) return null
  try {
    const value = JSON.parse(serialized) as { latitude?: unknown; longitude?: unknown } | null
    return coarseWeatherCoordinates(value?.latitude, value?.longitude)
  } catch {
    return null
  }
}

function readSelection(accountId: number, storageArea?: Storage | null): LocationSelection {
  const previous = selections.get(accountId)
  if (previous?.volatile && storageArea === undefined) return previous
  let serialized: string | null
  try {
    const storage = localStorage
    if (storageArea && storageArea !== storage) return previous ?? networkSelection
    serialized = storage.getItem(key(accountId))
  } catch {
    return previous ?? networkSelection
  }
  if (previous && !previous.volatile && previous.serialized === serialized) return previous
  if (!previous && serialized === null) return networkSelection
  const selection: StoredSelection = {
    coordinates: parseCoordinates(serialized),
    revision: (previous?.revision ?? 0) + 1,
    serialized,
  }
  selections.set(accountId, selection)
  return selection
}

export function useWeatherLocationSelection(accountId: number | undefined): LocationSelection {
  const subscribe = useCallback((notify: () => void) => {
    if (accountId === undefined) return () => {}
    const storageKey = key(accountId)
    const changed = `${storageKey}:change`
    const onStorage = (event: StorageEvent) => {
      if (event.key !== storageKey && event.key !== null) return
      readSelection(accountId, event.storageArea)
      notify()
    }
    window.addEventListener(changed, notify)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(changed, notify)
      window.removeEventListener('storage', onStorage)
    }
  }, [accountId])
  const getSnapshot = useCallback(
    () => accountId === undefined ? networkSelection : readSelection(accountId),
    [accountId],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => networkSelection)
}

export function useWeatherLocation(accountId: number | undefined): WeatherCoordinates | null {
  return useWeatherLocationSelection(accountId).coordinates
}

export function setWeatherLocation(accountId: number, location: WeatherCoordinates | null): void {
  const coordinates = location && coarseWeatherCoordinates(location.latitude, location.longitude)
  if (location && !coordinates) return
  const storageKey = key(accountId)
  const serialized = coordinates ? JSON.stringify(coordinates) : null
  const selection: StoredSelection = {
    coordinates,
    revision: (selections.get(accountId)?.revision ?? 0) + 1,
    serialized,
  }
  try {
    if (serialized === null) localStorage.removeItem(storageKey)
    else localStorage.setItem(storageKey, serialized)
  } catch {
    // The choice still works in this tab when persistent browser storage is blocked.
    selection.volatile = true
  }
  selections.set(accountId, selection)
  window.dispatchEvent(new Event(`${storageKey}:change`))
}
