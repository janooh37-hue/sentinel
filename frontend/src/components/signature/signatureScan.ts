/**
 * Pure client-side image processing helpers for scanned/photographed signatures.
 *
 * No React imports — unit-testable in isolation. All crop coordinates are
 * PHYSICAL image pixels (top-left origin) and never mirror in RTL.
 *
 * Pipeline summary:
 *  - loadScanSource: validates PNG/JPEG/WEBP or PDF (via pdfjs-dist at ~240 dpi)
 *  - suggestCrop: detects signature ink bbox while ignoring a ~2% page border
 *    band (scanner edge lines) and tiny isolated dust specks
 *  - extractSignature: crops, computes luminance, estimates local paper
 *    background via morphological closing + smoothing (removes shadows & grey
 *    paper), maps darkness by `strength` to anti-aliased alpha, drops tiny
 *    specks, renders pure black (#000) ink on transparent, trims + pads,
 *    caps longest side at 2000 px, and pads up to >= 60x30 (backend floor).
 */

import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist'

export interface CropRect {
  /** Physical image coordinates (px, top-left origin; never mirrored in RTL). */
  x: number
  y: number
  width: number
  height: number
}

export type ScanErrorCode =
  | 'UNSUPPORTED_TYPE'
  | 'DECODE_FAILED'
  | 'EMPTY_IMAGE'
  | 'PDF_RENDER_FAILED'

export class ScanSourceError extends Error {
  readonly code: ScanErrorCode

  constructor(code: ScanErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'ScanSourceError'
    this.code = code
  }
}

export interface ScanSource {
  readonly kind: 'image' | 'pdf'
  readonly pageCount: number
  /** Render 1-based page number to full-resolution ImageData. */
  renderPage: (pageNumber: number) => Promise<ImageData>
  dispose: () => void
}

export interface ExtractSignatureOptions {
  /** Ink strength in [0, 1] (default 0.5). Higher captures fainter ink; lower cuts background more aggressively. */
  strength: number
}

export const ACCEPTED_SCAN_ACCEPT = 'image/png,image/jpeg,image/webp,application/pdf'
export const MIN_OUTPUT_WIDTH = 60
export const MIN_OUTPUT_HEIGHT = 30
export const MAX_OUTPUT_LONG_SIDE = 2000
export const MAX_WORKING_LONG_SIDE = 2500
export const DEFAULT_INK_STRENGTH = 0.5
export const MIN_CROP_SIZE = 24

const SUPPORTED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])
const SUPPORTED_IMAGE_EXT = /\.(png|jpe?g|webp)$/i
const SUPPORTED_PDF_EXT = /\.pdf$/i

// ~240 dpi relative to PDF's 72 pt/in, capped to avoid mobile canvas OOM.
const PDF_TARGET_SCALE = 240 / 72
const MAX_PDF_RASTER_PIXELS = 12_000_000
const MAX_SOURCE_LONG_SIDE = 3600

// 8-connected neighbor offsets for speck filtering.
const NEIGHBOR_DX = [-1, 0, 1, -1, 1, -1, 0, 1] as const
const NEIGHBOR_DY = [-1, -1, -1, 0, 0, 1, 1, 1] as const

/** Create an ImageData instance safely in both browsers and jsdom. */
export function createImageData(
  width: number,
  height: number,
  data?: Uint8ClampedArray<ArrayBuffer>,
): ImageData {
  const buf = data ?? new Uint8ClampedArray(width * height * 4)
  if (typeof ImageData !== 'undefined') {
    return new ImageData(buf, width, height)
  }
  return {
    width,
    height,
    data: buf,
    colorSpace: 'srgb',
  } as ImageData
}

/** Classify a File as 'image', 'pdf', or null (unsupported). */
export function classifyScanFile(file: File): 'image' | 'pdf' | null {
  const mime = file.type.toLowerCase().trim()
  if (mime === 'application/pdf') return 'pdf'
  if (SUPPORTED_IMAGE_MIME.has(mime)) return 'image'
  // If the browser reported a non-empty unsupported MIME (e.g. image/heic, image/gif),
  // reject it even if the filename extension looks misleading.
  if (mime !== '') return null
  if (SUPPORTED_PDF_EXT.test(file.name)) return 'pdf'
  if (SUPPORTED_IMAGE_EXT.test(file.name)) return 'image'
  return null
}

