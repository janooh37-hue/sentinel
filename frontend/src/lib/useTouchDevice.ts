import { useEffect, useState } from 'react'

const TOUCH_QUERY = '(pointer: coarse)'

/** A phone or tablet: the device a person points at a paper. A computer is not, whatever its window size. */
export function useTouchDevice(): boolean {
  const [touch, setTouch] = useState(() => window.matchMedia(TOUCH_QUERY).matches)
  useEffect(() => {
    const query = window.matchMedia(TOUCH_QUERY)
    const onChange = (): void => setTouch(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return touch
}
