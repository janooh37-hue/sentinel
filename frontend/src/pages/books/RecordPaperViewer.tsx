/**
 * Film-strip paper viewer for the Records pane (design locked off
 * docs/prototypes/records-redesign-2026-06-10/final-records.html).
 *
 * - A version bar picks the paper (signed / original / imported / attachment
 *   N) from a dropdown, adds supporting pages to the record's own PDF beside
 *   it, and files a returned scan at the far end (both parent-routed, never
 *   the same door). Below it, the page strip shows the chosen paper's pages
 *   (click scrolls to the page) with "＋ Add page" and per-page delete on
 *   uploaded versions only; the generated original is read-only.
 * - PDF documents come from `lib/pdfDocCache` (zoom and paper switches never
 *   refetch); pages are lazy aspect-correct placeholders (`PdfPages`) painted
 *   at the displayed width — a CSS scale first, then a debounced re-raster.
 *   Images load as plain <img>.
 * - Fit = the viewer's own container width minus padding (ResizeObserver);
 *   zoom 60–240% scales that, so the scroll container overflows naturally;
 *   grab-to-pan via pointer capture.
 * - `mode` picks the chrome: 'pane' (strip + light toolbar), 'overlay'
 *   (full preview, dark toolbar with the paper switcher) or 'dialog'
 *   (approvals preview, dark toolbar; the strip appears only when there is more
 *   than one paper) or 'stage' (the signing run: nothing but the paper on a light
 *   ground, with its few tools floating beside it and the zoom remembered from
 *   paper to paper; on a phone the paper fills the width and two fingers zoom it).
 *
 * Lazy-loaded by the page (default export) so pdf.js ships in its own chunk.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { ArrowDown, Download, FilePlus2, FileText, Loader2, Maximize2, MoreHorizontal, Minus, Plus, RefreshCw, Trash2, Upload, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { DocumentState } from '@/components/books/DocumentState'
import { documentErrorKind } from '@/components/books/documentError'
import { PdfPages } from '@/components/books/PdfPages'
import { interceptPwaFileClick } from '@/lib/pwaFileTransfer'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Hint } from '@/components/ui/hint'
import { IconAction } from '@/components/ui/icon-action'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { leasePdfUrl, type PdfDocLease } from '@/lib/pdfDocCache'
import { useIsMobile } from '@/lib/useIsMobile'
import { useLocalStorage } from '@/lib/useLocalStorage'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { usePinchZoom } from '@/lib/usePinchZoom'
import { cn } from '@/lib/utils'

import { cachedThumb, loadThumb, type ThumbInfo } from './recordPaperThumbs'
import { paperKey, type Paper, type PaperKey } from './recordPapers'
import { paperLabels } from './recordPaperLabels'
import { PaperSwitcher } from './record/DeskToolbar'

/** Horizontal padding (px) around the page inside the Books scroll container. */
const PAPER_PADDING = 32
/** Below this container width Replace / Delete collapse into a ⋯ menu. */
const NARROW_TOOLBAR = 420

export type RecordPaperViewerMode = 'pane' | 'overlay' | 'dialog' | 'stage'

/** The widest a paper is shown at Fit on the stage. */
const STAGE_PAPER_MAX = 900
/** Room kept on both sides of the paper, so that the stage's tools stand beside it and never over it. */
const STAGE_GUTTER = 136
const STAGE_ZOOM_KEY = 'gssg.books.sign.zoom'

/** The record page's zoom keys, for the stage's tools. */
function StageKeys({ onZoomIn, onZoomOut, onFit }: { onZoomIn: () => void; onZoomOut: () => void; onFit: () => void }): null {
  useShortcutAction('zoomIn', onZoomIn)
  useShortcutAction('zoomOut', onZoomOut)
  useShortcutAction('zoomFit', onFit)
  return null
}

type DocState =
  | { kind: 'loading' }
  | { kind: 'loaded'; doc: PDFDocumentProxy }
  | { kind: 'error'; error: unknown }

interface PaperCanvasCallbacks {
  onNaturalWidth?: (width: number) => void
  /** total pages once known (an image is one page) */
  onPageCount?: (count: number) => void
  /** the page nearest the top of the viewport (1-based) */
  onCurrentPage?: (page: number) => void
  /** The pages in view are drawn (true), or the paper failed (false). */
  onShown?: (shown: boolean) => void
}