/**
 * Load an image (PNG/JPEG/WEBP) or PDF file into a ScanSource.
 * Rejects unsupported types with `ScanSourceError('UNSUPPORTED_TYPE')`.
 */
export async function loadScanSource(file: File): Promise<ScanSource> {
  const kind = classifyScanFile(file)
  if (!kind) {
    throw new ScanSourceError('UNSUPPORTED_TYPE', `Unsupported file type: ${file.type || file.name}`)
  }

  if (kind === 'image') {
    return loadImageSource(file)
  }
  return loadPdfSource(file)
}

async function loadCanvasImageSource(file: File): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      }
    } catch {
      // Fall through to HTMLImageElement decoding.
    }
  }
  const loaded = await decodeViaHtmlImage(file)
  return {
    source: loaded.img,
    width: loaded.width,
    height: loaded.height,
    cleanup: loaded.cleanup,
  }
}

async function decodeImageToImageData(file: File): Promise<ImageData> {
  const { source, width: naturalW, height: naturalH, cleanup } = await loadCanvasImageSource(file)

  try {
    if (naturalW <= 0 || naturalH <= 0) {
      throw new ScanSourceError('EMPTY_IMAGE', 'Image has zero dimensions')
    }
    const longSide = Math.max(naturalW, naturalH)
    const scale = longSide > MAX_SOURCE_LONG_SIDE ? MAX_SOURCE_LONG_SIDE / longSide : 1
    const w = Math.max(1, Math.round(naturalW * scale))
    const h = Math.max(1, Math.round(naturalH * scale))

    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) {
      throw new ScanSourceError('DECODE_FAILED', '2D canvas context unavailable')
    }
    // Composite over white so transparent PNG inputs don't become black ink.
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, w, h)
    ctx.drawImage(source, 0, 0, w, h)
    const imageData = ctx.getImageData(0, 0, w, h)
    canvas.width = 0
    canvas.height = 0
    return imageData
  } finally {
    cleanup()
  }
}

function decodeViaHtmlImage(file: File): Promise<{
  img: HTMLImageElement
  width: number
  height: number
  cleanup: () => void
}> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    const cleanup = (): void => {
      img.onload = null
      img.onerror = null
      img.removeAttribute('src')
      URL.revokeObjectURL(url)
    }
    img.onload = () => {
      if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        cleanup()
        reject(new ScanSourceError('EMPTY_IMAGE', 'Image has zero dimensions'))
        return
      }
      resolve({ img, width: img.naturalWidth, height: img.naturalHeight, cleanup })
    }
    img.onerror = () => {
      cleanup()
      reject(new ScanSourceError('DECODE_FAILED', 'Image could not be decoded'))
    }
    img.src = url
  })
}

async function loadImageSource(file: File): Promise<ScanSource> {
  const imageData = await decodeImageToImageData(file)
  let disposed = false
  return {
    kind: 'image',
    pageCount: 1,
    renderPage: async (pageNumber: number): Promise<ImageData> => {
      if (disposed) throw new DOMException('Aborted', 'AbortError')
      if (pageNumber !== 1) {
        throw new ScanSourceError('DECODE_FAILED', 'Image only has page 1')
      }
      return imageData
    },
    dispose: () => {
      disposed = true
    },
  }
}

