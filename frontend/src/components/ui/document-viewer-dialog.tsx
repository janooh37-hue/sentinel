/**
 * DocumentViewerDialog — a generic, fully-local lightbox for files addressable
 * by URL. Images render via <img>; PDFs via the pdf.js canvas PdfViewer; other
 * types show a download-only fallback. Nothing is sent to any external service.
 *
 * Modeled on ledger/AttachmentPreviewDialog (portal, Escape/arrows, RTL). Future
 * work converges that dialog onto this one.
 */

import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight, Download, ExternalLink, Loader2, Maximize, RotateCw, X, ZoomIn, ZoomOut } from 'lucide-react'

import { FileTypeIcon } from '@/components/ledger/FileTypeIcon'
import type { FileKind } from '@/lib/fileTypes'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { downloadOrShareUrl, interceptPwaFileClick, isIosStandalonePwa } from '@/lib/pwaFileTransfer'

const PdfViewer = lazy(() => import('@/components/ledger/PdfViewer'))

export interface DocViewerItem {
  name: string
  kind: FileKind
  imageUrl?: string
  pdfBase64Url?: string
  openUrl?: string
  downloadUrl: string
}

export interface DocumentViewerDialogProps {
  items: DocViewerItem[]
  startIndex?: number
  onClose: () => void
}

function ViewerSpinner(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="status" className="flex h-full w-full items-center justify-center gap-2 text-muted-foreground">
      <Loader2 aria-hidden className="h-5 w-5 motion-safe:animate-spin" />
      {t('ledger.viewer.loading')}
    </div>
  )
}

const ZOOM_MIN = 0.25
const ZOOM_MAX = 4
const ZOOM_STEP = 0.25

export function DocumentViewerDialog(props: DocumentViewerDialogProps): React.JSX.Element {
  return createPortal(<DocumentViewer {...props} />, document.body)
}

