/**
 * ScanSignatureDialog — 3-step client-side signature scanner & cleaner.
 *
 * Steps:
 *  1. Choose: pick PNG/JPEG/WEBP/PDF (plus Take photo on phone via capture="environment").
 *  2. Crop: zoomable/pannable physical-coordinate viewport (auto-zoomed to the
 *     suggested signature crop, 1x Fit to 8x, pinch/Ctrl+wheel/toolbar zoom,
 *     one-finger & wheel pan), constant-size 44px crop handles, 90° rotation,
 *     and multi-page PDF page picker.
 *  3. Preview: pure black (#000) ink on transparent background shown on white paper and
 *     checkerboard, with an ink-strength slider; confirms via onUse(pngDataUrl).
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  ArrowLeft,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Maximize2,
  RotateCcw,
  RotateCw,
  ScanLine,
  Sparkles,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogRoot,
  DialogTitle,
} from '@/components/ui/dialog'
import { Hint } from '@/components/ui/hint'
import { RangeSlider } from '@/components/ui/range-slider'
import { toast } from '@/lib/toast'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'

import {
  autoFitToRect,
  clampViewport,
  cropRectToScreen,
  DEFAULT_FIT_PADDING_PX,
  FIT_VIEWPORT,
  formatZoomPercent,
  getImageDisplayBox,
  KEYBOARD_NUDGE_SCREEN_PX,
  keyboardNudgeImagePx,
  MAX_ZOOM,
  MIN_ZOOM,
  panByDelta,
  pinchViewport,
  stepZoomIn,
  stepZoomOut,
  zoomAroundPoint,
  type Point2D,
  type Size2D,
  type StageMetrics,
  type ViewportState,
} from './cropViewport'
import {
  ACCEPTED_SCAN_ACCEPT,
  clampCrop,
  DEFAULT_INK_STRENGTH,
  downscaleImageData,
  extractSignature,
  hasInk,
  loadScanSource,
  MAX_WORKING_LONG_SIDE,
  MIN_CROP_SIZE,
  rotate90,
  ScanSourceError,
  suggestCrop,
  toPngDataUrl,
  type CropRect,
  type ScanSource,
} from './signatureScan'

export interface ScanSignatureDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** May return a promise; dialog stays open on Preview with an error if it rejects. */
  onUse: (pngDataUrl: string) => void | Promise<void>
  returnFocusRef?: React.RefObject<HTMLElement | null>
}

type Step = 'choose' | 'crop' | 'preview'
type HandleKind = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'

type GestureState =
  | {
      mode: 'crop'
      pointerId: number
      kind: HandleKind
      startClientX: number
      startClientY: number
      startCrop: CropRect
      scale: number
    }
  | {
      mode: 'pan'
      pointerId: number
      startClientX: number
      startClientY: number
      startViewport: ViewportState
    }
  | {
      mode: 'pinch'
      startViewport: ViewportState
      startMidpoint: Point2D
      startDistance: number
    }

interface LoadedPageState {
  fullImage: ImageData
  workingImage: ImageData
  pageNumber: number
  pageCount: number
}

interface PreviewResult {
  dataUrl: string
  hasInk: boolean
}

const FALLBACK_STAGE_SIZE: Size2D = { width: 600, height: 400 }

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundColor: 'var(--store-art-surface)',
  backgroundImage:
    'repeating-conic-gradient(color-mix(in oklab, var(--border-strong) 30%, transparent) 0% 25%, transparent 0% 50%)',
  backgroundSize: '16px 16px',
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0)
  })
}

function buildMetrics(stage: Size2D, image: ImageData): StageMetrics {
  return {
    stageWidth: stage.width,
    stageHeight: stage.height,
    imageWidth: image.width,
    imageHeight: image.height,
    fitPadding: DEFAULT_FIT_PADDING_PX,
  }
}

function twoPointerSummary(pointers: Map<number, Point2D>): {
  midpoint: Point2D
  distance: number
} | null {
  const iter = pointers.values()
  const a = iter.next().value
  const b = iter.next().value
  if (!a || !b) return null
  return {
    midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.hypot(b.x - a.x, b.y - a.y),
  }
}

function applyHandleDrag(
  start: CropRect,
  kind: HandleKind,
  dx: number,
  dy: number,
  imgW: number,
  imgH: number,
): CropRect {
  const minW = Math.min(MIN_CROP_SIZE, imgW)
  const minH = Math.min(MIN_CROP_SIZE, imgH)

  if (kind === 'move') {
    return clampCrop(
      { x: start.x + dx, y: start.y + dy, width: start.width, height: start.height },
      imgW,
      imgH,
      MIN_CROP_SIZE,
    )
  }

  let left = start.x
  let top = start.y
  let right = start.x + start.width
  let bottom = start.y + start.height

  if (kind.includes('w')) {
    left = Math.max(0, Math.min(right - minW, start.x + dx))
  }
  if (kind.includes('e')) {
    right = Math.min(imgW, Math.max(left + minW, start.x + start.width + dx))
  }
  if (kind.includes('n')) {
    top = Math.max(0, Math.min(bottom - minH, start.y + dy))
  }
  if (kind.includes('s')) {
    bottom = Math.min(imgH, Math.max(top + minH, start.y + start.height + dy))
  }

  return clampCrop(
    { x: left, y: top, width: right - left, height: bottom - top },
    imgW,
    imgH,
    MIN_CROP_SIZE,
  )
}

function mapCropToFull(
  crop: CropRect,
  working: ImageData,
  full: ImageData,
): CropRect {
  const scaleX = full.width / Math.max(1, working.width)
  const scaleY = full.height / Math.max(1, working.height)
  return clampCrop(
    {
      x: Math.round(crop.x * scaleX),
      y: Math.round(crop.y * scaleY),
      width: Math.round(crop.width * scaleX),
      height: Math.round(crop.height * scaleY),
    },
    full.width,
    full.height,
    1,
  )
}

