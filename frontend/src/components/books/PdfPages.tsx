/**
 * PdfPages — the shared page stack for every pdf.js canvas viewer on the record
 * surfaces (the desk's `DocPdfCanvas`, the pane's `PaperCanvas`).
 *
 *  - Pages paint lazily: the ones near the viewport (IntersectionObserver),
 *    and only those. `eager` (print mode) paints every page, near ones first,
 *    and reports `onPainted` only once all of them have — a page that has
 *    not painted prints as a blank box.
 *  - Memory is bounded: a page that scrolls more than `FREE_MARGIN_PAGES`
 *    away from the near set is released (canvas zeroed, `page.cleanup()`) and
 *    repaints when it comes back. Nothing is released while `eager`, and
 *    everything is released on unmount / document change.
 *  - Zoom is CSS first: the boxes resize instantly and the existing bitmap
 *    scales with them; a debounced re-raster then repaints at
 *    `displayWidth × devicePixelRatio`, capped at ≈8 MP per page.
 *  - The document comes from the caller (see `lib/pdfDocCache`); this component
 *    never loads or destroys it.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'

import { cn } from '@/lib/utils'

export type PdfSizing =
  /** pages fill the container width */
  | { kind: 'fit' }
  /** the PDF's natural size at 1.5×, capped to the container */
  | { kind: 'natural' }
  /** an explicit CSS width in px (pane zoom) */
  | { kind: 'width'; px: number }

const FREE_MARGIN_PAGES = 2
const MAX_RASTER_PIXELS = 8_000_000
const RERASTER_DEBOUNCE_MS = 200
const NATURAL_SCALE = 1.5

interface PageSize {
  width: number
  height: number
}

/** Replace a page box's bitmap, zeroing the old canvas so its pixels are freed now, not at GC. */
function setBoxCanvas(box: HTMLElement, next: HTMLCanvasElement | null): void {
  const old = box.querySelector('canvas')
  if (old) {
    old.remove()
    old.width = 0
    old.height = 0
  }
  if (next) box.append(next)
}

/** Nearest ancestor that scrolls vertically, or null (the viewport). */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node)
    if (overflowY === 'auto' || overflowY === 'scroll') return node
  }
  return null
}

export interface PdfPagesProps {
  doc: PDFDocumentProxy
  sizing: PdfSizing
  className?: string
  pageClassName?: string
  /** Page boxes were laid out (or re-laid out); receives the first page's width at scale 1. */
  onLayout?: (naturalWidth: number) => void
  /** The page nearest the top of the viewport changed. */
  onCurrentPage?: (page: number, total: number) => void
  /**
   * Every page meant to paint has painted: the near pages — or, with `eager`,
   * all of them. Fires after each completed pass.
   */
  onPainted?: () => void
  /** Signing: report once each page has actually been in view with its bitmap drawn. */
  waitForEveryPage?: boolean
  /** Print mode: paint every page (never release one) before `onPainted`. */
  eager?: boolean
  /** A page could not be rendered. */
  onError?: (err: unknown) => void
}

