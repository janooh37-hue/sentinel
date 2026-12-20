import { SaxesParser, type SaxesTagNS } from 'saxes'

import { PreviewError } from './previewFormats'
import { MAX_SHEET_CELLS } from './sheetPreviewTypes'
import { verifyWorkbookZip } from './sheetZip'

interface WorkbookMetadata {
  hidden: Set<string>
  missing: Map<string, Set<string>>
}

function attr(tag: SaxesTagNS, name: string): string | undefined {
  return tag.attributes[name]?.value ?? Object.values(tag.attributes).find((attribute) => attribute.local === name)?.value
}

function xml(open: (tag: SaxesTagNS) => void, close?: (tag: SaxesTagNS) => void, text?: (value: string) => void) {
  const parser = new SaxesParser({ xmlns: true })
  parser.on('opentag', open)
  if (close) parser.on('closetag', close)
  if (text) parser.on('text', text)
  parser.on('doctype', () => { throw new PreviewError('invalid') })
  let decoder: TextDecoder | undefined
  let prefix: number | undefined
  return (incoming: Uint8Array, final: boolean): void => {
    let bytes = incoming
    if (!decoder) {
      if (prefix !== undefined) {
        bytes = new Uint8Array(1 + incoming.length)
        bytes[0] = prefix
        bytes.set(incoming, 1)
      }
      if (bytes.length < 2 && !final) {
        prefix = bytes[0]
        return
      }
      const little = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0)
      const big = (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c)
      decoder = new TextDecoder(little ? 'utf-16le' : big ? 'utf-16be' : 'utf-8', { fatal: true })
    }
    parser.write(decoder.decode(bytes, { stream: !final }))
    if (final) parser.close()
  }
}

function relationPath(target: string): string {
  const path = target.startsWith('/') ? [] : ['xl']
  for (const part of decodeURI(target).split('/')) {
    if (part === '..') path.pop()
    else if (part !== '' && part !== '.') path.push(part)
  }
  return path.join('/').toLowerCase()
}

function repetitions(tag: SaxesTagNS, field: string): number {
  const raw = attr(tag, field)
  if (raw === undefined) return 1
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_048_576) throw new PreviewError('limit')
  return value
}

function isHidden(tag: SaxesTagNS): boolean {
  const display = attr(tag, 'display')
  return display === 'false' || display === '0'
}

/** The CE reader invents an XLSX zero when the formula has no saved result,
 * and does not parse ODS hidden-sheet styles. Read those facts directly from
 * the same bounded ZIP stream before projecting the visible cells. */
export function workbookMetadata(bytes: Uint8Array, extension: 'xlsx' | 'ods'): WorkbookMetadata {
  const hidden = new Set<string>()
  const missing = new Map<string, Set<string>>()
  const tables = new Map<string, string>()
  const hiddenStyles = new Set<string>()
  const sheetIds = new Map<string, string>()
  const relations = new Map<string, string>()
  const byPath = new Map<string, Set<string>>()
  let cells = 0

  verifyWorkbookZip(bytes, extension, (name) => {
    if (extension === 'ods') {
      if (name !== 'content.xml' && name !== 'styles.xml') return
      let tableStyle: string | undefined
      let depth = 0
      let spreadsheet = -1
      let rowDepth = -1
      let rowRepeat = 1
      return xml((tag) => {
        depth++
        if (tag.local === 'style' && attr(tag, 'family') === 'table') tableStyle = attr(tag, 'name')
        else if (tag.local === 'table-properties' && tableStyle && isHidden(tag)) hiddenStyles.add(tableStyle)
        else if (tag.local === 'spreadsheet') spreadsheet = depth
        else if (tag.local === 'table' && spreadsheet > 0 && depth === spreadsheet + 1) {
          const sheet = attr(tag, 'name')
          if (sheet && isHidden(tag)) hidden.add(sheet)
          const style = attr(tag, 'style-name')
          if (sheet && style) tables.set(sheet, style)
        } else if (tag.local === 'table-row' && spreadsheet > 0) {
          rowDepth = depth
          rowRepeat = repetitions(tag, 'number-rows-repeated')
        } else if (tag.local === 'table-cell' && rowDepth > 0 && depth === rowDepth + 1) {
          // Empty self-closing runs are cheap offsets in the parser. Material
          // runs are actual allocations and must be bounded before parsing.
          if (!tag.isSelfClosing || attr(tag, 'value-type') === 'string') {
            cells += rowRepeat * repetitions(tag, 'number-columns-repeated')
            if (cells > MAX_SHEET_CELLS) throw new PreviewError('limit')
          }
        }
      }, (tag) => {
        if (tag.local === 'style') tableStyle = undefined
        if (depth === spreadsheet) spreadsheet = -1
        if (depth === rowDepth) rowDepth = -1
        depth--
      })
    }
    if (name === 'xl/workbook.xml') return xml((tag) => {
      if (tag.local !== 'sheet') return
      const sheet = attr(tag, 'name')
      const id = attr(tag, 'id')
      if (sheet && id) sheetIds.set(sheet, id)
    })
    if (name === 'xl/_rels/workbook.xml.rels') return xml((tag) => {
      if (tag.local !== 'Relationship' || attr(tag, 'TargetMode') === 'External' || !attr(tag, 'Type')?.endsWith('/worksheet')) return
      const id = attr(tag, 'Id')
      const target = attr(tag, 'Target')
      if (id && target) relations.set(id, relationPath(target))
    })
    if (!name.endsWith('.xml')) return
    let worksheet = false
    let cell: { address: string; stringResult: boolean; cached: boolean } | undefined
    let value = false
    let uncached: Set<string> | undefined
    return xml((tag) => {
      if (tag.local === 'worksheet') worksheet = true
      if (!worksheet) return
      if (tag.local === 'c') {
        if (++cells > MAX_SHEET_CELLS) throw new PreviewError('limit')
        const address = attr(tag, 'r')
        if (address) cell = { address, cached: false, stringResult: attr(tag, 't') === 'str' }
      } else if (cell && tag.local === 'v') {
        value = true
        if (cell.stringResult) cell.cached = true
      } else if (cell && tag.local === 'is') cell.cached = true
    }, (tag) => {
      if (tag.local === 'v') value = false
      if (tag.local !== 'c' || !cell) return
      if (!cell.cached) {
        if (!uncached) {
          uncached = new Set()
          byPath.set(name, uncached)
        }
        uncached.add(cell.address)
      }
      cell = undefined
    }, (data) => { if (cell && value && data.trim()) cell.cached = true })
  })

  for (const [sheet, style] of tables) if (hiddenStyles.has(style)) hidden.add(sheet)
  for (const [sheet, id] of sheetIds) {
    const path = relations.get(id)
    const addresses = path && byPath.get(path)
    if (addresses) missing.set(sheet, addresses)
  }
  return { hidden, missing }
}
