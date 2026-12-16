/**
 * Pure viewport math for the scanned-signature crop stage (zoom, pan, pinch,
 * auto-fit, and screen <-> image coordinate conversion).
 *
 * All coordinates are PHYSICAL (top-left origin, CSS pixels on stage, image
 * pixels on the working image) and never mirror under RTL.
 */

import type { CropRect } from './signatureScan'

export const MIN_ZOOM = 1
export const MAX_ZOOM = 8
export const ZOOM_STEP = 1.5
/** Padding (CSS px) kept inside the stage around the fitted image so 44px handles stay reachable. */
export const DEFAULT_FIT_PADDING_PX = 24
/** Target fraction of the stage filled by an auto-fitted crop rectangle (60-70%). */
export const AUTO_FIT_FILL_RATIO = 0.65
/** Constant on-screen pixel distance moved per keyboard arrow press. */
export const KEYBOARD_NUDGE_SCREEN_PX = 8
/** Snap zoom values within this epsilon of 1x directly to 1x (Fit). */
const FIT_SNAP_EPSILON = 0.02

export interface Point2D {
  x: number
  y: number
}

export interface Size2D {
  width: number
  height: number
}

export interface ViewportState {
  /** Multiplier relative to the fitted image (1 = Fit, up to MAX_ZOOM = 8). */
  zoom: number
  /** Pan offset (CSS px) of the image center relative to the stage center. */
  panX: number
  panY: number
}

export interface StageMetrics {
  stageWidth: number
  stageHeight: number
  imageWidth: number
  imageHeight: number
  fitPadding: number
}

export interface ImageDisplayBox {
  /** Physical top-left of the rendered image inside the stage (CSS px). */
  originX: number
  originY: number
  /** Rendered image width and height in CSS px. */
  width: number
  height: number
  /** Effective CSS px per working-image px (`fitScale * zoom`). */
  scale: number
  /** Base CSS px per working-image px at zoom = 1 (Fit). */
  fitScale: number
}

export const FIT_VIEWPORT: ViewportState = {
  zoom: MIN_ZOOM,
  panX: 0,
  panY: 0,
}

/** Clamp a zoom factor into [MIN_ZOOM, MAX_ZOOM], snapping near-1 values to 1. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MIN_ZOOM
  const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom))
  if (clamped < MIN_ZOOM + FIT_SNAP_EPSILON) return MIN_ZOOM
  return clamped
}

/** Base CSS-px-per-image-px scale at which the whole image fits inside the padded stage. */
export function computeFitScale(metrics: StageMetrics): number {
  const { stageWidth, stageHeight, imageWidth, imageHeight, fitPadding } = metrics
  if (imageWidth <= 0 || imageHeight <= 0 || stageWidth <= 0 || stageHeight <= 0) {
    return 1
  }
  const pad = Math.max(0, Math.min(fitPadding, Math.min(stageWidth, stageHeight) * 0.25))
  const availW = Math.max(1, stageWidth - pad * 2)
  const availH = Math.max(1, stageHeight - pad * 2)
  return Math.min(availW / imageWidth, availH / imageHeight)
}

/**
 * Clamp pan offsets so the image can be inspected up to its edges (with fitPadding
 * breathing room for handles) without ever being dragged out of view.
 */
export function clampPan(
  panX: number,
  panY: number,
  zoom: number,
  metrics: StageMetrics,
): { panX: number; panY: number } {
  const safeZoom = clampZoom(zoom)
  const fitScale = computeFitScale(metrics)
  const scale = fitScale * safeZoom
  const dispW = metrics.imageWidth * scale
  const dispH = metrics.imageHeight * scale
  const pad = Math.max(
    0,
    Math.min(metrics.fitPadding, Math.min(metrics.stageWidth, metrics.stageHeight) * 0.25),
  )
  const usableW = Math.max(1, metrics.stageWidth - pad * 2)
  const usableH = Math.max(1, metrics.stageHeight - pad * 2)

  const maxPanX = Math.max(0, (dispW - usableW) / 2)
  const maxPanY = Math.max(0, (dispH - usableH) / 2)

  const safeX = Number.isFinite(panX) ? panX : 0
  const safeY = Number.isFinite(panY) ? panY : 0

  return {
    panX: Math.max(-maxPanX, Math.min(maxPanX, safeX)) + 0,
    panY: Math.max(-maxPanY, Math.min(maxPanY, safeY)) + 0,
  }
}

