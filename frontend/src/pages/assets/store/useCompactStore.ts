import { useSyncExternalStore } from 'react'

let query: MediaQueryList | undefined

function compactQuery() {
  return query ??= window.matchMedia('(max-width: 767px), (pointer: coarse) and (max-height: 500px)')
}

function subscribe(onChange: () => void) {
  const media = compactQuery()
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

/** Phone widths and short touch viewports only; keep the desktop layout otherwise. */
export function useCompactStore() {
  return useSyncExternalStore(subscribe, () => compactQuery().matches, () => false)
}
