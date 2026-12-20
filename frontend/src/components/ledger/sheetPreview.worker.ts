import Papa from 'papaparse'
import * as XLSX from 'xlsx'

import { MAX_TEXT_BYTES, PreviewError, readPreviewText } from './previewFormats'
import { MAX_SHEET_CELLS, MAX_SHEET_COLUMNS, MAX_SHEET_ROWS, type GridCell, type GridSheet, type SheetRequest, type SheetResult, type SheetWorkerRequest, type SheetWorkerResult } from './sheetPreviewTypes'
import { workbookMetadata } from './sheetMetadata'

const MAX_TEXT = 4_000_000
const MAX_CELL_TEXT = 32_767
const MAX_SHEETS = 128
const PARSED_ROWS = MAX_SHEET_ROWS + 1

interface SheetData {
  meta: GridSheet
  cells: Map<number, GridCell>
}

let sheets: SheetData[] = []

function cellBudget(): (text: string) => void {
  let count = 0
  let chars = 0
  return (text) => {
    chars += text.length
    if (++count > MAX_SHEET_CELLS || chars > MAX_TEXT || text.length > MAX_CELL_TEXT) throw new PreviewError('limit')
  }
}

function readCsv(text: string): SheetData[] {
  const cells = new Map<number, GridCell>()
  const reserve = cellBudget()
  let rows = 0
  let columns = 0
  let failure: unknown
  Papa.parse<string[]>(text, {
    dynamicTyping: false,
    delimitersToGuess: [',', ';', '\t', '|'],
    step(result, parser) {
      try {
        if (result.errors.some((error) => error.code !== 'UndetectableDelimiter')) throw new PreviewError('invalid')
        const row = result.data
        if (rows >= MAX_SHEET_ROWS || row.length > MAX_SHEET_COLUMNS) throw new PreviewError('limit')
        for (let column = 0; column < row.length; column++) {
          const text = row[column]
          if (!text) continue
          reserve(text)
          cells.set(rows * MAX_SHEET_COLUMNS + column, { text })
        }
        columns = Math.max(columns, row.length)
        rows++
      } catch (error) {
        failure = error
        parser.abort()
      }
    },
  })
  if (failure) throw failure
  return [{ meta: { name: '', rowOffset: 0, columnOffset: 0, rows: Math.max(1, rows), columns: Math.max(1, columns) }, cells }]
}

