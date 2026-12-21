import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight, MoveHorizontal, RotateCw } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { base64ToBytes } from '@/lib/pdf'
import { getDocument } from '@/lib/pdfRuntime'

import { PasswordPrompt, PreviewNotice, PreviewPending, ZoomTools, previewBarClass, previewToolClass } from './PreviewControls'
import { PreviewError, type PreviewFailure } from './previewFormats'
import { usePreviewSize } from './usePreviewSize'

type Size = { width: number; height: number }
const MAX_PAGES = 5_000
const MAX_RASTER_PIXELS = 3_000_000
const PAGE_GAP = 12

interface LoadedPdf {
  document: PDFDocumentProxy
  first: Size
}

export default function PdfPreview({ blob, base64Url, embedded = false, slides = false, onReady, onFailure }: {
  blob?: Blob
  base64Url?: string
  embedded?: boolean
  slides?: boolean
  onReady?: () => void
  onFailure?: (reason: PreviewFailure) => void
}): React.JSX.Element {
  const [attempt, setAttempt] = useState(0)
  const [loaded, setLoaded] = useState<LoadedPdf | null>(null)
  const [failure, setFailure] = useState<PreviewFailure | null>(null)
  const [locked, setLocked] = useState<{ unlock: (password: string) => void; incorrect: boolean } | null>(null)
  const fail = useEffectEvent((reason: PreviewFailure) => {
    setFailure(reason)
    onFailure?.(reason)
  })

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let task: PDFDocumentLoadingTask | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const stopTimer = () => clearTimeout(timer)
    const deadline = () => {
      stopTimer()
      timer = setTimeout(() => {
        fail(task ? 'limit' : 'unavailable')
        controller.abort()
        void task?.destroy().catch(() => undefined)
      }, 25_000)
    }
    void (async () => {
      try {
        const data = blob ? new Uint8Array(await blob.arrayBuffer()) : await (async () => {
          // Vault previews still use the existing WebView/IDM-safe URL.
          deadline()
          const response = await fetch(base64Url ?? '', { credentials: 'same-origin', cache: 'no-store', signal })
          if (response.status === 401 || response.status === 403) throw new PreviewError('access')
          if (!response.ok || response.status === 204) throw new PreviewError('unavailable')
          const text = await response.text()
          if (!text) throw new PreviewError('unavailable')
          return base64ToBytes(text)
        })()
        signal.throwIfAborted()
        const header = new TextDecoder().decode(data.subarray(0, 1024))
        if (!header.includes('%PDF-')) throw new PreviewError('invalid')
        deadline()
        task = getDocument({ data, disableFontFace: true, enableXfa: false, maxImageSize: 20_000_000 })
        task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
          if (signal.aborted) return
          stopTimer()
          setLocked({
            incorrect: reason === 2,
            unlock: (password) => {
              setLocked(null)
              deadline()
              updatePassword(password)
            },
          })
        }
        const document = await task.promise
        if (!document.numPages) throw new PreviewError('invalid')
        if (document.numPages > MAX_PAGES) throw new PreviewError('limit')
        const first = (await document.getPage(1)).getViewport({ scale: 1 })
        if (!first.width || !first.height) throw new PreviewError('invalid')
        if (!signal.aborted) setLoaded({ document, first })
      } catch (error) {
        if (!signal.aborted) fail(error instanceof PreviewError ? error.reason : error instanceof TypeError && !task ? 'unavailable' : 'invalid')
      } finally {
        stopTimer()
      }
    })()
    return () => {
      controller.abort()
      stopTimer()
      // The loading task owns the worker/document in PDF.js 6.
      void task?.destroy().catch(() => undefined)
    }
  }, [blob, base64Url, attempt])

  if (failure) return <PreviewNotice reason={failure} onRetry={base64Url && failure === 'unavailable' ? () => {
    setFailure(null)
    setAttempt((value) => value + 1)
  } : undefined} />
  if (locked) return <PasswordPrompt invalid={locked.incorrect} onUnlock={locked.unlock} />
  if (!loaded) return <PreviewPending />
  return <PdfPages {...loaded} embedded={embedded} slides={slides} onReady={onReady} onFailure={(reason) => {
    setFailure(reason)
    onFailure?.(reason)
  }} />
}