async function loadPdfSource(file: File): Promise<ScanSource> {
  const [pdfjsLib, { pdfWorkerUrl }] = await Promise.all([
    import('pdfjs-dist'),
    import('@/lib/pdf'),
  ])
  pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl

  let disposed = false
  let loadingTask: PDFDocumentLoadingTask | undefined
  let doc: PDFDocumentProxy | undefined
  const activeRenderTasks = new Set<RenderTask>()
  const activePages = new Set<PDFPageProxy>()
  // Keep only the most recently rendered page (~22 MB RGBA at 240 dpi A4)
  // so browsing a multi-page scan never accumulates unbounded memory.
  let cachedPage: { pageNumber: number; image: ImageData } | null = null

  try {
    const buffer = await file.arrayBuffer()
    loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer), disableFontFace: true })
    doc = await loadingTask.promise
  } catch (err) {
    if (loadingTask) void loadingTask.destroy().catch(() => undefined)
    throw new ScanSourceError(
      'PDF_RENDER_FAILED',
      err instanceof Error ? err.message : 'PDF could not be opened',
    )
  }

  if (doc.numPages <= 0) {
    void loadingTask.destroy().catch(() => undefined)
    throw new ScanSourceError('EMPTY_IMAGE', 'PDF contains no pages')
  }

  const loadedDoc = doc
  return {
    kind: 'pdf',
    pageCount: loadedDoc.numPages,
    renderPage: async (pageNumber: number): Promise<ImageData> => {
      if (disposed) throw new DOMException('Aborted', 'AbortError')
      if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > loadedDoc.numPages) {
        throw new ScanSourceError('PDF_RENDER_FAILED', `Invalid PDF page ${pageNumber}`)
      }
      if (cachedPage && cachedPage.pageNumber === pageNumber) {
        return cachedPage.image
      }
      // Drop the previous raster before decoding a different page to cap peak RAM.
      cachedPage = null

      let pdfPage: PDFPageProxy | undefined
      const canvas = document.createElement('canvas')
      try {
        pdfPage = await loadedDoc.getPage(pageNumber)
        if (disposed) {
          pdfPage.cleanup()
          throw new DOMException('Aborted', 'AbortError')
        }
        activePages.add(pdfPage)
        const base = pdfPage.getViewport({ scale: 1 })
        const maxScaleForMem = Math.sqrt(
          MAX_PDF_RASTER_PIXELS / Math.max(1, base.width * base.height),
        )
        const scale = Math.min(PDF_TARGET_SCALE, maxScaleForMem)
        const viewport = pdfPage.getViewport({ scale })
        canvas.width = Math.max(1, Math.floor(viewport.width))
        canvas.height = Math.max(1, Math.floor(viewport.height))
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) {
          throw new ScanSourceError('PDF_RENDER_FAILED', '2D canvas context unavailable')
        }
        ctx.fillStyle = '#ffffff'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        const task = pdfPage.render({ canvas, canvasContext: ctx, viewport })
        activeRenderTasks.add(task)
        try {
          await task.promise
        } finally {
          activeRenderTasks.delete(task)
        }
        if (disposed) throw new DOMException('Aborted', 'AbortError')
        const rendered = ctx.getImageData(0, 0, canvas.width, canvas.height)
        cachedPage = { pageNumber, image: rendered }
        return rendered
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err
        if (err instanceof ScanSourceError) throw err
        throw new ScanSourceError(
          'PDF_RENDER_FAILED',
          err instanceof Error ? err.message : 'PDF page render failed',
        )
      } finally {
        if (pdfPage) {
          pdfPage.cleanup()
          activePages.delete(pdfPage)
        }
        canvas.width = 0
        canvas.height = 0
      }
    },
    dispose: () => {
      disposed = true
      for (const task of activeRenderTasks) task.cancel()
      for (const p of activePages) p.cleanup()
      activeRenderTasks.clear()
      activePages.clear()
      cachedPage = null
      if (loadingTask) void loadingTask.destroy().catch(() => undefined)
    },
  }
}

/**
 * Clamp a crop rectangle to stay within [0, width] x [0, height] with a
 * minimum size of `minSize` (capped to the image dimensions).
 */
export function clampCrop(
  rect: CropRect,
  width: number,
  height: number,
  minSize: number = MIN_CROP_SIZE,
): CropRect {
  const imgW = Math.max(0, Math.floor(width))
  const imgH = Math.max(0, Math.floor(height))
  if (imgW === 0 || imgH === 0) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    return { x: 0, y: 0, width: imgW, height: imgH }
  }
  const safeMin = Number.isFinite(minSize) ? Math.max(1, Math.round(minSize)) : 1
  const minW = Math.min(safeMin, imgW)
  const minH = Math.min(safeMin, imgH)

  const clampedW = Math.max(minW, Math.min(imgW, Math.round(rect.width)))
  const clampedH = Math.max(minH, Math.min(imgH, Math.round(rect.height)))
  const clampedX = Math.max(0, Math.min(imgW - clampedW, Math.round(rect.x)))
  const clampedY = Math.max(0, Math.min(imgH - clampedH, Math.round(rect.y)))

  return { x: clampedX, y: clampedY, width: clampedW, height: clampedH }
}