function readWorkbook(bytes: Uint8Array, extension: string, password?: string): SheetData[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const compound = bytes.length >= 8 && view.getUint32(0) === 0xd0cf11e0 && view.getUint32(4) === 0xa1b11ae1
  const zipExtension = extension === 'xlsx' || extension === 'ods' ? extension : undefined
  if (zipExtension) {
    // Workbook OOXML encrypted by Office is wrapped in a Compound File. The
    // local grid parser only supports the older XLS XOR password format.
    if (compound) throw new PreviewError('encryption')
  } else if (extension !== 'xls' || (!compound && !(bytes[0] === 0x09 && (bytes[1] === 0 || bytes[1] === 2 || bytes[1] === 4 || bytes[1] === 8)))) {
    throw new PreviewError('invalid')
  }

  const metadata = zipExtension ? workbookMetadata(bytes, zipExtension) : undefined
  let book: XLSX.WorkBook
  try {
    book = XLSX.read(bytes, {
      type: 'array',
      cellHTML: false,
      cellStyles: true,
      cellFormula: true,
      sheetStubs: extension !== 'ods',
      sheetRows: PARSED_ROWS,
      password,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (/unsupported.*encrypt|encrypt.*unsupported|unsupported.*password/i.test(message)) throw new PreviewError('encryption')
    if (/password|encrypt/i.test(message)) throw new PreviewError('locked')
    throw error
  }
  if (book.SheetNames.length > MAX_SHEETS) throw new PreviewError('limit')
  const reserve = cellBudget()
  const result: SheetData[] = []
  for (let index = 0; index < book.SheetNames.length; index++) {
    const name = book.SheetNames[index]
    if (book.Workbook?.Sheets?.[index]?.Hidden || metadata?.hidden.has(name)) continue
    const source = book.Sheets[name]
    const missing = metadata?.missing.get(name)
    const range = XLSX.utils.decode_range(source?.['!fullref'] ?? source?.['!ref'] ?? 'A1')
    const rows = range.e.r - range.s.r + 1
    const columns = range.e.c - range.s.c + 1
    // SheetJS cuts off at an absolute row, not a span from the first cell.
    if (range.e.r >= PARSED_ROWS || rows > MAX_SHEET_ROWS || columns > MAX_SHEET_COLUMNS) throw new PreviewError('limit')
    if (!Number.isSafeInteger(rows) || !Number.isSafeInteger(columns) || rows < 1 || columns < 1) throw new PreviewError('invalid')
    const cells = new Map<number, GridCell>()
    if (source) for (const address in source) {
      if (address.startsWith('!') || !Object.hasOwn(source, address)) continue
      const { r, c } = XLSX.utils.decode_cell(address)
      const row = r - range.s.r
      const column = c - range.s.c
      if (row < 0 || row >= rows || column < 0 || column >= columns) continue
      const cell = source[address] as XLSX.CellObject
      const noValue = Boolean(cell.f || cell.F) && (cell.v == null || cell.t === 'z' || missing?.has(address) || (typeof cell.v === 'number' && !Number.isFinite(cell.v)))
      const text = noValue ? '' : cell.w ?? XLSX.utils.format_cell(cell)
      if (!text && !noValue) continue
      reserve(text)
      cells.set(row * MAX_SHEET_COLUMNS + column, { text, numeric: cell.t === 'n', noValue })
    }
    const widths = source?.['!cols']
    result.push({
      cells,
      meta: {
        name, rowOffset: range.s.r, columnOffset: range.s.c, rows, columns,
        widths: widths && Array.from({ length: columns }, (_, col) => {
          const column = widths[col + range.s.c]
          const pixels = column?.wpx ?? (column?.wch ? 8 * column.wch + 18 : 148)
          return Number.isFinite(pixels) ? Math.max(84, Math.min(360, Math.round(pixels))) : 148
        }),
      },
    })
  }
  return result
}

async function run(message: SheetRequest): Promise<SheetResult> {
  if (message.kind === 'open') {
    if (message.extension === 'csv' && message.blob.size > MAX_TEXT_BYTES) throw new PreviewError('limit')
    const bytes = new Uint8Array(await message.blob.arrayBuffer())
    sheets = message.extension === 'csv' ? readCsv(readPreviewText(bytes, message.encoding)) : readWorkbook(bytes, message.extension, message.password)
    return { kind: 'sheets', sheets: sheets.map((sheet) => sheet.meta) }
  }

  const cells = sheets[message.sheet].cells
  if (message.kind === 'window') {
    const entries: [number, GridCell][] = []
    for (let row = message.rowStart; row <= message.rowEnd; row++) {
      for (let column = message.columnStart; column <= message.columnEnd; column++) {
        const key = row * MAX_SHEET_COLUMNS + column
        const cell = cells.get(key)
        if (cell) entries.push([key, cell])
      }
    }
    return { kind: 'cells', entries }
  }

  const query = message.query.toLocaleLowerCase()
  const after = message.after ? message.after.row * MAX_SHEET_COLUMNS + message.after.column : -1
  let first = Infinity
  let next = Infinity
  for (const [key, cell] of cells) {
    if (!cell.text.toLocaleLowerCase().includes(query)) continue
    if (key < first) first = key
    if (key > after && key < next) next = key
  }
  const match = Number.isFinite(next) ? next : first
  return { kind: 'match', position: Number.isFinite(match) ? { row: Math.floor(match / MAX_SHEET_COLUMNS), column: match % MAX_SHEET_COLUMNS } : null }
}

self.onmessage = (event: MessageEvent<SheetWorkerRequest>) => {
  const message = event.data
  const respond = (result: SheetResult): void => self.postMessage({ ...result, id: message.id } satisfies SheetWorkerResult)
  void run(message).then(respond, (error: unknown) => respond({ kind: 'error', reason: error instanceof PreviewError ? error.reason : 'invalid' }))
}
