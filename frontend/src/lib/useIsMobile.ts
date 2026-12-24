import { useEffect, useState } from 'react'

const MOBILE_QUERY = '(max-width: 767px)'

/** True below the `md` breakpoint (768px). SSR-safe default: false. */
export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches,
  )
  useEffect(() => {
    if (typeof window === 'undefined') return
    const mql = window.matchMedia(MOBILE_QUERY)
    // Printing evaluates the query against the paper width. Following it would
    // tear down the desktop shell and remount the page behind the print dialog.
    const onChange = (): void => {
      if (!window.matchMedia('print').matches) setIsMobile(mql.matches)
    }
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])
  return isMobile
}