export function ScanSignatureDialog({
  open,
  onOpenChange,
  onUse,
  returnFocusRef,
}: ScanSignatureDialogProps): React.JSX.Element {
  const isMobile = useIsMobile()
  const [saving, setSaving] = useState(false)

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (saving && !next) return
      onOpenChange(next)
    },
    [onOpenChange, saving],
  )

  return (
    <DialogRoot open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        hideClose={saving}
        returnFocusRef={returnFocusRef}
        keyboardPosition="none"
        onEscapeKeyDown={(e) => {
          if (saving) e.preventDefault()
        }}
        onPointerDownOutside={(e) => {
          if (saving) e.preventDefault()
        }}
        className={cn(
          isMobile
            ? 'inset-0 left-0 top-0 h-[100dvh] max-h-[100dvh] w-full max-w-none translate-x-0 translate-y-0 rounded-none border-0 pt-[var(--safe-top)] pb-[var(--safe-bottom)]'
            : 'w-[calc(100%-2rem)] max-w-3xl max-h-[calc(100dvh-2rem)]',
        )}
      >
        {open && (
          <ScanDialogBody
            isMobile={isMobile}
            saving={saving}
            onSavingChange={setSaving}
            onClose={() => onOpenChange(false)}
            onUse={onUse}
          />
        )}
      </DialogContent>
    </DialogRoot>
  )
}

