import { describe, expect, it } from 'vitest'

import {
  autoFitToRect,
  clampPan,
  clampZoom,
  computeFitScale,
  cropRectToScreen,
  FIT_VIEWPORT,
  formatZoomPercent,
  getImageDisplayBox,
  imageToScreen,
  keyboardNudgeImagePx,
  MAX_ZOOM,
  MIN_ZOOM,
  panByDelta,
  pinchViewport,
  screenDeltaToImageDelta,
  screenToImage,
  stepZoomIn,
  stepZoomOut,
  zoomAroundPoint,
  type StageMetrics,
} from './cropViewport'

// Phone-sized stage (390px wide dialog -> ~360x420 stage) viewing an A4 scan (1750x2480).
const PHONE_A4: StageMetrics = {
  stageWidth: 360,
  stageHeight: 420,
  imageWidth: 1750,
  imageHeight: 2480,
  fitPadding: 24,
}

describe('clampZoom & stepZoom', () => {
  it('clamps to [1, 8], snaps near-1 values to 1, and handles non-finite inputs', () => {
    expect(clampZoom(0.5)).toBe(MIN_ZOOM)
    expect(clampZoom(1.01)).toBe(MIN_ZOOM)
    expect(clampZoom(2.5)).toBe(2.5)
    expect(clampZoom(12)).toBe(MAX_ZOOM)
    expect(clampZoom(Number.NaN)).toBe(MIN_ZOOM)
  })

  it('steps in/out by x1.5 and formats zoom percentage cleanly', () => {
    expect(stepZoomIn(1)).toBeCloseTo(1.5)
    expect(stepZoomIn(6)).toBe(MAX_ZOOM)
    expect(stepZoomOut(1.5)).toBe(MIN_ZOOM)
    expect(stepZoomOut(1)).toBe(MIN_ZOOM)
    expect(formatZoomPercent(1)).toBe('100%')
    expect(formatZoomPercent(2.5)).toBe('250%')
    expect(formatZoomPercent(8)).toBe('800%')
  })
})

describe('coordinate conversions (image <-> screen)', () => {
  it('round-trips imageToScreen and screenToImage accurately at arbitrary zoom and pan', () => {
    const vp = { zoom: 3.5, panX: 42, panY: -65 }
    const imgPt = { x: 640, y: 1120 }
    const scrPt = imageToScreen(imgPt, vp, PHONE_A4)
    const back = screenToImage(scrPt, vp, PHONE_A4)

    expect(back.x).toBeCloseTo(imgPt.x, 6)
    expect(back.y).toBeCloseTo(imgPt.y, 6)
  })

  it('scales screen deltas inversely with zoom so zoomed drags map to exact image deltas', () => {
    const fitDelta = screenDeltaToImageDelta(30, 15, FIT_VIEWPORT, PHONE_A4)
    const zoomedDelta = screenDeltaToImageDelta(30, 15, { zoom: 3, panX: 20, panY: -10 }, PHONE_A4)

    expect(zoomedDelta.x).toBeCloseTo(fitDelta.x / 3, 6)
    expect(zoomedDelta.y).toBeCloseTo(fitDelta.y / 3, 6)
  })

  it('maps cropRectToScreen cleanly matching imageToScreen', () => {
    const vp = { zoom: 2.5, panX: -30, panY: 50 }
    const rect = { x: 400, y: 900, width: 500, height: 200 }
    const screenRect = cropRectToScreen(rect, vp, PHONE_A4)
    const topLeft = imageToScreen({ x: rect.x, y: rect.y }, vp, PHONE_A4)
    const box = getImageDisplayBox(vp, PHONE_A4)

    expect(screenRect.x).toBeCloseTo(topLeft.x, 6)
    expect(screenRect.y).toBeCloseTo(topLeft.y, 6)
    expect(screenRect.width).toBeCloseTo(rect.width * box.scale, 6)
    expect(screenRect.height).toBeCloseTo(rect.height * box.scale, 6)
  })
})

