import { useLocation, useNavigationType } from 'react-router-dom'

/** A restored tab must not create a receipt or transfer recall authority. */
export function usePassiveRestore() {
  const action = useNavigationType()
  const location = useLocation()
  if (action !== 'POP') return false
  const entry = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined
  if (!entry) return false
  if (entry.type === 'back_forward') return true
  if (entry.type !== 'reload') return false
  const loaded = new URL(entry.name)
  return loaded.pathname === location.pathname && loaded.search === location.search
}
