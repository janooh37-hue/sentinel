import { useSyncExternalStore } from 'react'

const changed = 'gssg:dashboard-weather'
const volatile = new Map<number, boolean>()

function subscribe(notify: () => void): () => void {
  window.addEventListener(changed, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(changed, notify)
    window.removeEventListener('storage', notify)
  }
}

function key(account: number): string {
  return `gssg.dashboard.weather.${account}`
}

export function useDashboardWeatherEnabled(account?: number): boolean {
  return useSyncExternalStore(subscribe, () => {
    if (account === undefined) return false
    const fallback = volatile.get(account)
    if (fallback !== undefined) return fallback
    // Home and both lock layouts share the existing per-account opt-out.
    try { return localStorage.getItem(key(account)) !== 'false' } catch { return true }
  })
}

export function setDashboardWeatherEnabled(account: number, enabled: boolean): void {
  try {
    localStorage.setItem(key(account), String(enabled))
    volatile.delete(account)
  } catch {
    // Keep the preference usable in this tab when browser storage is blocked.
    volatile.set(account, enabled)
  }
  window.dispatchEvent(new Event(changed))
}