/** Inside a record the parent owns focus, Escape and scrolling. */
export function DocumentViewer({
  items,
  startIndex = 0,
  onClose,
}: Omit<DocumentViewerDialogProps, 'onClose'> & { onClose?: () => void }): React.JSX.Element | null {
  const { t } = useTranslation()
  const count = items.length
  const [index, setIndex] = useState(startIndex)
  const dialog = useFocusTrap<HTMLDivElement>(!!onClose && !!items[index], '[data-viewer-close]')
  const [imgError, setImgError] = useState(false)
  const [rotation, setRotation] = useState(0)
  const [zoom, setZoom] = useState(1)

  const resetView = useCallback(() => {
    setRotation(0)
    setZoom(1)
  }, [])

  const go = useCallback(
    (delta: number) => {
      setImgError(false)
      resetView()
      setIndex((i) => Math.min(count - 1, Math.max(0, i + delta)))
    },
    [count, resetView],
  )

  useEffect(() => {
    if (!onClose) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        // Claim Escape before an underlying profile or record handles it.
        e.preventDefault()
        onClose()
      } else if (count > 1 && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
        if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], [role="region"]')) return
        e.preventDefault()
        const forward = document.documentElement.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
        go(e.key === forward ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, go, count])

  const current = items[index]
  if (!current) return null

  const previewable = current.kind === 'image' || current.kind === 'pdf'
  const fileButton = (delta: -1 | 1) => {
    const previous = delta === -1
    const Icon = previous ? ChevronLeft : ChevronRight
    return (
      <button
        type="button"
        onClick={() => go(delta)}
        disabled={previous ? index === 0 : index === count - 1}
        aria-label={previous ? t('common.previous', { defaultValue: 'Previous' }) : t('common.next', { defaultValue: 'Next' })}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg hover:bg-surface-tinted disabled:opacity-30"
      >
        <Icon className="h-6 w-6 rtl:rotate-180" strokeWidth={1.8} aria-hidden />
      </button>
    )
  }

  const downloadFallback = (
    <div className="flex flex-col items-center gap-4 rounded-2xl bg-surface px-10 py-12 text-center">
      <FileTypeIcon kind={current.kind} size={56} />
      <p className="max-w-xs text-sm text-muted-foreground">
        {t('viewer.unavailable', { defaultValue: "Preview isn't available for this file type" })}
      </p>
      <a
        href={current.downloadUrl}
        download
        className="inline-flex h-9 items-center gap-1.5 rounded-full bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary-hover"
      >
        <Download className="h-4 w-4" strokeWidth={1.7} />
        {t('common.download')}
      </a>
    </div>
  )

  return (
    <div
      ref={dialog}
      tabIndex={onClose ? -1 : undefined}
      className={onClose
        ? 'pointer-events-auto fixed inset-0 z-[90] flex flex-col bg-surface text-foreground pt-[var(--safe-top)] pb-[var(--safe-bottom)] pl-[var(--safe-left)] pr-[var(--safe-right)]'
        : 'flex h-full min-w-0 flex-col overflow-hidden rounded-xl border border-hairline bg-surface text-foreground'}
      role={onClose ? 'dialog' : 'region'}
      aria-modal={onClose ? true : undefined}
      aria-label={t('viewer.title', { defaultValue: 'Preview' })}
      onClick={onClose}
    >
      {/* Header */}
      <div
        className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-3 py-1.5 sm:gap-3 sm:px-5"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="shrink-0">
          <FileTypeIcon kind={current.kind} size={24} />
        </span>
        <div className="min-w-0 flex-1" aria-live="polite" aria-atomic="true">
          <div className="line-clamp-2 wrap-anywhere text-sm font-semibold" dir="auto" title={current.name}>{current.name}</div>
        </div>
        {current.kind === 'image' && (
        <div className="order-last flex w-full items-center justify-center sm:order-none sm:w-auto">
          <button
            type="button"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            aria-label={t('viewer.rotate', { defaultValue: 'Rotate' })}
            className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-surface-tinted"
          >
            <RotateCw className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(ZOOM_MIN, +(z - ZOOM_STEP).toFixed(2)))}
            disabled={zoom <= ZOOM_MIN}
            aria-label={t('viewer.zoomOut', { defaultValue: 'Zoom out' })}
            className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-surface-tinted disabled:opacity-30"
          >
            <ZoomOut className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(ZOOM_MAX, +(z + ZOOM_STEP).toFixed(2)))}
            disabled={zoom >= ZOOM_MAX}
            aria-label={t('viewer.zoomIn', { defaultValue: 'Zoom in' })}
            className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-surface-tinted disabled:opacity-30"
          >
            <ZoomIn className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={resetView}
            aria-label={t('viewer.reset', { defaultValue: 'Fit / reset' })}
            className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-surface-tinted"
          >
            <Maximize className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
        </div>
        )}
        {previewable && (
          <button
            type="button"
            onClick={() => {
              const targetUrl = current.openUrl ?? current.downloadUrl
              if (isIosStandalonePwa()) downloadOrShareUrl(targetUrl, current.name)
              else window.open(targetUrl, '_blank', 'noopener')
            }}
            aria-label={t('viewer.openNewTab', { defaultValue: 'Open in new tab' })}
            className="inline-flex size-11 items-center justify-center rounded-lg hover:bg-surface-tinted"
          >
            <ExternalLink className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
        )}
        <a
          href={current.downloadUrl}
          onClick={(e) => {
            interceptPwaFileClick(e, current.downloadUrl, current.name)
          }}
          className="inline-flex h-11 min-w-11 items-center justify-center gap-2 rounded-lg bg-surface-tinted px-3 text-sm font-medium hover:bg-primary/10"
          aria-label={t('common.download')}
          download
        >
          <Download className="size-5" strokeWidth={1.7} aria-hidden />
          {onClose && <span className="hidden sm:inline">{t('common.download')}</span>}
        </a>
        {onClose && <button
          data-viewer-close
          type="button"
          onClick={onClose}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg hover:bg-surface-tinted"
          aria-label={t('common.close', { defaultValue: 'Close' })}
        >
          <X className="h-5 w-5" strokeWidth={1.8} />
        </button>}
      </div>

      {/* Stage */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-surface-tinted"
        onClick={(e) => e.stopPropagation()}
      >

        {current.kind === 'image' && current.imageUrl && !imgError ? (
          <div
            data-testid="viewer-stage"
            style={{ transform: `rotate(${rotation}deg) scale(${zoom})`, transformOrigin: 'center center' }}
            className="flex max-h-full items-center justify-center"
          >
            <img
              src={current.imageUrl}
              alt={current.name}
              onError={() => setImgError(true)}
              className={onClose ? 'max-h-[80vh] max-w-full rounded-lg object-contain shadow-2xl' : 'max-h-full max-w-full object-contain'}
            />
          </div>
        ) : current.kind === 'pdf' && current.pdfBase64Url ? (
          <div
            data-testid="viewer-stage"
            className="h-full min-w-0 w-full"
          >
            <Suspense fallback={<ViewerSpinner />}>
              <PdfViewer base64Url={current.pdfBase64Url} embedded={!onClose} />
            </Suspense>
          </div>
        ) : (
          downloadFallback
        )}

      </div>
      {count > 1 && (
        <div
          className="flex shrink-0 items-center justify-center gap-2 border-t border-hairline px-2 py-1"
          onClick={(event) => event.stopPropagation()}
        >
          {fileButton(-1)}
          <span className="text-sm font-medium tabular-nums" role="status">
            {t('viewer.filePosition', { current: index + 1, total: count })}
          </span>
          {fileButton(1)}
        </div>
      )}
    </div>
  )
}