/** Renders one paper (PDF pages stacked, or an image) at `width` px. */
function PaperCanvas({ paper, width, onNaturalWidth, onPageCount, onCurrentPage, onShown }: { paper: Paper; width: number } & PaperCanvasCallbacks): React.JSX.Element {
  useEffect(() => {
    if (!paper.isPdf) onPageCount?.(1)
  }, [paper.isPdf, onPageCount])
  if (!paper.isPdf) {
    return <img src={paper.url} alt={paper.filename} style={{ width }} onLoad={(event) => { onNaturalWidth?.(event.currentTarget.naturalWidth); onShown?.(true) }} onError={() => onShown?.(false)} className="block shadow-md" draggable={false} />
  }
  return <PdfPaper key={paper.url} url={paper.url} width={width} onNaturalWidth={onNaturalWidth} onPageCount={onPageCount} onCurrentPage={onCurrentPage} onShown={onShown} />
}

function PdfPaper({ url, width, onNaturalWidth, onPageCount, onCurrentPage, onShown }: { url: string; width: number } & PaperCanvasCallbacks): React.JSX.Element {
  const [state, setState] = useState<DocState>({ kind: 'loading' })
  // Retry bumps this; a failed load is never cached, so the effect refetches.
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    let lease: PdfDocLease | null = null
    leasePdfUrl(url, controller.signal).then(
      (l) => {
        // Cleanup ran between the lease resolving and this callback: nobody
        // will release it, so do it here (else the cache slot is pinned forever).
        if (controller.signal.aborted) {
          l.release()
          return
        }
        lease = l
        setState({ kind: 'loaded', doc: l.doc })
        onPageCount?.(l.doc.numPages)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setState({ kind: 'error', error })
        onShown?.(false)
      },
    )
    return () => {
      controller.abort()
      lease?.release()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the callbacks only report; a new one must not refetch
  }, [url, nonce])

  if (state.kind === 'loading') {
    return <DocumentState kind="loading" className="min-h-[160px]" />
  }
  if (state.kind === 'error') {
    const kind = documentErrorKind(state.error)
    return (
      <DocumentState
        kind={kind}
        className="min-h-[200px]"
        openUrl={url}
        onRetry={
          kind === 'error'
            ? () => {
                setState({ kind: 'loading' })
                setNonce((n) => n + 1)
              }
            : undefined
        }
      />
    )
  }
  return (
    <PdfPages
      doc={state.doc}
      sizing={{ kind: 'width', px: width }}
      pageClassName="shadow-[0_2px_8px_rgba(13,40,69,.18)]"
      onLayout={onNaturalWidth}
      onCurrentPage={onCurrentPage}
      waitForEveryPage={onShown !== undefined}
      onPainted={() => onShown?.(true)}
      onError={(error) => { setState({ kind: 'error', error }); onShown?.(false) }}
    />
  )
}

// ---------------------------------------------------------------------------
// Page thumbnails (cached per page; built lazily, one at a time)

function usePageThumb(paper: Paper, page: number, visible: boolean): ThumbInfo | null {
  const [, force] = useState(0)
  const url = paper.url
  const isPdf = paper.isPdf
  const cached = cachedThumb(url, page)
  useEffect(() => {
    if (!isPdf || !visible || cachedThumb(url, page)) return
    const controller = new AbortController()
    loadThumb(url, controller.signal, page).then(
      () => {
        if (!controller.signal.aborted) force((n) => n + 1)
      },
      () => {
        // A thumbnail is decoration: fall back to the file icon.
      },
    )
    return () => controller.abort()
  }, [url, isPdf, page, visible])
  return isPdf ? (cached ?? null) : { src: url, pages: 1 }
}