/** Rotate an ImageData 90 degrees clockwise ('cw') or counter-clockwise ('ccw'). */
export function rotate90(image: ImageData, dir: 'cw' | 'ccw'): ImageData {
  const { width: w, height: h, data: src } = image
  const outW = h
  const outH = w
  const dst = new Uint8ClampedArray(outW * outH * 4)

  if (dir === 'cw') {
    for (let y = 0; y < h; y += 1) {
      const dstX = h - 1 - y
      const srcRow = y * w
      for (let x = 0; x < w; x += 1) {
        const sIdx = (srcRow + x) * 4
        const dIdx = (x * outW + dstX) * 4
        dst[dIdx] = src[sIdx]
        dst[dIdx + 1] = src[sIdx + 1]
        dst[dIdx + 2] = src[sIdx + 2]
        dst[dIdx + 3] = src[sIdx + 3]
      }
    }
  } else {
    for (let y = 0; y < h; y += 1) {
      const srcRow = y * w
      for (let x = 0; x < w; x += 1) {
        const dstY = w - 1 - x
        const sIdx = (srcRow + x) * 4
        const dIdx = (dstY * outW + y) * 4
        dst[dIdx] = src[sIdx]
        dst[dIdx + 1] = src[sIdx + 1]
        dst[dIdx + 2] = src[sIdx + 2]
        dst[dIdx + 3] = src[sIdx + 3]
      }
    }
  }

  return createImageData(outW, outH, dst)
}

/**
 * Downscale an ImageData using separable area averaging so thin pen strokes
 * are preserved cleanly. Returns `image` unchanged if already within limit.
 */
export function downscaleImageData(image: ImageData, maxLongSide: number): ImageData {
  const { width: w, height: h } = image
  const longSide = Math.max(w, h)
  if (longSide <= maxLongSide || maxLongSide <= 0) {
    return image
  }
  const scale = maxLongSide / longSide
  const dstW = Math.max(1, Math.round(w * scale))
  const dstH = Math.max(1, Math.round(h * scale))
  return resizeAreaRGBA(image, dstW, dstH)
}

function resizeAreaRGBA(image: ImageData, dstW: number, dstH: number): ImageData {
  const { width: srcW, height: srcH, data: src } = image
  if (srcW === dstW && srcH === dstH) return image

  // Horizontal pass: srcW x srcH -> dstW x srcH
  const horiz = new Float32Array(dstW * srcH * 4)
  const scaleX = srcW / dstW
  for (let dx = 0; dx < dstW; dx += 1) {
    const x0 = dx * scaleX
    const x1 = (dx + 1) * scaleX
    const sxStart = Math.floor(x0)
    const sxEnd = Math.min(srcW - 1, Math.ceil(x1) - 1)
    const span = x1 - x0
    for (let y = 0; y < srcH; y += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      const rowBase = y * srcW
      for (let sx = sxStart; sx <= sxEnd; sx += 1) {
        const wgt = Math.min(sx + 1, x1) - Math.max(sx, x0)
        const sIdx = (rowBase + sx) * 4
        r += src[sIdx] * wgt
        g += src[sIdx + 1] * wgt
        b += src[sIdx + 2] * wgt
        a += src[sIdx + 3] * wgt
      }
      const hIdx = (y * dstW + dx) * 4
      horiz[hIdx] = r / span
      horiz[hIdx + 1] = g / span
      horiz[hIdx + 2] = b / span
      horiz[hIdx + 3] = a / span
    }
  }

  // Vertical pass: dstW x srcH -> dstW x dstH
  const out = new Uint8ClampedArray(dstW * dstH * 4)
  const scaleY = srcH / dstH
  for (let dy = 0; dy < dstH; dy += 1) {
    const y0 = dy * scaleY
    const y1 = (dy + 1) * scaleY
    const syStart = Math.floor(y0)
    const syEnd = Math.min(srcH - 1, Math.ceil(y1) - 1)
    const span = y1 - y0
    for (let dx = 0; dx < dstW; dx += 1) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = syStart; sy <= syEnd; sy += 1) {
        const wgt = Math.min(sy + 1, y1) - Math.max(sy, y0)
        const hIdx = (sy * dstW + dx) * 4
        r += horiz[hIdx] * wgt
        g += horiz[hIdx + 1] * wgt
        b += horiz[hIdx + 2] * wgt
        a += horiz[hIdx + 3] * wgt
      }
      const dIdx = (dy * dstW + dx) * 4
      out[dIdx] = Math.round(r / span)
      out[dIdx + 1] = Math.round(g / span)
      out[dIdx + 2] = Math.round(b / span)
      out[dIdx + 3] = Math.round(a / span)
    }
  }

  return createImageData(dstW, dstH, out)
}

