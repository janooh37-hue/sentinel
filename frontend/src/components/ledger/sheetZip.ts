import { Inflate } from 'fflate'

import { PreviewError } from './previewFormats'

const END = 0x06054b50
const CENTRAL = 0x02014b50
const LOCAL = 0x04034b50
const MAX_EXPANDED_BYTES = 48 * 1024 * 1024
const MAX_ENTRIES = 2_048
const requiredParts = {
  xlsx: ['[content_types].xml', 'xl/workbook.xml'],
  ods: ['content.xml', 'meta-inf/manifest.xml'],
}

/** Bound the actual inflation before SheetJS allocates any expanded buffers.
 * Both headers must describe the same entry, and the declared uncompressed
 * length must equal the streamed length. No circular or overlapping entries. */
export function verifyWorkbookZip(bytes: Uint8Array, extension: 'xlsx' | 'ods', inspect: (name: string) => ((bytes: Uint8Array, final: boolean) => void) | undefined): void {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = (offset: number) => view.getUint16(offset, true)
  const u32 = (offset: number) => view.getUint32(offset, true)
  let end = bytes.length - 22
  for (; end >= Math.max(0, bytes.length - 22 - 0xffff); end--) {
    if (u32(end) === END && end + 22 + u16(end + 20) === bytes.length) break
  }
  if (end < 0 || end < bytes.length - 22 - 0xffff || u32(end) !== END || u16(end + 4) || u16(end + 6)) throw new PreviewError('invalid')
  const count = u16(end + 10)
  const directory = u32(end + 16)
  if (!count || u16(end + 8) !== count || directory + u32(end + 12) !== end) throw new PreviewError('invalid')
  if (count > MAX_ENTRIES) throw new PreviewError('limit')

  const decoder = new TextDecoder()
  const names = new Set<string>()
  const ranges: { start: number; end: number }[] = []
  let expanded = 0

  for (let offset = directory, index = 0; index < count; index++) {
    if (offset + 46 > end || u32(offset) !== CENTRAL) throw new PreviewError('invalid')
    const flags = u16(offset + 8)
    const method = u16(offset + 10)
    const packed = u32(offset + 20)
    const unpacked = u32(offset + 24)
    const nameLength = u16(offset + 28)
    const local = u32(offset + 42)
    const nameEnd = offset + 46 + nameLength
    const next = nameEnd + u16(offset + 30) + u16(offset + 32)
    if (next > end || !nameLength || u16(offset + 34) || local + 30 > directory || u32(local) !== LOCAL) throw new PreviewError('invalid')
    if (flags & 1) throw new PreviewError('encryption')
    if (method !== 0 && method !== 8) throw new PreviewError('unsupported')
    expanded += unpacked
    if (expanded > MAX_EXPANDED_BYTES) throw new PreviewError('limit')
    if (u16(local + 6) !== flags || u16(local + 8) !== method || u16(local + 26) !== nameLength) throw new PreviewError('invalid')
    if (!(flags & 8) && (u32(local + 18) !== packed || u32(local + 22) !== unpacked)) throw new PreviewError('invalid')
    const data = local + 30 + nameLength + u16(local + 28)
    if (data + packed > directory) throw new PreviewError('invalid')
    const nameBytes = bytes.subarray(offset + 46, nameEnd)
    if (nameBytes.some((byte, i) => byte !== bytes[local + 30 + i])) throw new PreviewError('invalid')
    const name = decoder.decode(nameBytes).toLowerCase()
    if (names.has(name)) throw new PreviewError('invalid')
    names.add(name)
    ranges.push({ start: local, end: data + packed })

    const consume = inspect(name)
    if (method === 0) {
      if (packed !== unpacked) throw new PreviewError('invalid')
      if (consume) {
        for (let position = 0; position < packed; position += 65_536) {
          const until = Math.min(packed, position + 65_536)
          consume(bytes.subarray(data + position, data + until), until === packed)
        }
      }
    } else {
      let produced = 0
      const stream = new Inflate((chunk, final) => {
        produced += chunk.length
        if (produced > unpacked) throw new PreviewError('limit')
        consume?.(chunk, final)
      })
      // A small compressed chunk also bounds the inflater's temporary output.
      for (let pos = 0; pos < packed; pos += 4096) {
        const until = Math.min(packed, pos + 4096)
        stream.push(bytes.subarray(data + pos, data + until), until === packed)
      }
      if (!packed || produced !== unpacked) throw new PreviewError('invalid')
    }
    offset = next
    if (index === count - 1 && offset !== end) throw new PreviewError('invalid')
  }
  ranges.sort((a, b) => a.start - b.start)
  if (ranges.some((range, index) => index > 0 && range.start < ranges[index - 1].end)) throw new PreviewError('invalid')
  for (const part of requiredParts[extension]) {
    if (!names.has(part)) throw new PreviewError('invalid')
  }
}