function ScanDialogBody({
  isMobile,
  saving,
  onSavingChange,
  onClose,
  onUse,
}: {
  isMobile: boolean
  saving: boolean
  onSavingChange: (saving: boolean) => void
  onClose: () => void
  onUse: (pngDataUrl: string) => void | Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const hintId = useId()

  const [step, setStep] = useState<Step>('choose')
  const [busyLabel, setBusyLabel] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [page, setPage] = useState<LoadedPageState | null>(null)
  const [crop, setCrop] = useState<CropRect | null>(null)
  const [viewport, setViewport] = useState<ViewportState>(FIT_VIEWPORT)
  const [stageSize, setStageSize] = useState<Size2D>(FALLBACK_STAGE_SIZE)
  const [stageNode, setStageNode] = useState<HTMLDivElement | null>(null)
  const [strengthPct, setStrengthPct] = useState<number>(Math.round(DEFAULT_INK_STRENGTH * 100))
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [previewStale, setPreviewStale] = useState(false)
  const [draggingFile, setDraggingFile] = useState(false)

  const mountedRef = useRef(true)
  const stepRef = useRef<Step>('choose')
  const sourceRef = useRef<ScanSource | null>(null)
  const reqIdRef = useRef(0)
  const previewTimerRef = useRef<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const cameraInputRef = useRef<HTMLInputElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageElRef = useRef<HTMLDivElement | null>(null)
  const stageObserverRef = useRef<ResizeObserver | null>(null)
  const activePointersRef = useRef<Map<number, Point2D>>(new Map())
  const gestureRef = useRef<GestureState | null>(null)
  const pendingAutoFitRef = useRef<{ crop: CropRect; image: ImageData } | null>(null)

  // Mirror latest state for event listeners / ResizeObserver callbacks.
  const pageRef = useRef<LoadedPageState | null>(null)
  const viewportRef = useRef<ViewportState>(FIT_VIEWPORT)
  const stageSizeRef = useRef<Size2D>(FALLBACK_STAGE_SIZE)

  useEffect(() => {
    pageRef.current = page
  }, [page])

  useEffect(() => {
    viewportRef.current = viewport
  }, [viewport])

  useEffect(() => {
    stageSizeRef.current = stageSize
  }, [stageSize])

  useEffect(() => {
    stepRef.current = step
  }, [step])

  // Clean up any loaded ScanSource, ResizeObserver, and debounce timer when closing/unmounting.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqIdRef.current += 1
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current)
        previewTimerRef.current = null
      }
      stageObserverRef.current?.disconnect()
      stageObserverRef.current = null
      sourceRef.current?.dispose()
      sourceRef.current = null
      onSavingChange(false)
    }
  }, [onSavingChange])

  // Paint the working image onto the crop canvas whenever the crop step or working image changes.
  useEffect(() => {
    if (step !== 'crop' || !page) return
    const canvas = canvasRef.current
    if (!canvas) return
    const { workingImage } = page
    canvas.width = workingImage.width
    canvas.height = workingImage.height
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.putImageData(workingImage, 0, 0)
    }
  }, [step, page])

  const getLiveStageSize = useCallback((): Size2D => {
    const el = stageElRef.current
    if (el) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        return { width: rect.width, height: rect.height }
      }
    }
    return stageSizeRef.current
  }, [])

  // Callback ref + ResizeObserver on the crop stage container.
  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageObserverRef.current?.disconnect()
    stageObserverRef.current = null
    stageElRef.current = node
    setStageNode(node)
    if (!node) return

    const applyMeasuredSize = (width: number, height: number): void => {
      const next: Size2D =
        width > 0 && height > 0 ? { width, height } : stageSizeRef.current
      stageSizeRef.current = next
      setStageSize(next)

      const pending = pendingAutoFitRef.current
      if (pending) {
        const fitted = autoFitToRect(pending.crop, buildMetrics(next, pending.image))
        viewportRef.current = fitted
        setViewport(fitted)
        if (width > 0 && height > 0) {
          pendingAutoFitRef.current = null
        }
        return
      }

      const activePage = pageRef.current
      if (activePage) {
        const clamped = clampViewport(
          viewportRef.current,
          buildMetrics(next, activePage.workingImage),
        )
        viewportRef.current = clamped
        setViewport(clamped)
      }
    }

    const rect = node.getBoundingClientRect()
    applyMeasuredSize(rect.width, rect.height)

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      applyMeasuredSize(entry.contentRect.width, entry.contentRect.height)
    })
    ro.observe(node)
    stageObserverRef.current = ro
  }, [])

  // Non-passive wheel listener: Ctrl/Cmd + wheel zooms around cursor; plain wheel pans when zoomed.
  useEffect(() => {
    if (!stageNode) return

    const onWheel = (e: WheelEvent): void => {
      const activePage = pageRef.current
      if (!activePage) return
      const rect = stageNode.getBoundingClientRect()
      const liveStage: Size2D =
        rect.width > 0 && rect.height > 0
          ? { width: rect.width, height: rect.height }
          : stageSizeRef.current
      const liveMetrics = buildMetrics(liveStage, activePage.workingImage)

      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const anchor: Point2D = {
          x: rect.width > 0 ? e.clientX - rect.left : liveStage.width / 2,
          y: rect.height > 0 ? e.clientY - rect.top : liveStage.height / 2,
        }
        const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
        const factor = Math.exp(-Math.max(-240, Math.min(240, delta)) * 0.004)
        setViewport((prev) => {
          const next = zoomAroundPoint(prev, prev.zoom * factor, anchor, liveMetrics)
          viewportRef.current = next
          return next
        })
      } else if (viewportRef.current.zoom > MIN_ZOOM + 0.001) {
        e.preventDefault()
        setViewport((prev) => {
          const next = panByDelta(prev, -e.deltaX, -e.deltaY, liveMetrics)
          viewportRef.current = next
          return next
        })
      }
    }

    stageNode.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      stageNode.removeEventListener('wheel', onWheel)
    }
  }, [stageNode])

  const openPageFromSource = useCallback(
    async (source: ScanSource, pageNumber: number, reqId: number): Promise<void> => {
      setBusyLabel(
        source.kind === 'pdf' ? t('empSig.scan.loadingPdf') : t('empSig.scan.loading'),
      )
      setErrorMsg(null)
      await nextTick()
      if (reqId !== reqIdRef.current) return

      const fullImage = await source.renderPage(pageNumber)
      if (reqId !== reqIdRef.current) return

      const workingImage = downscaleImageData(fullImage, MAX_WORKING_LONG_SIDE)
      const initialCrop = suggestCrop(workingImage)
      if (reqId !== reqIdRef.current) return

      activePointersRef.current.clear()
      gestureRef.current = null
      pendingAutoFitRef.current = { crop: initialCrop, image: workingImage }

      const liveStage = getLiveStageSize()
      const fitted = autoFitToRect(initialCrop, buildMetrics(liveStage, workingImage))
      viewportRef.current = fitted
      setViewport(fitted)

      setPage({
        fullImage,
        workingImage,
        pageNumber,
        pageCount: source.pageCount,
      })
      setCrop(initialCrop)
      setPreview(null)
      setPreviewStale(false)
      setSaveError(null)
      stepRef.current = 'crop'
      setStep('crop')
      setBusyLabel(null)
    },
    [getLiveStageSize, t],
  )

  const handleFileSelected = useCallback(
    async (file: File): Promise<void> => {
      const reqId = (reqIdRef.current += 1)
      setErrorMsg(null)
      setBusyLabel(t('empSig.scan.loading'))

      try {
        await nextTick()
        if (reqId !== reqIdRef.current) return

        const nextSource = await loadScanSource(file)
        if (reqId !== reqIdRef.current) {
          nextSource.dispose()
          return
        }

        sourceRef.current?.dispose()
        sourceRef.current = nextSource
        await openPageFromSource(nextSource, 1, reqId)
      } catch (err) {
        if (reqId !== reqIdRef.current) return
        setBusyLabel(null)
        const msg =
          err instanceof ScanSourceError && err.code === 'UNSUPPORTED_TYPE'
            ? t('empSig.scan.unsupportedType')
            : t('empSig.scan.decodeFailed')
        setErrorMsg(msg)
        toast.error(msg)
      }
    },
    [openPageFromSource, t],
  )

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) void handleFileSelected(file)
  }

  const handlePageChange = useCallback(
    async (nextPage: number): Promise<void> => {
      const source = sourceRef.current
      if (!source || nextPage < 1 || nextPage > source.pageCount) return
      const reqId = (reqIdRef.current += 1)
      try {
        await openPageFromSource(source, nextPage, reqId)
      } catch {
        if (reqId !== reqIdRef.current) return
        setBusyLabel(null)
        const msg = t('empSig.scan.decodeFailed')
        setErrorMsg(msg)
        toast.error(msg)
      }
    },
    [openPageFromSource, t],
  )

  const handleRotate = useCallback(
    async (dir: 'cw' | 'ccw'): Promise<void> => {
      if (!page) return
      const reqId = (reqIdRef.current += 1)
      setBusyLabel(t('empSig.scan.processing'))
      await nextTick()
      if (reqId !== reqIdRef.current) return

      const rotatedFull = rotate90(page.fullImage, dir)
      const rotatedWorking = downscaleImageData(rotatedFull, MAX_WORKING_LONG_SIDE)
      const suggested = suggestCrop(rotatedWorking)
      if (reqId !== reqIdRef.current) return

      const liveStage = getLiveStageSize()
      const fitted = autoFitToRect(suggested, buildMetrics(liveStage, rotatedWorking))
      pendingAutoFitRef.current = null
      viewportRef.current = fitted
      setViewport(fitted)

      setPage({
        ...page,
        fullImage: rotatedFull,
        workingImage: rotatedWorking,
      })
      setCrop(suggested)
      setBusyLabel(null)
    },
    [getLiveStageSize, page, t],
  )

  const handleResetCrop = useCallback(() => {
    if (!page) return
    const suggested = suggestCrop(page.workingImage)
    const liveStage = getLiveStageSize()
    const fitted = autoFitToRect(suggested, buildMetrics(liveStage, page.workingImage))
    pendingAutoFitRef.current = null
    viewportRef.current = fitted
    setViewport(fitted)
    setCrop(suggested)
  }, [getLiveStageSize, page])

  const handleZoomIn = useCallback(() => {
    if (!page) return
    const liveStage = getLiveStageSize()
    const metrics = buildMetrics(liveStage, page.workingImage)
    const center = { x: liveStage.width / 2, y: liveStage.height / 2 }
    pendingAutoFitRef.current = null
    setViewport((prev) => {
      const next = zoomAroundPoint(prev, stepZoomIn(prev.zoom), center, metrics)
      viewportRef.current = next
      return next
    })
  }, [getLiveStageSize, page])

  const handleZoomOut = useCallback(() => {
    if (!page) return
    const liveStage = getLiveStageSize()
    const metrics = buildMetrics(liveStage, page.workingImage)
    const center = { x: liveStage.width / 2, y: liveStage.height / 2 }
    pendingAutoFitRef.current = null
    setViewport((prev) => {
      const next = zoomAroundPoint(prev, stepZoomOut(prev.zoom), center, metrics)
      viewportRef.current = next
      return next
    })
  }, [getLiveStageSize, page])

  const handleZoomFit = useCallback(() => {
    pendingAutoFitRef.current = null
    viewportRef.current = FIT_VIEWPORT
    setViewport(FIT_VIEWPORT)
  }, [])

  const computePreview = useCallback(
    async (
      targetPage: LoadedPageState,
      targetCrop: CropRect,
      pct: number,
      mode: 'enter' | 'refresh',
    ): Promise<void> => {
      if (mode === 'refresh' && stepRef.current !== 'preview') return
      const reqId = (reqIdRef.current += 1)
      setBusyLabel(t('empSig.scan.processing'))
      await nextTick()
      if (reqId !== reqIdRef.current) return
      if (mode === 'refresh' && stepRef.current !== 'preview') return

      try {
        const fullCrop = mapCropToFull(targetCrop, targetPage.workingImage, targetPage.fullImage)
        const extracted = extractSignature(targetPage.fullImage, fullCrop, {
          strength: pct / 100,
        })
        const dataUrl = toPngDataUrl(extracted)
        if (reqId !== reqIdRef.current) return
        if (mode === 'refresh' && stepRef.current !== 'preview') return

        setPreview({ dataUrl, hasInk: hasInk(extracted) })
        setPreviewStale(false)
        setSaveError(null)
        if (mode === 'enter') {
          stepRef.current = 'preview'
          setStep('preview')
        }
        setBusyLabel(null)
      } catch {
        if (reqId !== reqIdRef.current) return
        setBusyLabel(null)
        const msg = t('empSig.scan.decodeFailed')
        setErrorMsg(msg)
        toast.error(msg)
      }
    },
    [t],
  )

  const handleGoToPreview = useCallback(() => {
    if (!page || !crop) return
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
    setPreviewStale(false)
    setSaveError(null)
    void computePreview(page, crop, strengthPct, 'enter')
  }, [computePreview, crop, page, strengthPct])

  const handleStrengthChange = useCallback(
    (nextPct: number) => {
      if (saving) return
      setStrengthPct(nextPct)
      setSaveError(null)
      if (!page || !crop) return
      // Mark preview stale immediately so Use signature cannot confirm the
      // previous image before the debounced recompute completes.
      setPreviewStale(true)
      const scheduledReqId = (reqIdRef.current += 1)
      if (previewTimerRef.current !== null) {
        window.clearTimeout(previewTimerRef.current)
      }
      previewTimerRef.current = window.setTimeout(() => {
        previewTimerRef.current = null
        if (scheduledReqId !== reqIdRef.current || stepRef.current !== 'preview') return
        void computePreview(page, crop, nextPct, 'refresh')
      }, 80)
    },
    [computePreview, crop, page, saving],
  )

  const handleBackToCrop = useCallback(() => {
    if (saving) return
    reqIdRef.current += 1
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
    setBusyLabel(null)
    setPreviewStale(false)
    setSaveError(null)
    stepRef.current = 'crop'
    setStep('crop')
  }, [saving])

  const handleUseSignature = useCallback(async () => {
    if (saving || busyLabel !== null || previewStale || !preview || !preview.hasInk) return
    setSaveError(null)
    onSavingChange(true)
    try {
      await onUse(preview.dataUrl)
      if (!mountedRef.current) return
      onSavingChange(false)
      onClose()
    } catch {
      if (!mountedRef.current) return
      onSavingChange(false)
      setSaveError(t('empSig.scan.saveFailed'))
    }
  }, [busyLabel, onClose, onSavingChange, onUse, preview, previewStale, saving, t])

  const handleChooseAnother = useCallback(() => {
    if (saving) return
    reqIdRef.current += 1
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current)
      previewTimerRef.current = null
    }
    sourceRef.current?.dispose()
    sourceRef.current = null
    activePointersRef.current.clear()
    gestureRef.current = null
    pendingAutoFitRef.current = null
    viewportRef.current = FIT_VIEWPORT
    setViewport(FIT_VIEWPORT)
    setPage(null)
    setCrop(null)
    setPreview(null)
    setPreviewStale(false)
    setErrorMsg(null)
    setSaveError(null)
    setBusyLabel(null)
    stepRef.current = 'choose'
    setStep('choose')
  }, [saving])

  // Convert a pointer's client coordinates into stage-local CSS pixels.
  const toStagePoint = (clientX: number, clientY: number): Point2D => {
    const el = stageElRef.current
    if (!el) return { x: clientX, y: clientY }
    const rect = el.getBoundingClientRect()
    return { x: clientX - rect.left, y: clientY - rect.top }
  }

  // Pointer drag for crop move / 8 resize handles (converts through current zoom+pan scale).
  const startCropDrag = (kind: HandleKind) => (e: React.PointerEvent<HTMLElement>): void => {
    if (!page || !crop) return
    e.preventDefault()
    e.stopPropagation()

    activePointersRef.current.set(e.pointerId, toStagePoint(e.clientX, e.clientY))

    if (activePointersRef.current.size >= 2) {
      const summary = twoPointerSummary(activePointersRef.current)
      if (summary) {
        gestureRef.current = {
          mode: 'pinch',
          startViewport: viewportRef.current,
          startMidpoint: summary.midpoint,
          startDistance: summary.distance,
        }
      }
      return
    }

    const liveStage = getLiveStageSize()
    const box = getImageDisplayBox(viewportRef.current, buildMetrics(liveStage, page.workingImage))
    if (box.scale <= 0) return

    e.currentTarget.setPointerCapture(e.pointerId)
    gestureRef.current = {
      mode: 'crop',
      pointerId: e.pointerId,
      kind,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCrop: crop,
      scale: box.scale,
    }
  }

  // Pointer events on the stage background: single-finger pan (when zoomed) + two-finger pinch.
  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!page) return
    e.preventDefault()

    activePointersRef.current.set(e.pointerId, toStagePoint(e.clientX, e.clientY))

    if (activePointersRef.current.size >= 2) {
      const summary = twoPointerSummary(activePointersRef.current)
      if (summary) {
        e.currentTarget.setPointerCapture(e.pointerId)
        gestureRef.current = {
          mode: 'pinch',
          startViewport: viewportRef.current,
          startMidpoint: summary.midpoint,
          startDistance: summary.distance,
        }
      }
      return
    }

    if (viewportRef.current.zoom > MIN_ZOOM + 0.001) {
      e.currentTarget.setPointerCapture(e.pointerId)
      gestureRef.current = {
        mode: 'pan',
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startViewport: viewportRef.current,
      }
    }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLElement>): void => {
    if (activePointersRef.current.has(e.pointerId)) {
      activePointersRef.current.set(e.pointerId, toStagePoint(e.clientX, e.clientY))
    }

    const gesture = gestureRef.current
    if (!gesture || !page) return

    if (gesture.mode === 'pinch') {
      const summary = twoPointerSummary(activePointersRef.current)
      if (!summary) return
      e.preventDefault()
      const liveStage = getLiveStageSize()
      const next = pinchViewport(
        gesture.startViewport,
        gesture.startMidpoint,
        summary.midpoint,
        gesture.startDistance,
        summary.distance,
        buildMetrics(liveStage, page.workingImage),
      )
      viewportRef.current = next
      setViewport(next)
      return
    }

    if (gesture.pointerId !== e.pointerId) return
    e.preventDefault()

    if (gesture.mode === 'pan') {
      const dx = e.clientX - gesture.startClientX
      const dy = e.clientY - gesture.startClientY
      const liveStage = getLiveStageSize()
      const next = panByDelta(
        gesture.startViewport,
        dx,
        dy,
        buildMetrics(liveStage, page.workingImage),
      )
      viewportRef.current = next
      setViewport(next)
      return
    }

    // Crop drag / resize: convert screen pixel delta through the active zoom scale.
    const dxImg = (e.clientX - gesture.startClientX) / gesture.scale
    const dyImg = (e.clientY - gesture.startClientY) / gesture.scale
    setCrop(
      applyHandleDrag(
        gesture.startCrop,
        gesture.kind,
        dxImg,
        dyImg,
        page.workingImage.width,
        page.workingImage.height,
      ),
    )
  }

  const handlePointerEnd = (e: React.PointerEvent<HTMLElement>): void => {
    activePointersRef.current.delete(e.pointerId)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId)
    }

    const gesture = gestureRef.current
    if (!gesture) return
    if (gesture.mode === 'pinch') {
      if (activePointersRef.current.size < 2) {
        gestureRef.current = null
      }
      return
    }
    if (gesture.pointerId === e.pointerId) {
      gestureRef.current = null
    }
  }

  // Keyboard arrow nudging moves/resizes by a constant number of screen pixels (finer when zoomed).
  const handleCropKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!page || !crop) return
    const { width: imgW, height: imgH } = page.workingImage
    const liveStage = getLiveStageSize()
    const stepPx = keyboardNudgeImagePx(
      viewportRef.current,
      buildMetrics(liveStage, page.workingImage),
      KEYBOARD_NUDGE_SCREEN_PX,
    )

    let next: CropRect | null = null
    if (e.shiftKey) {
      if (e.key === 'ArrowRight') next = { ...crop, width: crop.width + stepPx }
      else if (e.key === 'ArrowLeft') next = { ...crop, width: crop.width - stepPx }
      else if (e.key === 'ArrowDown') next = { ...crop, height: crop.height + stepPx }
      else if (e.key === 'ArrowUp') next = { ...crop, height: crop.height - stepPx }
    } else {
      if (e.key === 'ArrowRight') next = { ...crop, x: crop.x + stepPx }
      else if (e.key === 'ArrowLeft') next = { ...crop, x: crop.x - stepPx }
      else if (e.key === 'ArrowDown') next = { ...crop, y: crop.y + stepPx }
      else if (e.key === 'ArrowUp') next = { ...crop, y: crop.y - stepPx }
    }

    if (next) {
      e.preventDefault()
      setCrop(clampCrop(next, imgW, imgH, MIN_CROP_SIZE))
    }
  }

  const stepDescription =
    step === 'choose'
      ? t('empSig.scan.chooseDescription')
      : step === 'crop'
        ? t('empSig.scan.cropDescription')
        : t('empSig.scan.previewDescription')

  const isBusy = busyLabel !== null
  const isAtMinZoom = viewport.zoom <= MIN_ZOOM + 0.001
  const isAtMaxZoom = viewport.zoom >= MAX_ZOOM - 0.001
  const isAtFit =
    isAtMinZoom && Math.abs(viewport.panX) < 0.5 && Math.abs(viewport.panY) < 0.5

  const stepsList: { id: Step; label: string }[] = [
    { id: 'choose', label: t('empSig.scan.stepChoose') },
    { id: 'crop', label: t('empSig.scan.stepCrop') },
    { id: 'preview', label: t('empSig.scan.stepPreview') },
  ]
  const activeStepIdx = stepsList.findIndex((s) => s.id === step)

  const cropMetrics = page ? buildMetrics(stageSize, page.workingImage) : null
  const displayBox = page && cropMetrics ? getImageDisplayBox(viewport, cropMetrics) : null
  const screenCrop =
    page && crop && cropMetrics ? cropRectToScreen(crop, viewport, cropMetrics) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <DialogHeader className="pe-12">
        <DialogTitle className="flex items-center gap-2">
          <ScanLine className="h-4 w-4 shrink-0 text-primary" aria-hidden />
          <span>{t('empSig.scan.title')}</span>
        </DialogTitle>
        <DialogDescription>{stepDescription}</DialogDescription>

        {/* Compact step indicator */}
        <ol className="mt-2 flex items-center gap-2 text-xs" aria-label={t('empSig.scan.title')}>
          {stepsList.map((s, idx) => {
            const done = idx < activeStepIdx
            const active = idx === activeStepIdx
            return (
              <li
                key={s.id}
                aria-current={active ? 'step' : undefined}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium transition-colors',
                  active
                    ? 'bg-primary-soft text-primary-text'
                    : done
                      ? 'bg-success-soft text-success'
                      : 'bg-surface-tinted text-muted-foreground',
                )}
              >
                <span className="tabular-nums">
                  {done ? <Check className="h-3 w-3" aria-hidden /> : idx + 1}
                </span>
                <span>{s.label}</span>
              </li>
            )
          })}
        </ol>
      </DialogHeader>

      {/* Main body */}
      <div
        className={cn(
          'relative flex min-h-0 flex-1 flex-col p-4',
          step === 'crop' ? 'overflow-hidden' : 'overflow-y-auto',
        )}
      >
        {step === 'choose' && (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 py-6">
            <div
              onDragOver={(e) => {
                e.preventDefault()
                setDraggingFile(true)
              }}
              onDragLeave={() => setDraggingFile(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDraggingFile(false)
                const dropped = e.dataTransfer.files?.[0]
                if (dropped) void handleFileSelected(dropped)
              }}
              className={cn(
                'flex w-full max-w-md flex-col items-center gap-4 rounded-xl border-2 border-dashed p-6 text-center transition-colors',
                draggingFile
                  ? 'border-primary bg-primary-soft/50'
                  : 'border-border-strong bg-surface-raised',
              )}
            >
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary-soft text-primary-text">
                <ScanLine className="h-6 w-6" aria-hidden />
              </div>

              <div className="flex w-full flex-col gap-2.5 sm:flex-row sm:justify-center">
                {isMobile && (
                  <Button
                    type="button"
                    variant="default"
                    disabled={isBusy}
                    onClick={() => cameraInputRef.current?.click()}
                    className="min-h-11 w-full sm:w-auto"
                  >
                    <Camera className="h-4 w-4" aria-hidden />
                    {t('empSig.scan.takePhoto')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant={isMobile ? 'secondary' : 'default'}
                  disabled={isBusy}
                  onClick={() => fileInputRef.current?.click()}
                  className="min-h-11 w-full sm:w-auto"
                >
                  <Upload className="h-4 w-4" aria-hidden />
                  {t('empSig.scan.chooseFile')}
                </Button>
              </div>

              <p className="text-xs text-muted-foreground">{t('empSig.scan.fileHint')}</p>
            </div>

            <input
              ref={fileInputRef}
              data-testid="scan-file-input"
              type="file"
              accept={ACCEPTED_SCAN_ACCEPT}
              className="hidden"
              onChange={handleInputChange}
            />
            {isMobile && (
              <input
                ref={cameraInputRef}
                data-testid="scan-camera-input"
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={handleInputChange}
              />
            )}

            {errorMsg && (
              <div
                role="alert"
                className="flex w-full max-w-md items-start gap-2 rounded-lg border border-accent/30 bg-accent-soft px-3.5 py-2.5 text-start text-xs text-destructive-text"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>{errorMsg}</span>
              </div>
            )}
          </div>
        )}

        {step === 'crop' && page && crop && displayBox && screenCrop && (
          <div className="flex min-h-0 flex-1 flex-col gap-2.5">
            {/* Toolbar: rotate, auto-frame, zoom controls, and PDF page picker */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Hint label={t('empSig.scan.rotateLeft')}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    disabled={isBusy}
                    onClick={() => void handleRotate('ccw')}
                    aria-label={t('empSig.scan.rotateLeft')}
                    className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  >
                    <RotateCcw className="h-4 w-4" aria-hidden />
                  </Button>
                </Hint>
                <Hint label={t('empSig.scan.rotateRight')}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    disabled={isBusy}
                    onClick={() => void handleRotate('cw')}
                    aria-label={t('empSig.scan.rotateRight')}
                    className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  >
                    <RotateCw className="h-4 w-4" aria-hidden />
                  </Button>
                </Hint>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isBusy}
                  onClick={handleResetCrop}
                  className="pointer-coarse:min-h-[44px]"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden />
                  {t('empSig.scan.resetCrop')}
                </Button>
              </div>

              {/* Zoom controls */}
              <div className="flex items-center gap-1">
                <Hint label={t('empSig.scan.zoomOut')}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    disabled={isBusy || isAtMinZoom}
                    onClick={handleZoomOut}
                    aria-label={t('empSig.scan.zoomOut')}
                    className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  >
                    <ZoomOut className="h-4 w-4" aria-hidden />
                  </Button>
                </Hint>
                <span
                  data-testid="scan-zoom-level"
                  aria-label={t('empSig.scan.zoomLevel')}
                  className="min-w-[3.25rem] text-center text-xs font-medium tabular-nums text-foreground"
                >
                  <bdi dir="ltr">{formatZoomPercent(viewport.zoom)}</bdi>
                </span>
                <Hint label={t('empSig.scan.zoomIn')}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon-sm"
                    disabled={isBusy || isAtMaxZoom}
                    onClick={handleZoomIn}
                    aria-label={t('empSig.scan.zoomIn')}
                    className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  >
                    <ZoomIn className="h-4 w-4" aria-hidden />
                  </Button>
                </Hint>
                <Hint label={t('empSig.scan.zoomFit')}>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={isBusy || isAtFit}
                    onClick={handleZoomFit}
                    aria-label={t('empSig.scan.zoomFit')}
                    className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] px-2 sm:px-3"
                  >
                    <Maximize2 className="h-3.5 w-3.5" aria-hidden />
                    <span className="hidden sm:inline">{t('empSig.scan.zoomFit')}</span>
                  </Button>
                </Hint>
              </div>

              {page.pageCount > 1 && (
                <div className="flex items-center gap-1.5">
                  <Hint label={t('empSig.scan.prevPage')}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="icon-sm"
                      disabled={isBusy || page.pageNumber <= 1}
                      onClick={() => void handlePageChange(page.pageNumber - 1)}
                      aria-label={t('empSig.scan.prevPage')}
                      className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                    >
                      <ChevronLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
                    </Button>
                  </Hint>
                  <span className="px-1.5 text-xs font-medium tabular-nums text-foreground">
                    {t('empSig.scan.pageOf', {
                      page: page.pageNumber,
                      total: page.pageCount,
                    })}
                  </span>
                  <Hint label={t('empSig.scan.nextPage')}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="icon-sm"
                      disabled={isBusy || page.pageNumber >= page.pageCount}
                      onClick={() => void handlePageChange(page.pageNumber + 1)}
                      aria-label={t('empSig.scan.nextPage')}
                      className="pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                    >
                      <ChevronRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
                    </Button>
                  </Hint>
                </div>
              )}
            </div>

            {/* Physical-coordinate zoomable/pannable crop stage — explicitly LTR so coordinates never mirror in RTL */}
            <div
              ref={setStageRef}
              dir="ltr"
              data-testid="scan-crop-stage"
              onPointerDown={handleStagePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerEnd}
              onPointerCancel={handlePointerEnd}
              className={cn(
                'relative min-h-[260px] flex-1 overflow-hidden rounded-lg border border-border bg-surface-tinted select-none touch-none sm:min-h-[380px]',
                !isAtMinZoom && 'cursor-grab active:cursor-grabbing',
              )}
            >
              <canvas
                ref={canvasRef}
                role="img"
                aria-label={t('empSig.scan.pageAlt')}
                className="pointer-events-none absolute left-0 top-0 block rounded-xs bg-white"
                style={{
                  width: `${displayBox.width}px`,
                  height: `${displayBox.height}px`,
                  transform: `translate3d(${displayBox.originX}px, ${displayBox.originY}px, 0)`,
                }}
              />

              {/* Constant on-screen size crop overlay */}
              <CropOverlay
                crop={crop}
                screenCrop={screenCrop}
                stageSize={stageSize}
                hintId={hintId}
                startDrag={startCropDrag}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onKeyDown={handleCropKeyDown}
              />
            </div>

            <p id={hintId} className="text-center text-xs text-muted-foreground">
              {t('empSig.scan.cropKeyboardHint')}
            </p>
          </div>
        )}

        {step === 'preview' && preview && (
          <div className="flex flex-1 flex-col gap-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {/* Preview on white paper */}
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('empSig.scan.onWhite')}
                </span>
                <div className="flex h-36 items-center justify-center overflow-hidden rounded-lg border border-border bg-white p-3">
                  {preview.hasInk ? (
                    <img
                      src={preview.dataUrl}
                      alt={t('empSig.scan.previewAlt')}
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </div>
              </div>

              {/* Preview on transparent checkerboard */}
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t('empSig.scan.onTransparent')}
                </span>
                <div
                  className="flex h-36 items-center justify-center overflow-hidden rounded-lg border border-border p-3"
                  style={CHECKERBOARD_STYLE}
                >
                  {preview.hasInk ? (
                    <img
                      src={preview.dataUrl}
                      alt={t('empSig.scan.previewAlt')}
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span className="text-xs text-muted-foreground">—</span>
                  )}
                </div>
              </div>
            </div>

            {!preview.hasInk && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-soft px-3.5 py-2.5 text-start text-xs text-warning"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>{t('empSig.scan.noInkWarning')}</span>
              </div>
            )}

            {saveError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-accent/30 bg-accent-soft px-3.5 py-2.5 text-start text-xs text-destructive-text"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span>{saveError}</span>
              </div>
            )}

            {/* Ink strength slider */}
            <div
              className={cn(
                'rounded-lg border border-hairline bg-surface-raised p-3.5',
                saving && 'pointer-events-none opacity-60',
              )}
            >
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">{t('empSig.scan.strength')}</span>
                <span className="tabular-nums text-muted-foreground">
                  <bdi dir="ltr">{strengthPct}%</bdi>
                </span>
              </div>
              <RangeSlider
                value={strengthPct}
                min={0}
                max={100}
                step={5}
                onChange={handleStrengthChange}
                ariaLabel={t('empSig.scan.strength')}
              />
              <div className="mt-1.5 flex items-center justify-between text-[0.72rem] text-muted-foreground">
                <span>{t('empSig.scan.strengthLight')}</span>
                <span>{t('empSig.scan.strengthDark')}</span>
              </div>
            </div>
          </div>
        )}

        {/* Busy overlay */}
        {isBusy && (
          <div
            role="status"
            aria-live="polite"
            className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-surface/80 backdrop-blur-[1px]"
          >
            <Loader2 className="h-6 w-6 animate-spin text-primary" aria-hidden />
            <span className="text-sm font-medium text-foreground">{busyLabel}</span>
          </div>
        )}
      </div>

      {/* Footer actions */}
      <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-t border-hairline bg-surface px-4 py-3">
        {step === 'choose' && (
          <Button
            type="button"
            variant="ghost"
            onClick={onClose}
            className="ms-auto min-h-11 sm:min-h-0"
          >
            {t('common.cancel')}
          </Button>
        )}

        {step === 'crop' && (
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={isBusy}
              onClick={handleChooseAnother}
              className="min-h-11 sm:min-h-0"
            >
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
              {t('empSig.scan.chooseAnother')}
            </Button>
            <Button
              type="button"
              variant="default"
              disabled={isBusy || !crop}
              onClick={handleGoToPreview}
              className="min-h-11 sm:min-h-0"
            >
              {t('empSig.scan.nextPreview')}
            </Button>
          </>
        )}

        {step === 'preview' && (
          <>
            <Button
              type="button"
              variant="secondary"
              disabled={isBusy || saving}
              onClick={handleBackToCrop}
              className="min-h-11 sm:min-h-0"
            >
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
              {t('empSig.scan.backToCrop')}
            </Button>
            <Button
              type="button"
              variant="default"
              disabled={isBusy || saving || previewStale || !preview || !preview.hasInk}
              onClick={() => void handleUseSignature()}
              className="min-h-11 sm:min-h-0"
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              ) : (
                <Check className="h-4 w-4" aria-hidden />
              )}
              {saving ? t('empSig.scan.saving') : t('empSig.scan.useSignature')}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