/** Clamp both zoom and pan of a ViewportState against current stage/image metrics. */
export function clampViewport(vp: ViewportState, metrics: StageMetrics): ViewportState {
  const zoom = clampZoom(vp.zoom)
  const { panX, panY } = clampPan(vp.panX, vp.panY, zoom, metrics)
  return { zoom, panX, panY }
}

/** Compute the rendered image rectangle and effective scale in stage-local CSS px. */
export function getImageDisplayBox(vp: ViewportState, metrics: StageMetrics): ImageDisplayBox {
  const safe = clampViewport(vp, metrics)
  const fitScale = computeFitScale(metrics)
  const scale = fitScale * safe.zoom
  const width = metrics.imageWidth * scale
  const height = metrics.imageHeight * scale
  const originX = (metrics.stageWidth - width) / 2 + safe.panX
  const originY = (metrics.stageHeight - height) / 2 + safe.panY
  return { originX, originY, width, height, scale, fitScale }
}

/** Convert a working-image pixel point to stage-local CSS pixels. */
export function imageToScreen(
  pt: Point2D,
  vp: ViewportState,
  metrics: StageMetrics,
): Point2D {
  const box = getImageDisplayBox(vp, metrics)
  return {
    x: box.originX + pt.x * box.scale,
    y: box.originY + pt.y * box.scale,
  }
}

/** Convert a stage-local CSS pixel point to working-image pixels. */
export function screenToImage(
  pt: Point2D,
  vp: ViewportState,
  metrics: StageMetrics,
): Point2D {
  const box = getImageDisplayBox(vp, metrics)
  if (box.scale <= 0) return { x: 0, y: 0 }
  return {
    x: (pt.x - box.originX) / box.scale,
    y: (pt.y - box.originY) / box.scale,
  }
}

/** Convert a stage-local CSS pixel delta (e.g. pointer drag) to working-image pixel delta. */
export function screenDeltaToImageDelta(
  dxScreen: number,
  dyScreen: number,
  vp: ViewportState,
  metrics: StageMetrics,
): Point2D {
  const box = getImageDisplayBox(vp, metrics)
  if (box.scale <= 0) return { x: 0, y: 0 }
  return {
    x: dxScreen / box.scale,
    y: dyScreen / box.scale,
  }
}

/** Convert a working-image CropRect to stage-local CSS pixels (constant-size overlay positioning). */
export function cropRectToScreen(
  crop: CropRect,
  vp: ViewportState,
  metrics: StageMetrics,
): CropRect {
  const box = getImageDisplayBox(vp, metrics)
  return {
    x: box.originX + crop.x * box.scale,
    y: box.originY + crop.y * box.scale,
    width: crop.width * box.scale,
    height: crop.height * box.scale,
  }
}

/**
 * Zoom to `targetZoom` while keeping stage-local screen point `anchor` fixed
 * on the same underlying image pixel (clamped to valid pan bounds).
 */
export function zoomAroundPoint(
  vp: ViewportState,
  targetZoom: number,
  anchor: Point2D,
  metrics: StageMetrics,
): ViewportState {
  const nextZoom = clampZoom(targetZoom)
  const imgAnchor = screenToImage(anchor, vp, metrics)
  const fitScale = computeFitScale(metrics)
  const nextScale = fitScale * nextZoom
  const nextDispW = metrics.imageWidth * nextScale
  const nextDispH = metrics.imageHeight * nextScale

  const rawPanX = anchor.x - imgAnchor.x * nextScale - (metrics.stageWidth - nextDispW) / 2
  const rawPanY = anchor.y - imgAnchor.y * nextScale - (metrics.stageHeight - nextDispH) / 2
  const { panX, panY } = clampPan(rawPanX, rawPanY, nextZoom, metrics)

  return { zoom: nextZoom, panX, panY }
}

