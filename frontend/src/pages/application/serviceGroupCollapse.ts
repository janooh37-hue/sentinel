/**
 * Which Services folders an account has collapsed, kept in this browser.
 *
 * Folders start expanded; the stored list holds only the collapsed ids, so a
 * new folder always appears open. Search results ignore this list.
 */
import { useMemo, useSyncExternalStore } from 'react'

const changed = 'gssg:service-groups-collapsed'
const volatile = new Map<string, string>()

function subscribe(notify: () => void): () => void {
  window.addEventListener(changed, notify)
  window.addEventListener('storage', notify)
  return () => {
    window.removeEventListener(changed, notify)
    window.removeEventListener('storage', notify)
  }
}

function key(account: number | undefined): string {
  return `gssg.services.collapsedGroups.${account ?? 'guest'}`
}

function readRaw(storageKey: string): string {
  const fallback = volatile.get(storageKey)
  if (fallback !== undefined) return fallback
  try { return localStorage.getItem(storageKey) ?? '' } catch { return '' }
}

function parse(raw: string): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(raw)
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

export function useCollapsedServiceGroups(account: number | undefined): ReadonlySet<string> {
  const raw = useSyncExternalStore(subscribe, () => readRaw(key(account)))
  return useMemo(() => parse(raw), [raw])
}

export function setServiceGroupCollapsed(account: number | undefined, id: string, collapsed: boolean): void {
  const storageKey = key(account)
  const next = new Set(parse(readRaw(storageKey)))
  if (collapsed) next.add(id)
  else next.delete(id)
  const raw = JSON.stringify([...next])
  try {
    localStorage.setItem(storageKey, raw)
    volatile.delete(storageKey)
  } catch {
    // Keep the choice for this tab when browser storage is blocked.
    volatile.set(storageKey, raw)
  }
  window.dispatchEvent(new Event(changed))
}