function fittedSize(page: Size, bounds: Size, zoom: number, rotation: number): Size {
  const sideways = rotation % 180 !== 0
  const width = sideways ? page.height : page.width
  const height = sideways ? page.width : page.height
  const scale = Math.min(bounds.width / width, bounds.height / height) * zoom
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

function PdfPages({ document, first, embedded, slides, onReady, onFailure }: LoadedPdf & {
  embedded: boolean
  slides: boolean
  onReady?: () => void
  onFailure?: (reason: PreviewFailure) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const viewport = useRef<HTMLDivElement>(null)
  const size = usePreviewSize(viewport)
  const [zoom, setZoom] = useState(1)
  const [rotation, setRotation] = useState(0)
  // Fitting a whole sheet into a short detail panel makes the text unreadable.
  const [widthFit, setWidthFit] = useState(embedded)
  const [page, setPage] = useState(0)
  const [pageInput, setPageInput] = useState<string | null>(null)
  const count = document.numPages
  const width = Math.max(1, size.width - 2 * PAGE_GAP)
  const height = Math.max(1, size.height - 2 * PAGE_GAP)
  // Refit each page at its own aspect ratio, also after a viewport resize.
  // Still bound pathological tall/narrow pages before rasterization.
  const bounds = { width, height: widthFit ? Math.max(height, 4 * width) : height }
  const firstSize = fittedSize(first, bounds, zoom, rotation)
  // Give even a short or rotated page its own scroll position. Otherwise the
  // last page cannot reach the top and Next keeps selecting the same page.
  const rowHeight = Math.max(48, height) + 2 * PAGE_GAP
  // TanStack's hook owns an instance with mutable measurements. It is not
  // compatible with compiler memoization of reads on that instance.
  // eslint-disable-next-line react-hooks/incompatible-library
  const rows = useVirtualizer({
    count,
    getScrollElement: () => viewport.current,
    estimateSize: () => Math.max(rowHeight, firstSize.height + 2 * PAGE_GAP),
    overscan: 1,
    onChange(instance) {
      const current = instance.getVirtualItemForOffset((instance.scrollOffset ?? 0) + PAGE_GAP + 2)
      if (current) setPage(current.index)
    },
  })

  const restorePage = useEffectEvent(() => {
    rows.measure()
    if (size.width > 0) rows.scrollToIndex(page, { align: 'start' })
  })
  useEffect(() => {
    restorePage()
  }, [size.width, size.height, zoom, rotation, widthFit])

  function go(index: number): void {
    rows.scrollToIndex(Math.max(0, Math.min(count - 1, index)), { align: 'start' })
  }

  function fit(toWidth: boolean): void {
    setWidthFit(toWidth)
    setZoom(1)
  }

  function commitPage(): void {
    if (pageInput !== null && /^\d+$/.test(pageInput)) go(Number(pageInput) - 1)
    setPageInput(null)
  }

  return (
    <>
      <div className={`${previewBarClass} flex-wrap justify-center gap-y-0`}>
        {count > 1 && <div className="flex shrink-0 items-center gap-1">
          <button type="button" className={previewToolClass} disabled={page === 0} onClick={() => go(page - 1)} aria-label={t(slides ? 'ledger.viewer.previousSlide' : 'ledger.viewer.previousPage')}><ChevronLeft aria-hidden className="rtl:rotate-180" /></button>
          <span dir="ltr" className="inline-flex items-center gap-1">
          <input
            type="text"
            inputMode="numeric"
            dir="ltr"
            className="h-8 w-12 rounded-md border border-border bg-surface text-center text-base tabular-nums"
            aria-label={t(slides ? 'ledger.viewer.slideNumber' : 'ledger.viewer.pageNumber')}
            value={pageInput ?? String(page + 1)}
            maxLength={String(count).length}
            onChange={(event) => setPageInput(event.target.value.replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.charCodeAt(0) & 15)))}
            onBlur={commitPage}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              commitPage()
            }}
          />
          <bdi className="text-xs tabular-nums text-muted-foreground" dir="ltr">/ {count}</bdi>
          </span>
          <button type="button" className={previewToolClass} disabled={page >= count - 1} onClick={() => go(page + 1)} aria-label={t(slides ? 'ledger.viewer.nextSlide' : 'ledger.viewer.nextPage')}><ChevronRight aria-hidden className="rtl:rotate-180" /></button>
        </div>}
        {count > 1 && <span className="mx-2 hidden h-5 border-s border-hairline sm:block" aria-hidden />}
        <ZoomTools zoom={zoom} onZoom={setZoom} onFit={() => fit(false)}>
          <button type="button" className={`${previewToolClass} aria-pressed:bg-primary/10 aria-pressed:text-primary`} aria-label={t('viewer.fitWidth')} title={t('viewer.fitWidth')} aria-pressed={widthFit} onClick={() => fit(true)}>
            <MoveHorizontal aria-hidden /><span className="hidden md:inline">{t('viewer.fitWidth')}</span>
          </button>
          <button type="button" className={previewToolClass} aria-label={t('ledger.viewer.rotate')} title={t('ledger.viewer.rotate')} onClick={() => setRotation((r) => (r + 90) % 360)}>
            <RotateCw aria-hidden />
          </button>
        </ZoomTools>
      </div>
      <div ref={viewport} dir="ltr" role="region" aria-label={t(slides ? 'ledger.viewer.slides' : 'ledger.viewer.pages')} tabIndex={0} className={`min-h-0 flex-1 overflow-auto ${embedded ? '' : 'overscroll-contain'}`}>
        {size.width > 0 && (
          <div className="relative" style={{ height: rows.getTotalSize() }}>
            {rows.getVirtualItems().map((row) => (
              <div key={row.key} data-index={row.index} ref={rows.measureElement} className="absolute left-0 top-0 flex w-max min-w-full items-center justify-center" style={{ minHeight: rowHeight, padding: PAGE_GAP, transform: `translateY(${row.start}px)` }}>
                <PdfRaster document={document} number={row.index + 1} first={first} bounds={bounds} zoom={zoom} rotation={rotation} onReady={onReady} onFailure={onFailure} />
              </div>
            ))}
          </div>
        )}
      </div>
      {slides && <SlideStrip document={document} first={first} active={page} onSelect={go} />}
    </>
  )
}

