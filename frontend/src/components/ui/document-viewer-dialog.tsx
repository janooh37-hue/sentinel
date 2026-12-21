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
  /** Keep navigation beside the action, clear of the paper on narrow screens. */
  footerAction?: React.ReactNode
  onClose: () => void
}

function ViewerSpinner(): React.JSX.Element {
  return (
    <div className="flex h-full w-full items-center justify-center text-white/70">
      <Loader2 className="h-6 w-6 animate-spin" />
    </div>
  )
}

const ZOOM_MIN = 0.25
const ZOOM_MAX = 4
const ZOOM_STEP = 0.25

export function DocumentViewerDialog({
  items,
  startIndex = 0,
  footerAction,
  onClose,
}: DocumentViewerDialogProps): React.JSX.Element | null {
  const { t } = useTranslation()
  const count = items.length
  const [index, setIndex] = useState(startIndex)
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
    function onKey(e: KeyboardEvent): void {
      if (e.defaultPrevented) return
      if (e.key === 'Escape') {
        // Claim Escape before an underlying profile or record handles it.
        e.preventDefault()
        onClose()
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        const forward = document.documentElement.dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
        go(e.key === forward ? 1 : -1)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, go])

  const current = items[index]
  if (!current) return null

  const previewable = current.kind === 'image' || current.kind === 'pdf'
  const pageButton = (delta: -1 | 1) => {
    if (count < 2) return null
    const previous = delta === -1
    const Icon = previous ? ChevronLeft : ChevronRight
    const position = footerAction ? '' : previous ? 'absolute start-0 z-10' : 'absolute end-0 z-10'
    return (
      <button
        type="button"
        onClick={() => go(delta)}
        disabled={previous ? index === 0 : index === count - 1}
        aria-label={previous ? t('common.previous', { defaultValue: 'Previous' }) : t('common.next', { defaultValue: 'Next' })}
        className={`${position} inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 disabled:opacity-30`}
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

  return createPortal(
    <div
      className={`fixed inset-0 z-[90] flex flex-col ${footerAction ? 'bg-neutral-900' : 'bg-black/80'} pt-[max(1rem,var(--safe-top))] pb-[max(1rem,var(--safe-bottom))] ps-[max(1rem,var(--safe-left),var(--safe-right))] pe-[max(1rem,var(--safe-left),var(--safe-right))]`}
      role="dialog"
      aria-modal="true"
      aria-label={t('viewer.title', { defaultValue: 'Preview' })}
      onClick={onClose}
    >
      {/* Header */}
      <div
        className="mx-auto flex w-full max-w-5xl shrink-0 flex-wrap items-center gap-3 py-2 text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <span className="shrink-0">
          <FileTypeIcon kind={current.kind} size={24} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium" dir="auto" title={current.name}>
            {current.name}
          </div>
          {count > 1 && (
            <div dir="ltr" className="w-fit font-mono text-xs tabular-nums text-white/60">
              {index + 1} / {count}
            </div>
          )}
        </div>
        <div className="order-4 flex w-full flex-wrap items-center justify-between gap-2 sm:order-none sm:w-auto">
        {previewable && (
        <div className="flex items-center">
          <button
            type="button"
            onClick={() => setRotation((r) => (r + 90) % 360)}
            aria-label={t('viewer.rotate', { defaultValue: 'Rotate' })}
            className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/20"
          >
            <RotateCw className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(ZOOM_MIN, +(z - ZOOM_STEP).toFixed(2)))}
            disabled={zoom <= ZOOM_MIN}
            aria-label={t('viewer.zoomOut', { defaultValue: 'Zoom out' })}
            className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/20 disabled:opacity-30"
          >
            <ZoomOut className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(ZOOM_MAX, +(z + ZOOM_STEP).toFixed(2)))}
            disabled={zoom >= ZOOM_MAX}
            aria-label={t('viewer.zoomIn', { defaultValue: 'Zoom in' })}
            className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/20 disabled:opacity-30"
          >
            <ZoomIn className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={resetView}
            aria-label={t('viewer.reset', { defaultValue: 'Fit / reset' })}
            className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/20"
          >
            <Maximize className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => {
              const targetUrl = current.openUrl ?? current.downloadUrl
              if (isIosStandalonePwa()) downloadOrShareUrl(targetUrl, current.name)
              else window.open(targetUrl, '_blank', 'noopener')
            }}
            aria-label={t('viewer.openNewTab', { defaultValue: 'Open in new tab' })}
            className="inline-flex h-11 w-11 items-center justify-center rounded-full hover:bg-white/20"
          >
            <ExternalLink className="h-5 w-5" strokeWidth={1.8} aria-hidden />
          </button>
        </div>
        )}
        <a
          href={current.downloadUrl}
          onClick={(e) => {
            interceptPwaFileClick(e, current.downloadUrl, current.name)
          }}
          className="inline-flex h-11 items-center gap-1.5 rounded-full bg-white/10 px-3 text-sm font-medium hover:bg-white/20"
          download
        >
          <Download className="h-4 w-4" strokeWidth={1.7} />
          {t('common.download')}
        </a>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="order-3 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-white/20 sm:order-none"
          aria-label={t('common.close', { defaultValue: 'Close' })}
        >
          <X className="h-5 w-5" strokeWidth={1.8} />
        </button>
      </div>

      {/* Stage */}
      <div
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {!footerAction && pageButton(-1)}

        {current.kind === 'image' && current.imageUrl && !imgError ? (
          <div
            data-testid="viewer-stage"
            style={{ transform: `rotate(${rotation}deg) scale(${zoom})`, transformOrigin: 'center center' }}
            className="flex items-center justify-center"
          >
            <img
              src={current.imageUrl}
              alt={current.name}
              onError={() => setImgError(true)}
              className="max-h-[80vh] max-w-full rounded-lg object-contain shadow-2xl"
            />
          </div>
        ) : current.kind === 'pdf' && current.pdfBase64Url ? (
          <div
            data-testid="viewer-stage"
            style={{ transform: `rotate(${rotation}deg) scale(${zoom})`, transformOrigin: 'center center' }}
            className="h-full w-full max-w-5xl"
          >
            <Suspense fallback={<ViewerSpinner />}>
              <PdfViewer base64Url={current.pdfBase64Url} />
            </Suspense>
          </div>
        ) : (
          downloadFallback
        )}

        {!footerAction && pageButton(1)}
      </div>
      {footerAction && (
        <div
          className="mx-auto flex shrink-0 items-center justify-center gap-3 pt-2 text-white"
          onClick={(event) => event.stopPropagation()}
        >
          {pageButton(-1)}
          {footerAction}
          {pageButton(1)}
        </div>
      )}
    </div>,
    document.body,
  )
}