function PageThumb({
  paper,
  page,
  active,
  onSelect,
  onDelete,
}: {
  paper: Paper
  /** 1-based */
  page: number
  active: boolean
  onSelect: () => void
  onDelete?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [visible, setVisible] = useState(false)
  // Only a frame that scrolled into view builds its thumbnail; once seen it stays eligible.
  useEffect(() => {
    const el = buttonRef.current
    if (!el || visible) return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setVisible(true)
    })
    io.observe(el)
    return () => io.disconnect()
  }, [visible])
  const thumb = usePageThumb(paper, page, visible)
  return (
    <div className="relative w-14 shrink-0">
      <button
        ref={buttonRef}
        type="button"
        aria-pressed={active}
        onClick={onSelect}
        className="flex w-full flex-col items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          className={cn(
            'relative grid aspect-[210/297] w-full place-items-center overflow-hidden rounded-[3px] border-2 bg-surface text-faint transition-colors motion-reduce:transition-none',
            active ? 'border-primary' : 'border-border',
          )}
        >
          {thumb?.src ? (
            <img src={thumb.src} alt="" draggable={false} className="h-full w-full object-cover object-top" />
          ) : (
            <FileText className="h-5 w-5" strokeWidth={1.6} aria-hidden />
          )}
        </span>
        <span className={cn('w-full truncate text-center text-[0.6875rem] leading-tight', active ? 'font-bold text-primary' : 'text-muted-foreground')}>
          {t('books.pane.pageN', { n: page })}
        </span>
      </button>
      {onDelete && (
        <Hint label={t('books.pane.deletePage', { n: page })}>
          <button
            type="button"
            aria-label={t('books.pane.deletePage', { n: page })}
            onClick={onDelete}
            className="absolute -end-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full border border-hairline bg-surface text-muted-foreground shadow-sm transition-colors hover:border-destructive hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none pointer-coarse:h-7 pointer-coarse:w-7"
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        </Hint>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------

export function RecordPaperViewer({
  papers,
  selectedKey,
  onSelectKey,
  mode,
  initialFit,
  compact = false,
  onOpenFull,
  onClose,
  emptySlot,
  onDeletePaper,
  onReplacePaper,
  onUpload,
  uploadBusy = false,
  onAddToPdf,
  onAddPages,
  onDeletePage,
  pagesBusy = false,
  onPaperShown,
  unseen = false,
}: {
  papers: Paper[]
  /** key of the selected paper; falls back to the first paper when absent */
  selectedKey: PaperKey | null
  onSelectKey: (key: PaperKey) => void
  mode: RecordPaperViewerMode
  /** Books fit without enlarging beyond actual size until manually zoomed. Records keep their existing relative zoom. */
  initialFit?: 'width'
  /** Reuse the toolbar paper switcher instead of the tall thumbnail strip. */
  compact?: boolean
  onOpenFull?: () => void
  onClose?: () => void
  /** parent-provided empty state when papers.length === 0 */
  emptySlot?: React.ReactNode
  /** request delete of a scan/signed paper (parent shows confirm + calls the API) */
  onDeletePaper?: (paper: Paper) => void
  /** request replace of a scan/signed paper (parent opens a file picker) */
  onReplacePaper?: (paper: Paper) => void
  /** Reference-matched scan intake, distinct from editing the generated PDF. */
  onUpload?: () => void
  uploadBusy?: boolean
  /** Supporting pages for the record's own PDF (parent opens the included-papers
   * workspace). Pane only, and only while the parent says that PDF is the paper shown. */
  onAddToPdf?: () => void
  /** append pages to an uploaded version (parent opens a file picker) */
  onAddPages?: (paper: Paper) => void
  /** remove one 0-based page of an uploaded version (parent confirms) */
  onDeletePage?: (paper: Paper, page: number) => void
  pagesBusy?: boolean
  /** The paper at this URL is drawn on screen, or no longer is because it failed. */
  onPaperShown?: (url: string, shown: boolean) => void
  /** Stage: part of the paper has not been in view yet, so it cannot be signed. Says so, and scrolls on when pressed. */
  unseen?: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const addToPdfHintId = useId()
  const isStage = mode === 'stage'
  const isOverlay = mode === 'overlay' || mode === 'dialog'
  const [zoom, setZoom] = useState<number | null>(initialFit === 'width' ? null : 1)
  const [naturalSize, setNaturalSize] = useState<{ url: string; width: number } | null>(null)
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)
  const panState = useRef<{ x: number; y: number; active: boolean }>({ x: 0, y: 0, active: false })
  const [canPan, setCanPan] = useState(false)
  const [grabbing, setGrabbing] = useState(false)

  const paper = papers.find((p) => paperKey(p) === selectedKey) ?? papers[0]
  const activeKey = paper ? paperKey(paper) : null
  const [prevActiveKey, setPrevActiveKey] = useState(activeKey)
  if (prevActiveKey !== activeKey) {
    setPrevActiveKey(activeKey)
    if (initialFit !== 'width') setZoom(1)
  }

  const url = paper?.url
  const onNaturalWidth = useCallback((width: number): void => {
    if (!url || width <= 0) return
    setNaturalSize((previous) => previous?.url === url && previous.width === width ? previous : { url, width })
  }, [url])
  const naturalWidth = naturalSize?.url === url ? naturalSize?.width ?? 0 : 0
  const [pageInfo, setPageInfo] = useState<{ url: string; count: number } | null>(null)
  const onPageCount = useCallback((count: number): void => {
    if (!url) return
    setPageInfo({ url, count })
  }, [url])
  const pageCount = pageInfo && pageInfo.url === url ? pageInfo.count : 0
  const [currentPage, setCurrentPage] = useState(1)
  const [prevUrl, setPrevUrl] = useState(url)
  if (prevUrl !== url) {
    setPrevUrl(url)
    setCurrentPage(1)
  }
  // Fit width = this container's own width minus padding.
  useLayoutEffect(() => {
    const el = canvasRef.current
    if (!el) return
    setContainerWidth(Math.round(el.clientWidth))
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth
      setContainerWidth(Math.round(w))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const isMobile = useIsMobile()
  // The stage is a whole page: every phone counts, however wide.
  const narrow = isStage ? isMobile : containerWidth > 0 && containerWidth < NARROW_TOOLBAR
  // A phone gives the paper every pixel it can.
  const edgeToEdge = (isOverlay || isStage) && narrow
  const fitWidth = Math.min(Math.max(0, containerWidth - (edgeToEdge ? 0 : isStage ? STAGE_GUTTER : PAPER_PADDING)), isStage ? STAGE_PAPER_MAX : Infinity)
  // A size that suits this reader suits the next paper too. A phone starts each paper at full width.
  const [stageZoom, setStageZoom] = useLocalStorage<unknown>(STAGE_ZOOM_KEY, 1)
  const remembered = isStage && !edgeToEdge
  const scale = remembered ? (typeof stageZoom === 'number' && stageZoom >= 0.5 && stageZoom <= 3 ? stageZoom : 1) : initialFit === 'width' ? (zoom ?? (naturalWidth > 0 ? Math.min(1, fitWidth / naturalWidth) : 1)) : (zoom ?? 1)
  const paperWidth = initialFit === 'width' && naturalWidth > 0 ? naturalWidth * scale : fitWidth * (initialFit === 'width' ? 1 : scale)
  const labels = paperLabels(t, papers)
  const labelOf = (p: Paper): string => labels[papers.indexOf(p)] ?? ''

  const minZoom = initialFit === 'width' ? 0.1 : isOverlay || isStage ? 0.5 : 0.6
  const maxZoom = isOverlay || isStage ? 3 : 2.4
  const step = isOverlay ? 0.25 : 0.2
  const zoomTo = remembered ? setStageZoom : setZoom
  const zoomBy = (delta: number): void => zoomTo(Math.min(maxZoom, Math.max(minZoom, +(scale + delta).toFixed(2))))

  const pinch = usePinchZoom({ scrollRef: canvasRef, scale, setScale: zoomTo, min: edgeToEdge ? 1 : minZoom, max: maxZoom })

  const measureOverflow = useCallback((): void => {
    const cv = canvasRef.current
    if (!cv) return
    setCanPan(cv.scrollWidth > cv.clientWidth + 2 || cv.scrollHeight > cv.clientHeight + 2)
  }, [])
  useEffect(() => {
    measureOverflow()
    const id = window.setTimeout(measureOverflow, 450) // after pdf render settles
    return () => window.clearTimeout(id)
  }, [scale, activeKey, papers, containerWidth, measureOverflow])

  // A file that arrives late grows the content, and nothing else.
  useEffect(() => {
    const content = canvasRef.current?.firstElementChild
    if (!content || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measureOverflow)
    ro.observe(content)
    return () => ro.disconnect()
  }, [measureOverflow])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    const cv = canvasRef.current
    // A finger scrolls natively; only a mouse needs the drag.
    if (!cv || !canPan || e.pointerType === 'touch') return
    panState.current = { x: e.clientX, y: e.clientY, active: true }
    cv.setPointerCapture(e.pointerId)
    setGrabbing(true)
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const cv = canvasRef.current
    if (!cv || !panState.current.active) return
    cv.scrollLeft -= e.clientX - panState.current.x
    cv.scrollTop -= e.clientY - panState.current.y
    panState.current.x = e.clientX
    panState.current.y = e.clientY
  }
  const endPan = (): void => {
    panState.current.active = false
    setGrabbing(false)
  }

  const manageable = paper && (paper.kind === 'scan' || paper.kind === 'signed')
  const canReplace = !!onReplacePaper && manageable
  const canDelete = !!onDeletePaper && manageable
  const canAddPages = !!onAddPages && !!manageable
  // While a page edit runs, the shown thumbnails are stale: a second delete
  // would target a shifted page index on the server.
  const canDeletePage = !!onDeletePage && !!manageable && pageCount > 1 && !pagesBusy
  // The version bar (which paper + the one upload door) and the page strip
  // (pages of that paper + "Add page") live above the toolbar in pane/dialog;
  // the overlay and compact desks keep their toolbar switcher.
  const stripMode = !compact && mode !== 'overlay' && !isStage
  const showAddToPdf = !!onAddToPdf && !!paper && mode === 'pane'
  const showVersionBar = stripMode && (papers.length > 1 || showAddToPdf || (!!onUpload && mode === 'pane'))
  const showPages = stripMode && !!paper && (pageCount > 1 || canAddPages)
  /** On by most of a screen, but never past the middle of a page not seen yet: that is what counts it as seen. */
  const showUnseen = (): void => {
    const el = canvasRef.current
    if (!el) return
    const middle = el.querySelector('[data-pdf-page]:not([data-seen]) [data-pdf-middle]')
    const box = el.getBoundingClientRect()
    const toMiddle = middle ? middle.getBoundingClientRect().top - box.top - box.height / 2 : Infinity
    el.scrollBy({
      top: Math.min(box.height * 0.8, toMiddle),
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    })
  }
  const goToPage = (page: number): void => {
    setCurrentPage(page)
    canvasRef.current
      ?.querySelector<HTMLElement>(`[data-pdf-page="${page}"]`)
      ?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', isOverlay && 'h-full', isStage && 'relative')}>
      {showVersionBar && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-surface px-3 py-1.5">
          {papers.length > 0 && (
            <label className="flex min-w-0 flex-1 basis-48 items-center gap-2 text-[0.75em] font-semibold text-muted-foreground">
              <span className="shrink-0">{t('books.pane.version')}</span>
              <Select value={activeKey ?? undefined} onValueChange={(key) => onSelectKey(key as PaperKey)}>
                <SelectTrigger className="h-8 min-w-0 max-w-64 flex-1 text-[1em] font-semibold pointer-coarse:h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {papers.map((p) => (
                    <SelectItem key={paperKey(p)} value={paperKey(p)}>
                      {labelOf(p)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          {showAddToPdf && (
            <>
              <Hint label={t('books.record.hint.pdf')}>
                <button
                  type="button"
                  aria-describedby={addToPdfHintId}
                  onClick={onAddToPdf}
                  className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-primary/30 bg-primary-soft px-2.5 text-xs font-semibold text-primary transition-colors hover:border-primary/60 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none pointer-coarse:min-h-11"
                >
                  <FilePlus2 className="h-3.5 w-3.5" aria-hidden />
                  {t('books.includedPapers.addToPdf')}
                </button>
              </Hint>
              <span id={addToPdfHintId} className="sr-only">{t('books.record.hint.pdf')}</span>
            </>
          )}
          {onUpload && mode === 'pane' && (
            <Hint label={t('books.pane.uploadHint')}>
              <button
                type="button"
                disabled={uploadBusy}
                onClick={onUpload}
                className="ms-auto inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-surface-tinted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 pointer-coarse:min-h-11"
              >
                {uploadBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <Upload className="h-3.5 w-3.5" aria-hidden />
                )}
                {t('books.pane.upload')}
              </button>
            </Hint>
          )}
        </div>
      )}

      {showPages && paper && (
        <div
          role="group"
          aria-label={t('books.paper.pages', { count: pageCount })}
          className="flex shrink-0 gap-2.5 overflow-x-auto border-b border-hairline bg-surface-raised px-3 pb-2.5 pt-3"
        >
          {Array.from({ length: pageCount }, (_, i) => i + 1).map((page) => (
            <PageThumb
              key={`${paper.url}#${page}`}
              paper={paper}
              page={page}
              active={page === currentPage}
              onSelect={() => goToPage(page)}
              onDelete={canDeletePage ? () => onDeletePage(paper, page - 1) : undefined}
            />
          ))}
          {canAddPages && (
            <Hint label={t('books.pane.addPageHint')}>
              <button
                type="button"
                disabled={pagesBusy}
                onClick={() => onAddPages(paper)}
                className="flex w-14 shrink-0 flex-col items-center gap-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="grid aspect-[210/297] w-full place-items-center rounded-[3px] border-2 border-dashed border-border bg-surface text-faint transition-colors hover:border-primary hover:text-primary motion-reduce:transition-none">
                  {pagesBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
                  ) : (
                    <Plus className="h-4 w-4" aria-hidden />
                  )}
                </span>
                <span className="w-full truncate text-center text-[0.6875rem] leading-tight text-muted-foreground">{t('books.pane.addPage')}</span>
              </button>
            </Hint>
          )}
        </div>
      )}

      {isStage && papers.length > 1 && (
        <div dir={i18n.dir()} className="flex shrink-0 justify-center px-3 pt-2">
          <PaperSwitcher papers={papers} labels={labels} selectedKey={activeKey} onSelect={onSelectKey} variant={narrow ? 'chips' : 'segmented'} />
        </div>
      )}
      {isStage && paper && (unseen && canPan ? (
        <button
          type="button"
          dir={i18n.dir()}
          onClick={showUnseen}
          className="absolute inset-x-0 bottom-3 z-10 mx-auto inline-flex md:bottom-16 min-h-11 w-fit max-w-[calc(100%-1.5rem)] items-center gap-2 rounded-full bg-primary px-4 text-[0.82em] font-semibold text-primary-foreground shadow-lg transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none"
        >
          <ArrowDown className="h-4 w-4 shrink-0" aria-hidden />
          {t('books.approval.runLoadingPages')}
          {pageCount > 1 && <bdi dir="ltr" className="font-mono tabular-nums opacity-80">{currentPage}/{pageCount}</bdi>}
        </button>
      ) : narrow && pageCount > 1 ? (
        <span dir={i18n.dir()} className="pointer-events-none absolute inset-x-0 bottom-2 z-10 mx-auto w-fit rounded-full bg-primary px-3 py-1 text-[0.75em] font-semibold text-primary-foreground">
          {t('books.paper.pageOf', { i: currentPage, n: pageCount })}
        </span>
      ) : null)}
      {isStage && !narrow && paper && (
        <div
          role="group"
          aria-label={t('books.approval.runZoom')}
          className="absolute end-3 top-3 z-10 flex flex-col items-center rounded-2xl border border-hairline bg-surface p-1 shadow-md"
        >
          {paper.isPdf && (
            <>
              <StageKeys onZoomIn={() => zoomBy(0.25)} onZoomOut={() => zoomBy(-0.25)} onFit={() => zoomTo(1)} />
              <IconAction aria-label={t('books.pane.zoomIn')} shortcut="=" hintSide="left" onClick={() => zoomBy(0.25)} disabled={scale >= maxZoom} className="border-0">
                <Plus className="h-4 w-4" aria-hidden />
              </IconAction>
              <Hint label={t('books.paper.fitWidth')} shortcut="0" side="left">
                <button
                  type="button"
                  aria-label={`${t('books.paper.fitWidth')} · ${Math.round(scale * 100)}%`}
                  onClick={() => zoomTo(1)}
                  className="min-h-7 rounded-lg px-1 font-mono text-[0.68em] font-semibold tabular-nums text-muted-foreground hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <bdi dir="ltr">{Math.round(scale * 100)}%</bdi>
                </button>
              </Hint>
              <IconAction aria-label={t('books.pane.zoomOut')} shortcut="-" hintSide="left" onClick={() => zoomBy(-0.25)} disabled={scale <= minZoom} className="border-0">
                <Minus className="h-4 w-4" aria-hidden />
              </IconAction>
              <span className="my-1 h-px w-5 bg-hairline" aria-hidden />
            </>
          )}
          {onOpenFull && (
            <IconAction aria-label={t('books.pane.fullPreview')} hint={t('books.pane.fullPreview')} hintSide="left" onClick={onOpenFull} className="border-0">
              <Maximize2 className="h-4 w-4" aria-hidden />
            </IconAction>
          )}
          {pageCount > 1 && (
            <bdi dir="ltr" className="px-1 py-1 font-mono text-[0.72em] font-semibold tabular-nums text-muted-foreground">
              <span className="sr-only">{t('books.paper.pageOf', { i: currentPage, n: pageCount })}</span>
              <span aria-hidden>{currentPage}/{pageCount}</span>
            </bdi>
          )}
        </div>
      )}

      {paper && !isStage && (
        <div
          className={cn(
            'flex shrink-0 flex-wrap items-center gap-1 px-3 py-1.5',
            isOverlay ? 'justify-center' : 'border-b border-hairline bg-surface-raised',
          )}
        >
          {(mode === 'overlay' || compact) && papers.length > 1 && (
            <div role="group" aria-label={t('books.pane.papers', { count: papers.length })} className="flex max-w-full gap-1 overflow-x-auto">
              {papers.map((p) => (
                <button
                  key={paperKey(p)}
                  type="button"
                  aria-pressed={paperKey(p) === activeKey}
                  onClick={() => onSelectKey(paperKey(p))}
                  className={cn(
                    'inline-flex min-h-8 shrink-0 items-center rounded-sm px-2 text-[0.75em] font-semibold transition-colors motion-reduce:transition-none',
                    isOverlay
                      ? paperKey(p) === activeKey ? 'bg-white text-black' : 'bg-white/15 text-white hover:bg-white/25'
                      : paperKey(p) === activeKey ? 'bg-primary-soft text-primary' : 'text-muted-foreground hover:bg-surface-tinted',
                  )}
                >
                  {labelOf(p)}
                </button>
              ))}
            </div>
          )}
          <span
            className={cn(
              'truncate font-mono text-[0.75em]',
              edgeToEdge && 'hidden',
              isOverlay ? 'max-w-[18rem] text-white/90' : 'min-w-0 flex-1 text-muted-foreground',
            )}
          >
            <bdi dir="ltr">{paper.filename}</bdi>
          </span>
          <ToolbarBtn
            isOverlay={isOverlay}
            label={t('books.pane.zoomOut')}
            onClick={() => setZoom(Math.max(edgeToEdge ? 1 : minZoom, +(scale - step).toFixed(2)))}
          >
            <Minus className="h-3 w-3" aria-hidden />
          </ToolbarBtn>
          <span
            aria-live="polite"
            className={cn(
              'min-w-[3rem] text-center font-mono text-[0.75em] tabular-nums',
              isOverlay ? 'text-white' : 'text-muted-foreground',
            )}
          >
            {Math.round(scale * 100)}%
          </span>
          <ToolbarBtn
            isOverlay={isOverlay}
            label={t('books.pane.zoomIn')}
            onClick={() => setZoom(Math.min(maxZoom, +(scale + step).toFixed(2)))}
          >
            <Plus className="h-3 w-3" aria-hidden />
          </ToolbarBtn>
          <ToolbarBtn
            isOverlay={isOverlay}
            label={t('books.pane.fit')}
            onClick={() => setZoom(initialFit === 'width' ? null : 1)}
            text={t('books.pane.fit')}
          />
          <a
            href={paper.downloadUrl}
            download={paper.filename}
            onClick={(e) => {
              interceptPwaFileClick(e, paper.downloadUrl, paper.filename)
            }}
            className={cn(
              'inline-flex items-center gap-1 rounded-sm px-2 py-1 text-[0.75em] pointer-coarse:min-h-10 font-semibold transition-colors motion-reduce:transition-none',
              isOverlay
                ? 'bg-white/15 text-white hover:bg-white/25'
                : 'border border-hairline bg-surface text-muted-foreground hover:border-primary hover:text-primary',
            )}
          >
            <Download className="h-3 w-3" aria-hidden />
            {t('common.download')}
          </a>
          {narrow && (canReplace || canDelete) ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('books.pane.more')}
                  className={cn(
                    'inline-flex items-center rounded-sm px-2 py-1 transition-colors motion-reduce:transition-none',
                    isOverlay
                      ? 'bg-white/15 text-white hover:bg-white/25'
                      : 'border border-hairline bg-surface text-muted-foreground hover:border-primary hover:text-primary',
                  )}
                >
                  <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canReplace && (
                  <DropdownMenuItem onSelect={() => onReplacePaper(paper)}>
                    <RefreshCw className="h-4 w-4" aria-hidden />
                    {t('books.pane.replacePaper')}
                  </DropdownMenuItem>
                )}
                {canDelete && (
                  <DropdownMenuItem variant="danger" onSelect={() => onDeletePaper(paper)}>
                    <Trash2 className="h-4 w-4" aria-hidden />
                    {t('books.pane.deletePaper')}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <>
              {canReplace && (
                <ToolbarBtn
                  isOverlay={isOverlay}
                  label={t('books.pane.replacePaper')}
                  onClick={() => onReplacePaper(paper)}
                >
                  <RefreshCw className="h-3 w-3" aria-hidden />
                </ToolbarBtn>
              )}
              {canDelete && (
                <ToolbarBtn
                  isOverlay={isOverlay}
                  danger
                  label={t('books.pane.deletePaper')}
                  onClick={() => onDeletePaper(paper)}
                >
                  <Trash2 className="h-3 w-3" aria-hidden />
                </ToolbarBtn>
              )}
            </>
          )}
          {!isOverlay && onOpenFull && (
            <ToolbarBtn isOverlay={false} label={t('books.pane.fullPreview')} onClick={onOpenFull}>
              <Maximize2 className="h-3 w-3" aria-hidden />
            </ToolbarBtn>
          )}
          {isOverlay && onClose && (
            <ToolbarBtn isOverlay label={t('common.close')} onClick={onClose} text={t('common.close')}>
              <X className="h-3 w-3" aria-hidden />
            </ToolbarBtn>
          )}
        </div>
      )}

      <div
        ref={canvasRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        {...pinch}
        className={cn(
          'flex min-h-0 min-w-0 flex-1 touch-pan-x touch-pan-y overflow-auto',
          !isOverlay && !isStage && 'bg-surface-tinted',
          canPan && (grabbing ? 'cursor-grabbing select-none' : 'cursor-grab'),
        )}
      >
        <div className={cn('m-auto shrink-0', edgeToEdge ? '' : initialFit === 'width' ? 'p-[16px]' : 'p-4')}>
          {paper ? (
            fitWidth > 0 ? (
              <PaperCanvas paper={paper} width={Math.round(paperWidth)} onNaturalWidth={initialFit === 'width' ? onNaturalWidth : undefined} onPageCount={onPageCount} onCurrentPage={setCurrentPage} onShown={onPaperShown && ((shown) => onPaperShown(paper.url, shown))} />
            ) : null
          ) : (
            (emptySlot ?? null)
          )}
        </div>
      </div>
    </div>
  )
}

function ToolbarBtn({
  isOverlay,
  label,
  onClick,
  text,
  danger = false,
  children,
}: {
  isOverlay: boolean
  label: string
  onClick: () => void
  text?: string
  /** destructive action: red, with its label as the hint */
  danger?: boolean
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <Hint label={label}>
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        className={cn(
          'inline-flex items-center justify-center gap-1 rounded-sm px-2 py-1 text-[0.75em] pointer-coarse:min-h-10 pointer-coarse:min-w-10 font-semibold transition-colors motion-reduce:transition-none',
          danger
            ? isOverlay
              ? 'bg-accent/80 text-white hover:bg-accent'
              : 'border border-accent/40 bg-surface text-accent hover:bg-accent/10'
            : isOverlay
              ? 'bg-white/15 text-white hover:bg-white/25'
              : 'border border-hairline bg-surface text-muted-foreground hover:border-primary hover:text-primary',
        )}
      >
        {children}
        {text}
      </button>
    </Hint>
  )
}

export default RecordPaperViewer
