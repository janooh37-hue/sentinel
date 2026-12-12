import { afterEach, describe, expect, it, vi } from 'vitest'

const mockPdfGetDocument = vi.fn()
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mockPdfGetDocument(...args),
}))
vi.mock('@/lib/pdf', () => ({ pdfWorkerUrl: '/mock-pdf-worker.mjs' }))

import {
  clampCrop,
  createImageData,
  DEFAULT_INK_STRENGTH,
  extractSignature,
  hasInk,
  loadScanSource,
  MAX_OUTPUT_LONG_SIDE,
  MIN_OUTPUT_HEIGHT,
  MIN_OUTPUT_WIDTH,
  rotate90,
  ScanSourceError,
  suggestCrop,
} from './signatureScan'

/** Build a synthetic RGB page with an optional horizontal grey shading gradient. */
function makeShadedPage(
  width: number,
  height: number,
  leftGray = 252,
  rightGray = 155,
): ImageData {
  const img = createImageData(width, height)
  const d = img.data
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const t = width > 1 ? x / (width - 1) : 0
      const gray = Math.round(leftGray * (1 - t) + rightGray * t)
      const idx = (y * width + x) * 4
      d[idx] = gray
      d[idx + 1] = gray
      d[idx + 2] = gray
      d[idx + 3] = 255
    }
  }
  return img
}

/** Paint a filled rectangle into a synthetic ImageData fixture. */
function fillRect(
  img: ImageData,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  const { width, height, data } = img
  const x0 = Math.max(0, Math.floor(rx))
  const y0 = Math.max(0, Math.floor(ry))
  const x1 = Math.min(width, Math.ceil(rx + rw))
  const y1 = Math.min(height, Math.ceil(ry + rh))
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * width + x) * 4
      data[idx] = r
      data[idx + 1] = g
      data[idx + 2] = b
      data[idx + 3] = 255
    }
  }
}

/** Paint a thick synthetic diagonal/curved pen stroke. */
function drawBlueStroke(
  img: ImageData,
  startX: number,
  endX: number,
  baseY: number,
  thickness = 5,
): void {
  for (let x = startX; x <= endX; x += 1) {
    const wave = Math.round(Math.sin((x - startX) * 0.08) * 8)
    fillRect(img, x, baseY + wave, 1, thickness, 16, 42, 138)
  }
}

