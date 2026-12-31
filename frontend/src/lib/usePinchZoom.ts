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

/** How far `scrollLeft` is from counting from the left edge: right to left it runs from 0 down. */
function leftOffset(el: HTMLElement): number {
  return getComputedStyle(el).direction === 'rtl' ? el.scrollWidth - el.clientWidth : 0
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
  const start = useRef<{ distance: number; scale: number; fx: number; fy: number } | null>(null)
  const anchor = useRef<{ fx: number; fy: number; x: number; y: number } | null>(null)

  useLayoutEffect(() => {
    const el = scrollRef.current
    const at = anchor.current
    anchor.current = null
    if (!el || !at) return
    el.scrollLeft = at.fx * el.scrollWidth - at.x - leftOffset(el)
    el.scrollTop = at.fy * el.scrollHeight - at.y
  }, [scale, scrollRef])

  const onTouchEnd = useCallback((e: React.TouchEvent<HTMLElement>): void => {
    if (e.touches.length < 2) start.current = null
  }, [])

  return {
    onTouchStart: (e) => {
      const el = scrollRef.current
      if (!el || e.touches.length !== 2) return
      const box = el.getBoundingClientRect()
      const x = (e.touches[0].clientX + e.touches[1].clientX) / 2 - box.left
      const y = (e.touches[0].clientY + e.touches[1].clientY) / 2 - box.top
      start.current = {
        distance: distance(e.touches), scale,
        fx: (el.scrollLeft + leftOffset(el) + x) / el.scrollWidth,
        fy: (el.scrollTop + y) / el.scrollHeight,
      }
    },
    onTouchMove: (e) => {
      const el = scrollRef.current
      const from = start.current
      if (!el || !from || from.distance === 0 || e.touches.length !== 2) return
      const next = Math.min(max, Math.max(min, from.scale * (distance(e.touches) / from.distance)))
      if (next === scale) return
      const box = el.getBoundingClientRect()
      const x = (e.touches[0].clientX + e.touches[1].clientX) / 2 - box.left
      const y = (e.touches[0].clientY + e.touches[1].clientY) / 2 - box.top
      anchor.current = { fx: from.fx, fy: from.fy, x, y }
      setScale(next)
    },
    onTouchEnd,
    onTouchCancel: onTouchEnd,
  }
}