export function PdfPages({
  doc,
  sizing,
  className,
  pageClassName,
  onLayout,
  onCurrentPage,
  onPainted,
  waitForEveryPage = false,
  eager = false,
  onError,
}: PdfPagesProps): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [pages, setPages] = useState<PDFPageProxy[]>([])
  const [sizes, setSizes] = useState<PageSize[]>([])
  const [visible, setVisible] = useState<number[]>([])
  const [measured, setMeasured] = useState<number | null>(typeof ResizeObserver === 'undefined' ? 0 : null)
  const [rasterWidth, setRasterWidth] = useState<number | null>(null)
  const painted = useRef(new Map<number, number>())
  const checkShown = useRef<((page: number) => void) | null>(null)

  const onLayoutRef = useRef(onLayout)
  const onCurrentPageRef = useRef(onCurrentPage)
  const onPaintedRef = useRef(onPainted)
  const onErrorRef = useRef(onError)
  useEffect(() => {
    onLayoutRef.current = onLayout
    onCurrentPageRef.current = onCurrentPage
    onPaintedRef.current = onPainted
    onErrorRef.current = onError
  })

  // 1 — page proxies + natural sizes (placeholders need the aspect ratio).
  useEffect(() => {
    const host = hostRef.current
    const painting = painted.current
    let cancelled = false
    let loaded: PDFPageProxy[] = []
    painting.clear()
    void (async () => {
      try {
        const list = await Promise.all(Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1)))
        if (cancelled) return
        loaded = list
        setPages(list)
        setSizes(
          list.map((p) => {
            const vp = p.getViewport({ scale: 1 })
            return { width: vp.width, height: vp.height }
          }),
        )
      } catch (err) {
        if (!cancelled) onErrorRef.current?.(err)
      }
    })()
    return () => {
      cancelled = true
      // Unmount / another document: free every bitmap and page resource now.
      painting.clear()
      host?.querySelectorAll<HTMLElement>('[data-pdf-page]').forEach((box) => setBoxCanvas(box, null))
      for (const page of loaded) page.cleanup()
    }
  }, [doc])

  // 2 — container width (fit / natural sizing).
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || sizing.kind === 'width' || typeof ResizeObserver === 'undefined') return
    // 0 = no layout yet (hidden host, jsdom): paint at the natural size, re-raster once it is measured.
    setMeasured(Math.round(host.clientWidth))
    const ro = new ResizeObserver((entries) => {
      setMeasured(Math.round(entries[0]?.contentRect.width ?? host.clientWidth))
    })
    ro.observe(host)
    return () => ro.disconnect()
  }, [sizing.kind])

  // CSS scale instantly, re-raster after the zoom settles (first value is immediate).
  const target = sizing.kind === 'width' ? sizing.px : measured
  useEffect(() => {
    if (target === null || target === rasterWidth) return
    const id = window.setTimeout(() => setRasterWidth(target), rasterWidth === null ? 0 : RERASTER_DEBOUNCE_MS)
    return () => window.clearTimeout(id)
  }, [target, rasterWidth])

  // 3 — which pages are near the viewport / which is "current".
  useEffect(() => {
    const host = hostRef.current
    if (!host || sizes.length === 0) return
    const boxes = Array.from(host.querySelectorAll<HTMLElement>('[data-pdf-page]'))
    const total = sizes.length
    if (typeof IntersectionObserver === 'undefined') {
      queueMicrotask(() => {
        setVisible(boxes.map((_, i) => i + 1))
        onCurrentPageRef.current?.(1, total)
      })
      return
    }
    const near = new Set<number>()
    const ratios = new Map<number, number>()
    let current = 0
    const pageOf = (el: Element): number => (el instanceof HTMLElement ? Number(el.dataset.pdfPage) : 0)
    let middleObserver: IntersectionObserver | undefined
    if (waitForEveryPage) {
      // A page margin peeking into view is not enough. A horizontal midpoint
      // works even if the zoomed page is several times taller than the viewer.
      const inView = new Set<number>()
      const seen = new Set<number>()
      host.querySelectorAll('[data-seen]').forEach((box) => box.removeAttribute('data-seen'))
      const check = (page: number): void => {
        if (!inView.has(page) || !painted.current.has(page) || seen.has(page)) return
        seen.add(page)
        host.querySelector(`[data-pdf-page="${page}"]`)?.setAttribute('data-seen', '')
        if (seen.size === total) {
          middleObserver?.disconnect()
          checkShown.current = null
          onPaintedRef.current?.()
        }
      }
      checkShown.current = check
      middleObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const box = entry.target.parentElement
          if (!box) continue
          const page = pageOf(box)
          if (entry.isIntersecting) {
            inView.add(page)
            check(page)
          } else inView.delete(page)
        }
      })
      host.querySelectorAll('[data-pdf-middle]').forEach((marker) => middleObserver?.observe(marker))
    }
    const nearObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) near.add(pageOf(e.target))
          else near.delete(pageOf(e.target))
        }
        setVisible([...near].sort((a, b) => a - b))
      },
      // rootMargin only widens the *root*: use the scroll container so pages just below the fold are "near".
      { root: scrollParent(host), rootMargin: '600px 0px' },
    )
    const countObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) ratios.set(pageOf(e.target), e.intersectionRatio)
        let best = 0
        let bestRatio = 0
        for (const [page, ratio] of [...ratios].sort((a, b) => a[0] - b[0])) {
          if (ratio > bestRatio) {
            best = page
            bestRatio = ratio
          }
        }
        if (best !== 0 && best !== current) {
          current = best
          onCurrentPageRef.current?.(best, total)
        }
      },
      { threshold: [0, 0.1, 0.25, 0.5, 0.75, 1] },
    )
    for (const box of boxes) {
      nearObserver.observe(box)
      countObserver.observe(box)
    }
    onCurrentPageRef.current?.(1, total)
    return () => {
      checkShown.current = null
      middleObserver?.disconnect()
      nearObserver.disconnect()
      countObserver.disconnect()
    }
  }, [sizes, waitForEveryPage])

  useLayoutEffect(() => {
    if (sizes.length > 0) onLayoutRef.current?.(sizes[0].width)
  }, [sizes, rasterWidth])

  // 4 — paint: the near pages first; with `eager` every other page after them.
  // Outside print mode, pages far from the near set are released first.
  const visibleKey = visible.join(',')
  useEffect(() => {
    const host = hostRef.current
    if (!host || pages.length === 0 || rasterWidth === null) return
    let cancelled = false
    let task: RenderTask | null = null
    const near = visibleKey === '' ? [] : visibleKey.split(',').map(Number)
    if (!eager && near.length > 0) {
      const keep = new Set<number>()
      for (const n of near) {
        for (let k = n - FREE_MARGIN_PAGES; k <= n + FREE_MARGIN_PAGES; k++) keep.add(k)
      }
      for (const n of Array.from(painted.current.keys())) {
        if (keep.has(n)) continue
        const farBox = host.querySelector<HTMLElement>(`[data-pdf-page="${n}"]`)
        if (farBox) setBoxCanvas(farBox, null)
        painted.current.delete(n)
        pages[n - 1]?.cleanup()
      }
    }
    const rest = eager ? pages.map((_, i) => i + 1).filter((n) => !near.includes(n)) : []
    const order = near.length === 0 && !eager ? [1] : [...near, ...rest]

    void (async () => {
      try {
        for (const n of order) {
          if (cancelled) return
          const box = host.querySelector<HTMLElement>(`[data-pdf-page="${n}"]`)
          const page = pages[n - 1]
          if (!box || !page) continue
          const base = page.getViewport({ scale: 1 })
          const cssWidth = rasterWidth > 0 ? rasterWidth : base.width * NATURAL_SCALE
          const target =
            sizing.kind === 'natural' ? Math.min(cssWidth, base.width * NATURAL_SCALE) : cssWidth
          if (painted.current.get(n) === Math.round(target)) continue
          const dpr = window.devicePixelRatio || 1
          const scale = Math.min(
            (target / base.width) * dpr,
            Math.sqrt(MAX_RASTER_PIXELS / (base.width * base.height)),
          )
          const viewport = page.getViewport({ scale })
          const canvas = document.createElement('canvas')
          canvas.width = Math.floor(viewport.width)
          canvas.height = Math.floor(viewport.height)
          canvas.style.display = 'block'
          canvas.style.width = '100%'
          canvas.style.height = '100%'
          const ctx = canvas.getContext('2d')
          if (!ctx) throw new Error('Canvas 2D context unavailable')
          task = page.render({ canvas, canvasContext: ctx, viewport })
          await task.promise
          task = null
          if (cancelled) {
            canvas.width = 0
            canvas.height = 0
            return
          }
          // Swap only once the new bitmap is ready: the old one keeps showing meanwhile.
          setBoxCanvas(box, canvas)
          painted.current.set(n, Math.round(target))
          checkShown.current?.(n)
        }
        if (!cancelled && !waitForEveryPage) onPaintedRef.current?.()
      } catch (err) {
        if (!cancelled && !(err instanceof Error && err.name === 'RenderingCancelledException')) {
          onErrorRef.current?.(err)
        }
      }
    })()

    return () => {
      cancelled = true
      try {
        task?.cancel()
      } catch {
        // a stub render task without cancel
      }
    }
  }, [pages, rasterWidth, visibleKey, sizing.kind, eager, waitForEveryPage])

  return (
    <div
      ref={hostRef}
      data-pdf-pages
      className={cn('flex flex-col items-center gap-3', className)}
      style={sizing.kind === 'width' ? { width: sizing.px } : { width: '100%' }}
    >
      {sizes.map((size, i) => (
        <div
          key={i}
          data-pdf-page={i + 1}
          className={cn(
            'relative overflow-hidden bg-white print:break-inside-avoid print:break-after-page last:print:break-after-auto',
            pageClassName,
          )}
          style={{
            width:
              sizing.kind === 'fit'
                ? '100%'
                : sizing.kind === 'width'
                  ? sizing.px
                  : `min(${Math.round(size.width * NATURAL_SCALE)}px, 100%)`,
            aspectRatio: `${size.width} / ${size.height}`,
          }}
        >
          {waitForEveryPage && <span aria-hidden data-pdf-middle className="pointer-events-none absolute inset-x-0 top-1/2 h-px" />}
        </div>
      ))}
    </div>
  )
}