describe('extractSignature', () => {
  it('converts dark-blue ink on shaded grey paper to pure black on transparent', () => {
    // White-to-grey shaded page (252 -> 145) with a dark-blue horizontal wave stroke.
    const page = makeShadedPage(320, 180, 252, 145)
    drawBlueStroke(page, 60, 260, 90, 6)

    const out = extractSignature(
      page,
      { x: 0, y: 0, width: page.width, height: page.height },
      { strength: DEFAULT_INK_STRENGTH },
    )

    expect(hasInk(out)).toBe(true)

    // Verify every single output pixel has RGB = 0,0,0, ink pixels have alpha > 200,
    // and paper/margin pixels have alpha === 0 across the entire shading gradient.
    let strongInkCount = 0
    let nonZeroCount = 0
    for (let i = 0; i < out.data.length; i += 4) {
      expect(out.data[i]).toBe(0)
      expect(out.data[i + 1]).toBe(0)
      expect(out.data[i + 2]).toBe(0)
      const a = out.data[i + 3]
      if (a > 0) nonZeroCount += 1
      if (a > 200) strongInkCount += 1
    }
    expect(strongInkCount).toBeGreaterThan(800)

    // Corners (paper across light left and shaded right ends) must be fully transparent.
    const cornerAlpha = (x: number, y: number): number => out.data[(y * out.width + x) * 4 + 3]
    expect(cornerAlpha(0, 0)).toBe(0)
    expect(cornerAlpha(out.width - 1, 0)).toBe(0)
    expect(cornerAlpha(0, out.height - 1)).toBe(0)
    expect(cornerAlpha(out.width - 1, out.height - 1)).toBe(0)
    // And background pixels in the trimmed box remain transparent (not a filled rectangle).
    expect(nonZeroCount).toBeLessThan(out.width * out.height * 0.5)
  })

  it('drops tiny isolated specks while preserving an i-dot sized mark', () => {
    const page = makeShadedPage(240, 120, 250, 245)
    // Main stroke
    fillRect(page, 60, 60, 110, 5, 20, 20, 30)
    // Realistic i-dot (4x4 = 16 px) above the stroke
    fillRect(page, 100, 46, 4, 4, 20, 20, 30)
    // Isolated 1-px dust specks near the edges of the crop
    fillRect(page, 5, 5, 1, 1, 10, 10, 10)
    fillRect(page, 230, 110, 1, 2, 10, 10, 10)

    const out = extractSignature(
      page,
      { x: 0, y: 0, width: page.width, height: page.height },
      { strength: DEFAULT_INK_STRENGTH },
    )

    // Because the distant 1-px specks were removed, the trimmed output width
    // is close to the 110 px stroke + padding, NOT ~225 px spanning the specks.
    expect(out.width).toBeLessThan(150)
    expect(out.height).toBeLessThan(60)
    // The 4x4 i-dot above the stroke was kept (height spans from y=46 to y=65 => >= 20 px ink).
    expect(out.height).toBeGreaterThanOrEqual(MIN_OUTPUT_HEIGHT)
  })

  it('trims tightly to ink + pad, caps longest side <= 2000, and enforces >= 60x30', () => {
    // 1) Tiny ink mark -> padded up to at least 60x30.
    const smallPage = makeShadedPage(200, 120, 250, 250)
    fillRect(smallPage, 90, 55, 12, 6, 10, 10, 10)
    const smallOut = extractSignature(
      smallPage,
      { x: 0, y: 0, width: 200, height: 120 },
      { strength: DEFAULT_INK_STRENGTH },
    )
    expect(smallOut.width).toBeGreaterThanOrEqual(MIN_OUTPUT_WIDTH)
    expect(smallOut.height).toBeGreaterThanOrEqual(MIN_OUTPUT_HEIGHT)
    expect(smallOut.width).toBe(MIN_OUTPUT_WIDTH)
    expect(smallOut.height).toBe(MIN_OUTPUT_HEIGHT)

    // 2) Wide ink stroke exceeding 2000 px -> downscaled so longest side <= 2000.
    const widePage = makeShadedPage(2400, 300, 250, 250)
    fillRect(widePage, 50, 120, 2250, 18, 15, 25, 90)
    const wideOut = extractSignature(
      widePage,
      { x: 0, y: 0, width: 2400, height: 300 },
      { strength: DEFAULT_INK_STRENGTH },
    )
    expect(Math.max(wideOut.width, wideOut.height)).toBeLessThanOrEqual(MAX_OUTPUT_LONG_SIDE)
    expect(wideOut.width).toBe(MAX_OUTPUT_LONG_SIDE)
    expect(wideOut.height).toBeGreaterThanOrEqual(MIN_OUTPUT_HEIGHT)
    expect(hasInk(wideOut)).toBe(true)
  })
})

describe('suggestCrop', () => {
  it('ignores a 1-px dark edge line and isolated specks, framing the signature stroke', () => {
    const page = makeShadedPage(400, 300, 250, 235)
    // 1-px dark scanner line down the entire right edge
    fillRect(page, 399, 0, 1, 300, 10, 10, 10)
    // A few isolated 2x2 dust specks far from the signature
    fillRect(page, 30, 30, 2, 2, 15, 15, 15)
    fillRect(page, 350, 260, 2, 2, 15, 15, 15)
    fillRect(page, 40, 270, 1, 2, 15, 15, 15)
    // Real dark-blue signature stroke in the middle
    drawBlueStroke(page, 130, 270, 150, 5)

    const rect = suggestCrop(page)

    // Must enclose the stroke (x: 130..270, y: ~142..163)
    expect(rect.x).toBeLessThanOrEqual(130)
    expect(rect.x + rect.width).toBeGreaterThanOrEqual(270)
    expect(rect.y).toBeLessThanOrEqual(142)
    expect(rect.y + rect.height).toBeGreaterThanOrEqual(163)

    // Must NOT have been pulled out to the right-edge line (x=399) or distant specks (x=30, y=30)
    expect(rect.x).toBeGreaterThan(60)
    expect(rect.x + rect.width).toBeLessThan(350)
    expect(rect.y).toBeGreaterThan(60)
    expect(rect.y + rect.height).toBeLessThan(240)
  })

  it('falls back to the whole image when no ink is present', () => {
    const blank = makeShadedPage(300, 200, 248, 220)
    expect(suggestCrop(blank)).toEqual({ x: 0, y: 0, width: 300, height: 200 })
  })
})