/** Compute perceptual luminance (0..255) for a cropped region, compositing transparency onto white. */
function computeLuminanceCrop(image: ImageData, crop: CropRect): Float32Array {
  const { width: imgW, data } = image
  const { x: cx, y: cy, width: cw, height: ch } = crop
  const lum = new Float32Array(cw * ch)

  for (let y = 0; y < ch; y += 1) {
    const srcRow = (cy + y) * imgW + cx
    const dstRow = y * cw
    for (let x = 0; x < cw; x += 1) {
      const idx = (srcRow + x) * 4
      const a = data[idx + 3]
      let r = data[idx]
      let g = data[idx + 1]
      let b = data[idx + 2]
      if (a < 255) {
        const af = a / 255
        const inv = 255 * (1 - af)
        r = r * af + inv
        g = g * af + inv
        b = b * af + inv
      }
      lum[dstRow + x] = 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
  }

  return lum
}

/** O(N) 1D sliding window maximum or minimum with monotonic deque. */
function slidingExtreme1D(
  src: Float32Array,
  dst: Float32Array,
  n: number,
  radius: number,
  mode: 'max' | 'min',
  deque: Int32Array,
): void {
  const r = Math.min(Math.max(0, radius), Math.max(0, n - 1))
  let head = 0
  let tail = 0
  const isMax = mode === 'max'

  for (let j = 0; j < n + r; j += 1) {
    if (j < n) {
      const v = src[j]
      if (isMax) {
        while (tail > head && src[deque[tail - 1]] <= v) tail -= 1
      } else {
        while (tail > head && src[deque[tail - 1]] >= v) tail -= 1
      }
      deque[tail] = j
      tail += 1
    }
    const outIdx = j - r
    if (outIdx >= 0) {
      const minAllowed = outIdx - r
      while (head < tail && deque[head] < minAllowed) head += 1
      dst[outIdx] = src[deque[head]]
    }
  }
}

/** Separable 2D sliding window max or min filter. */
function filterExtreme2D(
  src: Float32Array,
  w: number,
  h: number,
  radius: number,
  mode: 'max' | 'min',
): Float32Array {
  const temp = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  const maxDim = Math.max(w, h)
  const lineIn = new Float32Array(maxDim)
  const lineOut = new Float32Array(maxDim)
  const deque = new Int32Array(maxDim)

  // Horizontal pass
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * w
    for (let x = 0; x < w; x += 1) lineIn[x] = src[rowStart + x]
    slidingExtreme1D(lineIn, lineOut, w, radius, mode, deque)
    for (let x = 0; x < w; x += 1) temp[rowStart + x] = lineOut[x]
  }

  // Vertical pass
  for (let x = 0; x < w; x += 1) {
    for (let y = 0; y < h; y += 1) lineIn[y] = temp[y * w + x]
    slidingExtreme1D(lineIn, lineOut, h, radius, mode, deque)
    for (let y = 0; y < h; y += 1) out[y * w + x] = lineOut[y]
  }

  return out
}

/** Separable 2D box blur with O(1) running sum per pixel. */
function boxBlur2D(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const r = Math.max(0, radius)
  if (r === 0) return new Float32Array(src)

  const temp = new Float32Array(w * h)
  const out = new Float32Array(w * h)

  // Horizontal pass
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * w
    let sum = 0
    let count = 0
    const initEnd = Math.min(w - 1, r)
    for (let x = 0; x <= initEnd; x += 1) {
      sum += src[rowStart + x]
      count += 1
    }
    for (let x = 0; x < w; x += 1) {
      temp[rowStart + x] = sum / count
      const nextRight = x + r + 1
      if (nextRight < w) {
        sum += src[rowStart + nextRight]
        count += 1
      }
      const oldLeft = x - r
      if (oldLeft >= 0) {
        sum -= src[rowStart + oldLeft]
        count -= 1
      }
    }
  }

  // Vertical pass
  for (let x = 0; x < w; x += 1) {
    let sum = 0
    let count = 0
    const initEnd = Math.min(h - 1, r)
    for (let y = 0; y <= initEnd; y += 1) {
      sum += temp[y * w + x]
      count += 1
    }
    for (let y = 0; y < h; y += 1) {
      out[y * w + x] = sum / count
      const nextBottom = y + r + 1
      if (nextBottom < h) {
        sum += temp[nextBottom * w + x]
        count += 1
      }
      const oldTop = y - r
      if (oldTop >= 0) {
        sum -= temp[oldTop * w + x]
        count -= 1
      }
    }
  }

  return out
}