describe('clampPan & panByDelta', () => {
  it('locks pan to 0 when at Fit (zoom = 1)', () => {
    expect(clampPan(500, -500, 1, PHONE_A4)).toEqual({ panX: 0, panY: 0 })
  })

  it('prevents dragging the image out of view while allowing edges to reach fitPadding', () => {
    const vp = panByDelta({ zoom: 4, panX: 0, panY: 0 }, 99999, 99999, PHONE_A4)
    const box = getImageDisplayBox(vp, PHONE_A4)
    expect(box.originX).toBeCloseTo(PHONE_A4.fitPadding, 4)
    expect(box.originY).toBeCloseTo(PHONE_A4.fitPadding, 4)

    const vpNeg = panByDelta({ zoom: 4, panX: 0, panY: 0 }, -99999, -99999, PHONE_A4)
    const boxNeg = getImageDisplayBox(vpNeg, PHONE_A4)
    expect(boxNeg.originX + boxNeg.width).toBeCloseTo(PHONE_A4.stageWidth - PHONE_A4.fitPadding, 4)
    expect(boxNeg.originY + boxNeg.height).toBeCloseTo(PHONE_A4.stageHeight - PHONE_A4.fitPadding, 4)
  })
})

describe('zoomAroundPoint & pinchViewport', () => {
  it('keeps the image pixel under the cursor fixed when zooming around a point', () => {
    const startVp = { zoom: 2, panX: 0, panY: 0 }
    const anchor = { x: 240, y: 150 }
    const imgBefore = screenToImage(anchor, startVp, PHONE_A4)

    const nextVp = zoomAroundPoint(startVp, 4, anchor, PHONE_A4)
    const imgAfter = screenToImage(anchor, nextVp, PHONE_A4)

    expect(nextVp.zoom).toBe(4)
    expect(imgAfter.x).toBeCloseTo(imgBefore.x, 4)
    expect(imgAfter.y).toBeCloseTo(imgBefore.y, 4)
  })

  it('scales and pans smoothly around the pinch midpoint', () => {
    const startVp = { zoom: 2, panX: 0, panY: 0 }
    const startMid = { x: 180, y: 210 }
    const nextMid = { x: 200, y: 190 }
    const imgUnderStartMid = screenToImage(startMid, startVp, PHONE_A4)

    const nextVp = pinchViewport(startVp, startMid, nextMid, 100, 180, PHONE_A4)
    expect(nextVp.zoom).toBeCloseTo(3.6, 4)
    const imgUnderNextMid = screenToImage(nextMid, nextVp, PHONE_A4)
    expect(imgUnderNextMid.x).toBeCloseTo(imgUnderStartMid.x, 4)
    expect(imgUnderNextMid.y).toBeCloseTo(imgUnderStartMid.y, 4)
  })
})

describe('autoFitToRect', () => {
  it('zooms a middle-of-A4 signature to fill ~65% of a phone stage and centers it', () => {
    const sigRect = { x: 600, y: 1100, width: 450, height: 180 }
    const vp = autoFitToRect(sigRect, PHONE_A4)

    expect(vp.zoom).toBeGreaterThan(2)
    expect(vp.zoom).toBeLessThanOrEqual(MAX_ZOOM)

    const screenRect = cropRectToScreen(sigRect, vp, PHONE_A4)
    const fillX = screenRect.width / PHONE_A4.stageWidth
    const fillY = screenRect.height / PHONE_A4.stageHeight
    // Dominant axis fills ~65% (within 60-70%)
    expect(Math.max(fillX, fillY)).toBeCloseTo(0.65, 2)
    // Centered in stage
    expect(screenRect.x + screenRect.width / 2).toBeCloseTo(PHONE_A4.stageWidth / 2, 1)
    expect(screenRect.y + screenRect.height / 2).toBeCloseTo(PHONE_A4.stageHeight / 2, 1)
  })

  it('caps at MAX_ZOOM for a tiny mark and never drops below MIN_ZOOM for full-page crop', () => {
    const tiny = { x: 850, y: 1200, width: 40, height: 20 }
    expect(autoFitToRect(tiny, PHONE_A4).zoom).toBe(MAX_ZOOM)

    const wholePage = { x: 0, y: 0, width: PHONE_A4.imageWidth, height: PHONE_A4.imageHeight }
    expect(autoFitToRect(wholePage, PHONE_A4)).toEqual(FIT_VIEWPORT)
  })
})

describe('keyboardNudgeImagePx', () => {
  it('produces finer image-pixel steps as zoom increases', () => {
    const fitStep = keyboardNudgeImagePx(FIT_VIEWPORT, PHONE_A4, 8)
    const zoomedStep = keyboardNudgeImagePx({ zoom: 4, panX: 0, panY: 0 }, PHONE_A4, 8)
    const fitScale = computeFitScale(PHONE_A4)

    expect(fitStep).toBe(Math.max(1, Math.round(8 / fitScale)))
    expect(zoomedStep).toBe(Math.max(1, Math.round(8 / (fitScale * 4))))
    expect(zoomedStep).toBeLessThan(fitStep)
  })
})