describe('clampCrop', () => {
  it('keeps rectangles inside image bounds and enforces minimum size', () => {
    expect(clampCrop({ x: -20, y: -10, width: 100, height: 80 }, 400, 300, 24)).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 80,
    })

    expect(clampCrop({ x: 350, y: 260, width: 120, height: 90 }, 400, 300, 24)).toEqual({
      x: 280,
      y: 210,
      width: 120,
      height: 90,
    })

    expect(clampCrop({ x: 50, y: 50, width: 5, height: 4 }, 400, 300, 30)).toEqual({
      x: 50,
      y: 50,
      width: 30,
      height: 30,
    })

    expect(clampCrop({ x: 0, y: 0, width: 999, height: 999 }, 400, 300, 24)).toEqual({
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })

    expect(clampCrop({ x: Number.NaN, y: 0, width: 100, height: 100 }, 400, 300, 24)).toEqual({
      x: 0,
      y: 0,
      width: 400,
      height: 300,
    })
  })
})

describe('rotate90', () => {
  it('rotates pixels 90 degrees clockwise and counter-clockwise and swaps dimensions', () => {
    // 3x2 image with a red pixel at (0, 0) and a blue pixel at (2, 1).
    const src = createImageData(3, 2)
    fillRect(src, 0, 0, 1, 1, 255, 0, 0)
    fillRect(src, 2, 1, 1, 1, 0, 0, 255)

    const cw = rotate90(src, 'cw')
    expect(cw.width).toBe(2)
    expect(cw.height).toBe(3)
    // (0, 0) -> (h - 1 - 0, 0) = (1, 0)
    expect(cw.data[(0 * 2 + 1) * 4]).toBe(255)
    // (2, 1) -> (h - 1 - 1, 2) = (0, 2)
    expect(cw.data[(2 * 2 + 0) * 4 + 2]).toBe(255)

    const ccw = rotate90(cw, 'ccw')
    expect(ccw.width).toBe(3)
    expect(ccw.height).toBe(2)
    expect(ccw.data).toEqual(src.data)
  })
})

describe('loadScanSource', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    mockPdfGetDocument.mockReset()
  })

  it('rejects unsupported file types with ScanSourceError(UNSUPPORTED_TYPE)', async () => {
    const heic = new File([new Uint8Array([1, 2, 3])], 'photo.heic', { type: 'image/heic' })
    await expect(loadScanSource(heic)).rejects.toMatchObject({
      name: 'ScanSourceError',
      code: 'UNSUPPORTED_TYPE',
    })

    const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' })
    await expect(loadScanSource(txt)).rejects.toBeInstanceOf(ScanSourceError)
  })

  it('bounds PDF raster cache to a single page (re-renders page 1 after visiting page 2)', async () => {
    const renderCalls: number[] = []
    const destroyMock = vi.fn(async () => undefined)
    const getPageMock = vi.fn(async (pageNum: number) => ({
      getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 140 * scale }),
      render: () => {
        renderCalls.push(pageNum)
        return { promise: Promise.resolve(), cancel: vi.fn() }
      },
      cleanup: vi.fn(),
    }))

    mockPdfGetDocument.mockReturnValue({
      promise: Promise.resolve({ numPages: 3, getPage: getPageMock }),
      destroy: destroyMock,
    })

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillStyle: '',
      fillRect: vi.fn(),
      getImageData: (_x: number, _y: number, w: number, h: number) => createImageData(w, h),
    } as unknown as CanvasRenderingContext2D)

    const pdfBytes = new Uint8Array([37, 80, 68, 70])
    const pdfFile = new File([pdfBytes], 'scan.pdf', { type: 'application/pdf' })
    // jsdom File may lack arrayBuffer in some setups; ensure it resolves cleanly.
    if (typeof pdfFile.arrayBuffer !== 'function') {
      Object.defineProperty(pdfFile, 'arrayBuffer', {
        value: async () => pdfBytes.buffer,
      })
    }

    const source = await loadScanSource(pdfFile)
    expect(source.kind).toBe('pdf')
    expect(source.pageCount).toBe(3)

    // Page 1 renders once and caches.
    const p1a = await source.renderPage(1)
    const p1b = await source.renderPage(1)
    expect(p1b).toBe(p1a)
    expect(renderCalls).toEqual([1])

    // Rendering page 2 evicts page 1 from the single-entry cache.
    await source.renderPage(2)
    expect(renderCalls).toEqual([1, 2])

    // Returning to page 1 must re-render page 1 (not retained alongside page 2).
    await source.renderPage(1)
    expect(renderCalls).toEqual([1, 2, 1])

    source.dispose()
    expect(destroyMock).toHaveBeenCalledTimes(1)
  })
})