/**
 * Estimate smooth local paper brightness across the image.
 *
 * Uses morphological closing (dilate -> erode) on a coarse max-pooled luminance
 * grid followed by light box smoothing and bilinear upsampling. Closing erases
 * dark ink strokes narrower than ~2*r while preserving linear illumination
 * gradients without shifting the paper tone.
 */
function estimateLocalBackground(lum: Float32Array, w: number, h: number): Float32Array {
  const maxGridSide = 160
  const scale = Math.max(1, Math.ceil(Math.max(w, h) / maxGridSide))
  const gw = Math.ceil(w / scale)
  const gh = Math.ceil(h / scale)

  let grid: Float32Array
  if (scale === 1) {
    grid = lum
  } else {
    grid = new Float32Array(gw * gh)
    for (let gy = 0; gy < gh; gy += 1) {
      const y0 = gy * scale
      const y1 = Math.min(h, y0 + scale)
      for (let gx = 0; gx < gw; gx += 1) {
        const x0 = gx * scale
        const x1 = Math.min(w, x0 + scale)
        let peak = 0
        for (let y = y0; y < y1; y += 1) {
          const row = y * w
          for (let x = x0; x < x1; x += 1) {
            const v = lum[row + x]
            if (v > peak) peak = v
          }
        }
        grid[gy * gw + gx] = peak
      }
    }
  }

  const closeRadius = Math.max(6, Math.round(Math.max(gw, gh) * 0.08))
  const dilated = filterExtreme2D(grid, gw, gh, closeRadius, 'max')
  const closed = filterExtreme2D(dilated, gw, gh, closeRadius, 'min')
  const blurRadius = Math.max(2, Math.round(closeRadius / 3))
  const smooth = boxBlur2D(closed, gw, gh, blurRadius)

  if (scale === 1) {
    return smooth
  }

  // Bilinear upsample back to w x h.
  const bg = new Float32Array(w * h)
  for (let y = 0; y < h; y += 1) {
    const fy = (y + 0.5) / scale - 0.5
    const y0 = Math.max(0, Math.min(gh - 1, Math.floor(fy)))
    const y1 = Math.min(gh - 1, y0 + 1)
    const ty = Math.max(0, Math.min(1, fy - y0))
    const row0 = y0 * gw
    const row1 = y1 * gw
    const dstRow = y * w

    for (let x = 0; x < w; x += 1) {
      const fx = (x + 0.5) / scale - 0.5
      const x0 = Math.max(0, Math.min(gw - 1, Math.floor(fx)))
      const x1 = Math.min(gw - 1, x0 + 1)
      const tx = Math.max(0, Math.min(1, fx - x0))

      const top = smooth[row0 + x0] * (1 - tx) + smooth[row0 + x1] * tx
      const bot = smooth[row1 + x0] * (1 - tx) + smooth[row1 + x1] * tx
      bg[dstRow + x] = top * (1 - ty) + bot * ty
    }
  }

  return bg
}

/**
 * Convert luminance + local background into an anti-aliased ink coverage mask (0..255).
 */
function computeCoverageMask(
  lum: Float32Array,
  bg: Float32Array,
  strength: number,
): Uint8ClampedArray {
  const s = Number.isFinite(strength) ? Math.max(0, Math.min(1, strength)) : DEFAULT_INK_STRENGTH
  // Higher strength lowers both cutoffs so fainter pen strokes become solid black;
  // lower strength raises cutoffs to discard bleed-through and heavy paper texture.
  const whitePoint = 0.24 - 0.18 * s // 0.24 (s=0) -> 0.15 (s=0.5) -> 0.06 (s=1)
  const blackPoint = 0.72 - 0.44 * s // 0.72 (s=0) -> 0.50 (s=0.5) -> 0.28 (s=1)
  const invSpan = 1 / Math.max(0.05, blackPoint - whitePoint)

  const n = lum.length
  const alpha = new Uint8ClampedArray(n)
  for (let i = 0; i < n; i += 1) {
    const localBg = bg[i]
    if (localBg < 16) continue
    const darkness = 1 - lum[i] / localBg
    if (darkness <= whitePoint) continue
    if (darkness >= blackPoint) {
      alpha[i] = 255
      continue
    }
    const cov = Math.round((darkness - whitePoint) * invSpan * 255)
    alpha[i] = cov >= 8 ? cov : 0
  }
  return alpha
}