interface CropOverlayProps {
  crop: CropRect
  screenCrop: CropRect
  stageSize: Size2D
  hintId: string
  startDrag: (kind: HandleKind) => (e: React.PointerEvent<HTMLElement>) => void
  onPointerMove: (e: React.PointerEvent<HTMLElement>) => void
  onPointerUp: (e: React.PointerEvent<HTMLElement>) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => void
}

function CropOverlay({
  crop,
  screenCrop,
  stageSize,
  hintId,
  startDrag,
  onPointerMove,
  onPointerUp,
  onKeyDown,
}: CropOverlayProps): React.JSX.Element {
  const { t } = useTranslation()

  const topEdge = Math.max(0, Math.min(stageSize.height, screenCrop.y))
  const bottomEdge = Math.max(topEdge, Math.min(stageSize.height, screenCrop.y + screenCrop.height))
  const leftEdge = Math.max(0, Math.min(stageSize.width, screenCrop.x))
  const rightEdge = Math.max(leftEdge, Math.min(stageSize.width, screenCrop.x + screenCrop.width))
  const midHeight = Math.max(0, bottomEdge - topEdge)

  const cornerHandles: {
    kind: 'nw' | 'ne' | 'sw' | 'se'
    posClass: string
    cursorClass: string
    labelKey: string
  }[] = [
    { kind: 'nw', posClass: '-left-5.5 -top-5.5', cursorClass: 'cursor-nwse-resize', labelKey: 'empSig.scan.handleNw' },
    { kind: 'ne', posClass: '-right-5.5 -top-5.5', cursorClass: 'cursor-nesw-resize', labelKey: 'empSig.scan.handleNe' },
    { kind: 'sw', posClass: '-left-5.5 -bottom-5.5', cursorClass: 'cursor-nesw-resize', labelKey: 'empSig.scan.handleSw' },
    { kind: 'se', posClass: '-right-5.5 -bottom-5.5', cursorClass: 'cursor-nwse-resize', labelKey: 'empSig.scan.handleSe' },
  ]

  const edgeHandles: {
    kind: 'n' | 's' | 'w' | 'e'
    posClass: string
    pillClass: string
    cursorClass: string
    labelKey: string
  }[] = [
    { kind: 'n', posClass: 'left-1/2 -top-5.5 -translate-x-1/2', pillClass: 'h-1.5 w-6', cursorClass: 'cursor-ns-resize', labelKey: 'empSig.scan.handleN' },
    { kind: 's', posClass: 'left-1/2 -bottom-5.5 -translate-x-1/2', pillClass: 'h-1.5 w-6', cursorClass: 'cursor-ns-resize', labelKey: 'empSig.scan.handleS' },
    { kind: 'w', posClass: '-left-5.5 top-1/2 -translate-y-1/2', pillClass: 'h-6 w-1.5', cursorClass: 'cursor-ew-resize', labelKey: 'empSig.scan.handleW' },
    { kind: 'e', posClass: '-right-5.5 top-1/2 -translate-y-1/2', pillClass: 'h-6 w-1.5', cursorClass: 'cursor-ew-resize', labelKey: 'empSig.scan.handleE' },
  ]

  return (
    <div dir="ltr" className="pointer-events-none absolute inset-0">
      {/* 4 dimmed outside bands in screen space */}
      <div
        className="absolute left-0 right-0 top-0 bg-black/45"
        style={{ height: `${topEdge}px` }}
      />
      <div
        className="absolute bottom-0 left-0 right-0 bg-black/45"
        style={{ top: `${bottomEdge}px` }}
      />
      <div
        className="absolute left-0 bg-black/45"
        style={{ top: `${topEdge}px`, height: `${midHeight}px`, width: `${leftEdge}px` }}
      />
      <div
        className="absolute right-0 bg-black/45"
        style={{ top: `${topEdge}px`, height: `${midHeight}px`, left: `${rightEdge}px` }}
      />

      {/* Interactive crop box positioned in screen px; handles keep constant on-screen size */}
      <div
        data-testid="scan-crop-box"
        data-crop-x={crop.x}
        data-crop-y={crop.y}
        data-crop-width={crop.width}
        data-crop-height={crop.height}
        tabIndex={0}
        role="region"
        aria-label={t('empSig.scan.cropBoxLabel')}
        aria-describedby={hintId}
        onKeyDown={onKeyDown}
        onPointerDown={startDrag('move')}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        className="pointer-events-auto absolute cursor-move border-2 border-primary shadow-[0_0_0_1px_color-mix(in_oklab,var(--surface)_80%,transparent)] touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
        style={{
          left: `${screenCrop.x}px`,
          top: `${screenCrop.y}px`,
          width: `${screenCrop.width}px`,
          height: `${screenCrop.height}px`,
        }}
      >
        {/* 4 corner handles (constant 44x44 px touch targets at every zoom level) */}
        {cornerHandles.map((h) => (
          <div
            key={h.kind}
            data-testid={`crop-handle-${h.kind}`}
            aria-label={t(h.labelKey)}
            onPointerDown={startDrag(h.kind)}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            className={cn(
              'absolute z-10 flex h-11 w-11 items-center justify-center touch-none',
              h.posClass,
              h.cursorClass,
            )}
          >
            <span className="h-3.5 w-3.5 rounded-full border-2 border-primary bg-surface shadow-sm" />
          </div>
        ))}

        {/* 4 edge handles (constant 44x44 px touch targets at every zoom level) */}
        {edgeHandles.map((h) => (
          <div
            key={h.kind}
            data-testid={`crop-handle-${h.kind}`}
            aria-label={t(h.labelKey)}
            onPointerDown={startDrag(h.kind)}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            className={cn(
              'absolute z-10 flex h-11 w-11 items-center justify-center touch-none',
              h.posClass,
              h.cursorClass,
            )}
          >
            <span
              className={cn(
                'rounded-full border border-primary bg-surface shadow-sm',
                h.pillClass,
              )}
            />
          </div>
        ))}
      </div>
    </div>
  )
}
