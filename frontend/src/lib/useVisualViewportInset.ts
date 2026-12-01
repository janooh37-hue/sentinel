import { useEffect, useState } from 'react'

interface ViewportInset {
  viewportHeight: number | null
  keyboardOffset: number
  offsetTop: number
}

const EMPTY: ViewportInset = { viewportHeight: null, keyboardOffset: 0, offsetTop: 0 }

/** Visible viewport in layout CSS pixels; pinch zoom must not look like a keyboard. */
export function useVisualViewportInset(active: boolean): ViewportInset {
  const [inset, setInset] = useState<ViewportInset>(EMPTY)
  useEffect(() => {
    const viewport = window.visualViewport
    if (!active || !viewport) return
    const update = () => {
      const next = viewport.scale !== 1 ? EMPTY : {
        viewportHeight: viewport.height,
        keyboardOffset: Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop),
        offsetTop: Math.max(0, Math.round(viewport.offsetTop)),
      }
      setInset((previous) =>
        previous.viewportHeight === next.viewportHeight
        && previous.keyboardOffset === next.keyboardOffset
        && previous.offsetTop === next.offsetTop
          ? previous : next)
    }
    update()
    viewport.addEventListener('resize', update)
    viewport.addEventListener('scroll', update)
    return () => {
      viewport.removeEventListener('resize', update)
      viewport.removeEventListener('scroll', update)
    }
  }, [active])
  return active ? inset : EMPTY
}
