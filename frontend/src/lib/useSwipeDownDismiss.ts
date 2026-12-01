import { useRef, type TouchEventHandler } from 'react'

/** Attach only to a sheet's header/grabber so content retains normal scrolling. */
export function useSwipeDownDismiss(onDismiss: () => void): {
  onTouchStart: TouchEventHandler<HTMLElement>
  onTouchEnd: TouchEventHandler<HTMLElement>
  onTouchCancel: TouchEventHandler<HTMLElement>
} {
  const start = useRef<{ x: number; y: number; id: number } | null>(null)
  return {
    onTouchStart: (event) => {
      const touch = event.touches[0]
      start.current = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, id: touch.identifier } : null
    },
    onTouchEnd: (event) => {
      const origin = start.current
      start.current = null
      if (!origin) return
      const touch = Array.from(event.changedTouches).find((item) => item.identifier === origin.id)
      if (!touch) return
      const dy = touch.clientY - origin.y
      if (dy > 64 && dy > Math.abs(touch.clientX - origin.x)) onDismiss()
    },
    onTouchCancel: () => { start.current = null },
  }
}