/**
 * Zero out 8-connected components with fewer than `minArea` pixels.
 * Modifies `mask` in place.
 */
function removeSpecks(mask: Uint8ClampedArray, w: number, h: number, minArea: number): void {
  if (minArea <= 1) return
  const n = w * h
  const visited = new Uint8Array(n)
  const queue = new Int32Array(n)

  for (let start = 0; start < n; start += 1) {
    if (mask[start] === 0 || visited[start] !== 0) continue

    let head = 0
    let tail = 0
    queue[tail] = start
    tail += 1
    visited[start] = 1

    while (head < tail) {
      const idx = queue[head]
      head += 1
      const px = idx % w
      const py = (idx - px) / w

      for (let d = 0; d < 8; d += 1) {
        const nx = px + NEIGHBOR_DX[d]
        const ny = py + NEIGHBOR_DY[d]
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue
        const nIdx = ny * w + nx
        if (mask[nIdx] === 0 || visited[nIdx] !== 0) continue
        visited[nIdx] = 1
        queue[tail] = nIdx
        tail += 1
      }
    }

    if (tail < minArea) {
      for (let i = 0; i < tail; i += 1) {
        mask[queue[i]] = 0
      }
    }
  }
}

/**
 * Suggest an initial crop rectangle around the signature ink.
 *
 * Ignores a ~2% border band on each side (scanner edge lines) and small
 * isolated speck components so they do not pull the crop out to the page edge.
 * Falls back to the full image when no ink is detected.
 */
