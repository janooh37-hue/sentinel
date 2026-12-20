import { PreviewError } from './previewFormats'

interface ImageSize {
  width: number
  height: number
}

export interface ImageInfo extends ImageSize {
  mime: string
}

const MAX_DIMENSION = 16_384
const MAX_PIXELS = 20_000_000

export function assertImageSize(width: number, height: number): void {
  if (!width || !height) throw new PreviewError('invalid')
  if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) throw new PreviewError('limit')
}

function jpegSize(bytes: Uint8Array, view: DataView): ImageSize | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === 0xd9 || marker === 0xda || offset + 2 > bytes.length) return
    const length = view.getUint16(offset)
    if (length < 2 || offset + length > bytes.length) return
    if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && length >= 8) {
      return { width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) }
    }
    offset += length
  }
}

function decodedSize(extension: string, bytes: Uint8Array, view: DataView, signature: string): ImageInfo | undefined {
  if (extension === 'jpg' || extension === 'jpeg') {
    const size = jpegSize(bytes, view)
    return size && { ...size, mime: 'image/jpeg' }
  }
  if (extension === 'png' && bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a && signature.slice(12, 16) === 'IHDR') {
    return { width: view.getUint32(16), height: view.getUint32(20), mime: 'image/png' }
  }
  if (extension === 'gif' && bytes.length >= 10 && /^GIF8[79]a/.test(signature)) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true), mime: 'image/gif' }
  }
  if (extension === 'bmp' && bytes.length >= 26 && signature.startsWith('BM')) {
    const header = view.getUint32(14, true)
    if (header === 12) return { width: view.getUint16(18, true), height: view.getUint16(20, true), mime: 'image/bmp' }
    if (header >= 40) return { width: view.getInt32(18, true), height: Math.abs(view.getInt32(22, true)), mime: 'image/bmp' }
  }
  if (extension === 'webp' && bytes.length >= 30 && signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP') {
    const chunk = signature.slice(12, 16)
    if (chunk === 'VP8X') {
      return { width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(26, true) >>> 8), mime: 'image/webp' }
    }
    if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const dims = view.getUint32(21, true)
      return { width: 1 + (dims & 0x3fff), height: 1 + ((dims >>> 14) & 0x3fff), mime: 'image/webp' }
    }
    if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff, mime: 'image/webp' }
    }
  }
}

export async function inspectPreviewImage(blob: Blob, extension: string): Promise<ImageInfo> {
  // JPEG's SOF follows the APP segments (including EXIF and ICC). Other
  // formats expose their dimension header directly at the start of the file.
  const limit = extension === 'jpeg' || extension === 'jpg' ? 1024 * 1024 : 30
  const header = await blob.slice(0, limit).arrayBuffer()
  const bytes = new Uint8Array(header)
  const signature = String.fromCharCode(...bytes.subarray(0, 16))
  const info = decodedSize(extension, bytes, new DataView(header), signature)
  if (!info || info.width <= 0 || info.height <= 0) throw new PreviewError('invalid')
  assertImageSize(info.width, info.height)
  return info
}