function SlideStrip({ document, first, active, onSelect }: LoadedPdf & { active: number; onSelect: (index: number) => void }): React.JSX.Element {
  const { t } = useTranslation()
  const scroll = useRef<HTMLDivElement>(null)
  // eslint-disable-next-line react-hooks/incompatible-library
  const columns = useVirtualizer({ count: document.numPages, horizontal: true, getScrollElement: () => scroll.current, estimateSize: () => 98, overscan: 1 })
  useEffect(() => { columns.scrollToIndex(active, { align: 'auto' }) }, [active, columns])
  return (
    <div ref={scroll} className="h-24 shrink-0 overflow-x-auto overflow-y-hidden border-t border-hairline bg-surface" dir="ltr" role="region" aria-label={t('ledger.viewer.slideStrip')}>
      <div className="relative h-full" style={{ width: columns.getTotalSize() }}>
        {columns.getVirtualItems().map((column) => (
          <button key={column.key} type="button" aria-pressed={active === column.index} aria-label={t('ledger.viewer.slideLabel', { number: column.index + 1 })} onClick={() => onSelect(column.index)} className="absolute left-1 top-1 flex h-[82px] w-[90px] flex-col items-center justify-center gap-0.5 rounded-md border border-hairline text-xs tabular-nums text-muted-foreground hover:bg-surface-tinted aria-pressed:border-primary aria-pressed:text-primary" style={{ transform: `translateX(${column.start}px)` }}>
            <PdfRaster document={document} number={column.index + 1} first={first} bounds={{ width: 80, height: 57 }} zoom={1} />
            {column.index + 1}
          </button>
        ))}
      </div>
    </div>
  )
}

function PdfRaster({ document, number, first, bounds, zoom, rotation = 0, onReady, onFailure }: LoadedPdf & {
  rotation?: number
  number: number
  bounds: Size
  zoom: number
  onReady?: () => void
  onFailure?: (reason: PreviewFailure) => void
}): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [measured, setMeasured] = useState<Size | null>(null)
  const { width, height } = fittedSize(measured ?? first, bounds, zoom, rotation)
  const ready = useEffectEvent(() => onReady?.())
  const fail = useEffectEvent(() => onFailure?.('invalid'))

  useEffect(() => {
    const node = canvas.current
    if (!node) return
    let alive = true
    let task: RenderTask | undefined
    let page: PDFPageProxy | undefined
    const timer = setTimeout(() => { if (alive) { task?.cancel(); fail() } }, 20_000)
    void (async () => {
      try {
        page = await document.getPage(number)
        if (!alive) return
        const unit = page.getViewport({ scale: 1 })
        if (!Number.isFinite(unit.width) || !Number.isFinite(unit.height) || unit.width <= 0 || unit.height <= 0) throw new PreviewError('invalid')
        setMeasured((old) => old?.width === unit.width && old.height === unit.height ? old : { width: unit.width, height: unit.height })
        const display = fittedSize(unit, { width: bounds.width, height: bounds.height }, zoom, rotation)
        // Cap the raster, not the CSS zoom, so zooming cannot allocate a giant bitmap.
        const dpr = Math.min(2, Math.sqrt(MAX_RASTER_PIXELS / (display.width * display.height)))
        const viewport = page.getViewport({
          rotation: (page.rotate + rotation) % 360,
          scale: display.width / (rotation % 180 ? unit.height : unit.width) * dpr,
        })
        node.width = Math.max(1, Math.floor(viewport.width))
        node.height = Math.max(1, Math.floor(viewport.height))
        task = page.render({ canvas: node, viewport, background: 'white' })
        await task.promise
        if (alive) ready()
      } catch {
        if (alive) fail()
      } finally {
        clearTimeout(timer)
        if (!alive) page?.cleanup()
      }
    })()
    return () => {
      alive = false
      clearTimeout(timer)
      task?.cancel()
      node.width = 0
      node.height = 0
      page?.cleanup()
    }
  }, [document, number, bounds.width, bounds.height, zoom, rotation])

  return <canvas ref={canvas} aria-hidden="true" className="block max-w-none shrink-0 bg-white shadow-md" style={{ width, height }} />
}