export function suggestCrop(image: ImageData): CropRect {
  const { width: fullW, height: fullH } = image
  if (fullW <= 0 || fullH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }

  // Work on a bounded copy so 300-dpi A4 scans stay instant.
  const working = downscaleImageData(image, 600)
  const w = working.width
  const h = working.height
  const scaleX = fullW / w
  const scaleY = fullH / h

  const lum = computeLuminanceCrop(working, { x: 0, y: 0, width: w, height: h })
  const bg = estimateLocalBackground(lum, w, h)
  const mask = computeCoverageMask(lum, bg, DEFAULT_INK_STRENGTH)

  // Ignore a ~2% border band on each side (minimum 2 px when image allows)
  // to discard scanner edge shadows and 1-2 px border lines.
  const marginX = Math.min(Math.floor(w * 0.1), Math.max(2, Math.round(w * 0.02)))
  const marginY = Math.min(Math.floor(h * 0.1), Math.max(2, Math.round(h * 0.02)))
  for (let y = 0; y < h; y += 1) {
    const row = y * w
    if (y < marginY || y >= h - marginY) {
      mask.fill(0, row, row + w)
      continue
    }
    for (let x = 0; x < marginX; x += 1) mask[row + x] = 0
    for (let x = w - marginX; x < w; x += 1) mask[row + x] = 0
  }

  // Drop isolated dust specks before computing the suggested bounding box.
  const minCompArea = Math.max(10, Math.min(60, Math.round(w * h * 0.00012)))
  removeSpecks(mask, w, h, minCompArea)

  let minX = w
  let minY = h
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < h; y += 1) {
    const row = y * w
    for (let x = 0; x < w; x += 1) {
      if (mask[row + x] > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return { x: 0, y: 0, width: fullW, height: fullH }
  }

  // Add breathing room around the detected ink so nearby dots/descenders are included.
  const boxW = maxX - minX + 1
  const boxH = maxY - minY + 1
  const padX = Math.max(12, Math.round(boxW * 0.12))
  const padY = Math.max(12, Math.round(boxH * 0.16))

  const rx = Math.max(0, minX - padX) * scaleX
  const ry = Math.max(0, minY - padY) * scaleY
  const rx2 = Math.min(w, maxX + 1 + padX) * scaleX
  const ry2 = Math.min(h, maxY + 1 + padY) * scaleY

  return clampCrop(
    { x: rx, y: ry, width: rx2 - rx, height: ry2 - ry },
    fullW,
    fullH,
    MIN_CROP_SIZE,
  )
}

/**
 * Extract pure black (#000) ink on a transparent background from `crop`.
 *
 * Output is trimmed tightly to the ink + small pad, capped at 2000 px on the
 * longest side, and padded to at least 60x30 (matching backend validation).
 */
export function extractSignature(
  image: ImageData,
  crop: CropRect,
  opts: ExtractSignatureOptions = { strength: DEFAULT_INK_STRENGTH },
): ImageData {
  const safeCrop = clampCrop(crop, image.width, image.height, 1)
  if (safeCrop.width === 0 || safeCrop.height === 0) {
    return createImageData(MIN_OUTPUT_WIDTH, MIN_OUTPUT_HEIGHT)
  }

  const cw = safeCrop.width
  const ch = safeCrop.height
  const lum = computeLuminanceCrop(image, safeCrop)
  const bg = estimateLocalBackground(lum, cw, ch)
  const alpha = computeCoverageMask(lum, bg, opts.strength)

  // Drop tiny isolated dust specks while preserving real signature dots (e.g. i-dot).
  const speckThreshold = Math.max(3, Math.min(25, Math.round(cw * ch * 0.00004)))
  removeSpecks(alpha, cw, ch, speckThreshold)

  // Find tight ink bounding box.
  let minX = cw
  let minY = ch
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < ch; y += 1) {
    const row = y * cw
    for (let x = 0; x < cw; x += 1) {
      if (alpha[row + x] > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return createImageData(MIN_OUTPUT_WIDTH, MIN_OUTPUT_HEIGHT)
  }

  // Trim to ink bbox + small breathing margin.
  const inkW = maxX - minX + 1
  const inkH = maxY - minY + 1
  const pad = Math.max(4, Math.round(Math.max(inkW, inkH) * 0.04))
  const trimW = inkW + pad * 2
  const trimH = inkH + pad * 2

  const trimBuf = new Uint8ClampedArray(trimW * trimH * 4)
  for (let y = 0; y < inkH; y += 1) {
    const srcRow = (minY + y) * cw + minX
    const dstRow = (pad + y) * trimW + pad
    for (let x = 0; x < inkW; x += 1) {
      const a = alpha[srcRow + x]
      if (a > 0) {
        // Pure black RGB (0, 0, 0) + anti-aliased alpha.
        trimBuf[(dstRow + x) * 4 + 3] = a
      }
    }
  }

  let result = createImageData(trimW, trimH, trimBuf)

  // Cap longest side at MAX_OUTPUT_LONG_SIDE (2000 px).
  if (Math.max(result.width, result.height) > MAX_OUTPUT_LONG_SIDE) {
    result = downscaleImageData(result, MAX_OUTPUT_LONG_SIDE)
    // Ensure RGB remains strictly 0,0,0 after resampling.
    const d = result.data
    for (let i = 0; i < d.length; i += 4) {
      d[i] = 0
      d[i + 1] = 0
      d[i + 2] = 0
    }
  }

  // Pad up to backend minimum dimensions (60x30) if smaller.
  if (result.width < MIN_OUTPUT_WIDTH || result.height < MIN_OUTPUT_HEIGHT) {
    const finalW = Math.max(result.width, MIN_OUTPUT_WIDTH)
    const finalH = Math.max(result.height, MIN_OUTPUT_HEIGHT)
    const offsetX = Math.floor((finalW - result.width) / 2)
    const offsetY = Math.floor((finalH - result.height) / 2)
    const padded = new Uint8ClampedArray(finalW * finalH * 4)
    const src = result.data
    for (let y = 0; y < result.height; y += 1) {
      const srcRow = y * result.width
      const dstRow = (offsetY + y) * finalW + offsetX
      for (let x = 0; x < result.width; x += 1) {
        padded[(dstRow + x) * 4 + 3] = src[(srcRow + x) * 4 + 3]
      }
    }
    result = createImageData(finalW, finalH, padded)
  }

  return result
}

/** True if `image` contains at least one non-transparent pixel. */
export function hasInk(image: ImageData): boolean {
  const d = image.data
  for (let i = 3; i < d.length; i += 4) {
    if (d[i] > 0) return true
  }
  return false
}

/** Encode an ImageData to a PNG data URL via an offscreen canvas. */
export function toPngDataUrl(image: ImageData): string {
  const canvas = document.createElement('canvas')
  canvas.width = image.width
  canvas.height = image.height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new ScanSourceError('DECODE_FAILED', '2D canvas context unavailable')
  }
  ctx.putImageData(image, 0, 0)
  const url = canvas.toDataURL('image/png')
  canvas.width = 0
  canvas.height = 0
  return url
}
