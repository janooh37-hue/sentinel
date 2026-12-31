/**
 * Two fingers zoom a scrolling paper instead of the whole page. The point between
 * the fingers stays under them; one finger keeps scrolling natively.
 *
 * Put the handlers on the scroll container, with `touch-action: pan-x pan-y`.
 */
import { useCallback, useLayoutEffect, useRef } from 'react'

function distance(touches: React.TouchList): number {
  return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY)
}

interface Pinch {
  page: Element
  distance: number
  scale: number
  fx: number
  fy: number
  x: number
  y: number
}

// Find the page at the midpoint once per gesture. Viewer padding, empty
// space around a short page and the gaps between pages don't scale.
function pageAt(el: HTMLElement, y: number): Element | null {
  const pages = el.querySelector('[data-pdf-pages]')?.children
  if (!pages?.length) return el.querySelector('img')
  let lo = 0
  let hi = pages.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (pages[mid].getBoundingClientRect().bottom < y) lo = mid + 1
    else hi = mid
  }
  return pages[lo]
}

function align(el: HTMLElement, at: Pinch): void {
  if (!el.contains(at.page)) return
  const box = at.page.getBoundingClientRect()
  // Viewport deltas work in both directions, including negative RTL scrollLeft.
  el.scrollLeft += box.left + at.fx * box.width - at.x
  el.scrollTop += box.top + at.fy * box.height - at.y
}

export interface PinchHandlers {
  onTouchStart: (e: React.TouchEvent<HTMLElement>) => void
  onTouchMove: (e: React.TouchEvent<HTMLElement>) => void
  onTouchEnd: (e: React.TouchEvent<HTMLElement>) => void
  onTouchCancel: (e: React.TouchEvent<HTMLElement>) => void
}

export function usePinchZoom({ scrollRef, scale, setScale, min, max }: {
  scrollRef: React.RefObject<HTMLElement | null>
  scale: number
  setScale: (scale: number) => void
  min: number
  max: number
}): PinchHandlers {
  const start = useRef<Pinch | null>(null)
  const anchor = useRef<Pinch | null>(null)

  useLayoutEffect(() => {
    const el = scrollRef.current
    const at = anchor.current
    anchor.current = null
    if (el && at) align(el, at)
  }, [scale, scrollRef])

  const onTouchEnd = useCallback((e: React.TouchEvent<HTMLElement>): void => {
    if (e.touches.length < 2) start.current = null
  }, [])

  return {
    onTouchStart: (e) => {
      const el = scrollRef.current
      start.current = null
      if (!el || e.touches.length !== 2) return
      const x = (e.touches[0].clientX + e.touches[1].clientX) / 2
      const y = (e.touches[0].clientY + e.touches[1].clientY) / 2
      const page = pageAt(el, y)
      if (!page) return
      const box = page.getBoundingClientRect()
      if (!box.width || !box.height) return
      start.current = {
        page, distance: distance(e.touches), scale, x, y,
        fx: (x - box.left) / box.width,
        fy: (y - box.top) / box.height,
      }
    },
    onTouchMove: (e) => {
      const el = scrollRef.current
      const from = start.current
      if (!el || !from || from.distance === 0 || e.touches.length !== 2 || !el.contains(from.page)) return
      const next = Math.min(max, Math.max(min, from.scale * (distance(e.touches) / from.distance)))
      from.x = (e.touches[0].clientX + e.touches[1].clientX) / 2
      from.y = (e.touches[0].clientY + e.touches[1].clientY) / 2
      if (next === scale) {
        align(el, from)
        return
      }
      anchor.current = from
      setScale(next)
    },
    onTouchEnd,
    onTouchCancel: onTouchEnd,
  }
}
