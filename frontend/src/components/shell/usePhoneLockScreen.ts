import { useEffect, useState } from 'react'

// Match the phone bar at narrow widths, including short touch-only landscape
// viewports that use TopNav. Neither the keyboard nor text size changes the mode.
const PHONE_LOCK_QUERY = '(max-width: 767px), (pointer: coarse) and (orientation: landscape) and (max-width: 1023px) and (max-height: 540px)'

export function usePhoneLockScreen(): boolean {
  const [phone, setPhone] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(PHONE_LOCK_QUERY).matches,
  )
  useEffect(() => {
    const query = window.matchMedia(PHONE_LOCK_QUERY)
    const onChange = (): void => setPhone(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return phone
}