/** Pan by a stage-local CSS pixel delta, clamped to valid pan bounds. */
export function panByDelta(
  vp: ViewportState,
  dxScreen: number,
  dyScreen: number,
  metrics: StageMetrics,
): ViewportState {
  const zoom = clampZoom(vp.zoom)
  const { panX, panY } = clampPan(vp.panX + dxScreen, vp.panY + dyScreen, zoom, metrics)
  return { zoom, panX, panY }
}

/**
 * Compute viewport from a two-finger pinch gesture: scales relative to
 * `startViewport` by `currentDistance / startDistance` and tracks the gesture
 * midpoint from `startMidpoint` to `currentMidpoint` without cumulative drift.
 */
export function pinchViewport(
  startViewport: ViewportState,
  startMidpoint: Point2D,
  currentMidpoint: Point2D,
  startDistance: number,
  currentDistance: number,
  metrics: StageMetrics,
): ViewportState {
  const ratio =
    startDistance > 0 && Number.isFinite(currentDistance) && currentDistance > 0
      ? currentDistance / startDistance
      : 1
  const nextZoom = clampZoom(startViewport.zoom * ratio)
  const imgAnchor = screenToImage(startMidpoint, startViewport, metrics)
  const fitScale = computeFitScale(metrics)
  const nextScale = fitScale * nextZoom
  const nextDispW = metrics.imageWidth * nextScale
  const nextDispH = metrics.imageHeight * nextScale

  const rawPanX =
    currentMidpoint.x - imgAnchor.x * nextScale - (metrics.stageWidth - nextDispW) / 2
  const rawPanY =
    currentMidpoint.y - imgAnchor.y * nextScale - (metrics.stageHeight - nextDispH) / 2
  const { panX, panY } = clampPan(rawPanX, rawPanY, nextZoom, metrics)

  return { zoom: nextZoom, panX, panY }
}

/**
 * Auto-zoom and center the viewport so `rect` fills ~65% (configurable) of the
 * stage, capped at MAX_ZOOM and never below MIN_ZOOM (Fit).
 */
export function autoFitToRect(
  rect: CropRect,
  metrics: StageMetrics,
  fillRatio: number = AUTO_FIT_FILL_RATIO,
): ViewportState {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    metrics.stageWidth <= 0 ||
    metrics.stageHeight <= 0 ||
    metrics.imageWidth <= 0 ||
    metrics.imageHeight <= 0
  ) {
    return FIT_VIEWPORT
  }

  const fitScale = computeFitScale(metrics)
  const safeFill = Math.max(0.2, Math.min(0.95, fillRatio))
  const desiredScale = Math.min(
    (metrics.stageWidth * safeFill) / rect.width,
    (metrics.stageHeight * safeFill) / rect.height,
  )
  const zoom = clampZoom(desiredScale / fitScale)
  const scale = fitScale * zoom

  const rectCenterX = rect.x + rect.width / 2
  const rectCenterY = rect.y + rect.height / 2
  const rawPanX = (metrics.imageWidth / 2 - rectCenterX) * scale
  const rawPanY = (metrics.imageHeight / 2 - rectCenterY) * scale
  const { panX, panY } = clampPan(rawPanX, rawPanY, zoom, metrics)

  return { zoom, panX, panY }
}

/**
 * Keyboard arrow nudge step in working-image pixels corresponding to a
 * constant number of on-screen CSS pixels (finer when zoomed in).
 */
export function keyboardNudgeImagePx(
  vp: ViewportState,
  metrics: StageMetrics,
  screenPx: number = KEYBOARD_NUDGE_SCREEN_PX,
): number {
  const box = getImageDisplayBox(vp, metrics)
  if (box.scale <= 0) return 1
  return Math.max(1, Math.round(screenPx / box.scale))
}

/** Step zoom in by ZOOM_STEP (x1.5), clamped to MAX_ZOOM. */
export function stepZoomIn(currentZoom: number): number {
  return clampZoom(currentZoom * ZOOM_STEP)
}

/** Step zoom out by ZOOM_STEP (/1.5), clamped to MIN_ZOOM. */
export function stepZoomOut(currentZoom: number): number {
  return clampZoom(currentZoom / ZOOM_STEP)
}

/** Format zoom as an integer percentage string (e.g. "100%", "250%"). */
export function formatZoomPercent(zoom: number): string {
  return `${Math.round(clampZoom(zoom) * 100)}%`
}
