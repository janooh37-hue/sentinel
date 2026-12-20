// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import * as XLSX from 'xlsx'

import type { SheetRequest, SheetWorkerRequest, SheetWorkerResult } from './sheetPreviewTypes'

let nextId = 0
let receive: (result: SheetWorkerResult) => void
const dedicatedWorker = {
  onmessage: undefined as ((event: MessageEvent<SheetWorkerRequest>) => void) | undefined,
  postMessage: (result: SheetWorkerResult) => receive(result),
}

beforeAll(async () => {
  // Install the worker host before its entry point registers onmessage.
  vi.stubGlobal('self', dedicatedWorker)
  await import('./sheetPreview.worker')
})
afterAll(() => { vi.unstubAllGlobals() })

function request(message: SheetRequest): Promise<SheetWorkerResult> {
  const handler = dedicatedWorker.onmessage
  if (!handler) throw new Error('Spreadsheet worker did not initialize')
  const id = ++nextId
  return new Promise((resolve) => {
    receive = resolve
    handler(new MessageEvent('message', { data: { ...message, id } }))
  })
}

function open(bytes: ArrayBuffer | Uint8Array, extension: string): Promise<SheetWorkerResult> {
  return request({ kind: 'open', blob: new Blob([ArrayBuffer.isView(bytes) ? new Uint8Array(bytes) : bytes]), extension, encoding: 'unicode' })
}

function workbook() {
  const book = XLSX.utils.book_new()
  const sheet = XLSX.utils.aoa_to_sheet([['00017', 0, 0, 1500.5]])
  sheet.B1 = { t: 'n', f: '5+3' }
  sheet.C1 = { t: 'n', f: '5-5', v: 0 }
  sheet.D1.z = '#,##0.00'
  XLSX.utils.book_append_sheet(book, sheet, 'Receipts')
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['Private worksheet']]), 'Reserve')
  return book
}

const firstRow = { kind: 'window', sheet: 0, rowStart: 0, rowEnd: 0, columnStart: 0, columnEnd: 3 } as const

describe('spreadsheet file adapters', () => {
  it('keeps a cached XLSX zero distinct from a formula without a saved result and excludes hidden sheets', async () => {
    const book = workbook()
    XLSX.utils.book_set_sheet_visibility(book, 'Reserve', 2)
    const original: ArrayBuffer = XLSX.write(book, { type: 'array', bookType: 'xlsx', compression: true })
    const files = unzipSync(new Uint8Array(original))
    const sheet = 'xl/worksheets/sheet1.xml'
    files[sheet] = strToU8(strFromU8(files[sheet]).replace(/<c r="B1"[^>]*>.*?<\/c>/u, '<c r="B1"><f>5+3</f></c>'))
    const value = await open(zipSync(files), 'xlsx')
    expect(value.kind === 'sheets' && value.sheets.map((sheet) => sheet.name)).toEqual(['Receipts'])
    const row = await request(firstRow)
    expect(row.kind === 'cells' && row.entries.map(([column, cell]) => [column, cell.text, cell.noValue])).toEqual([
      [0, '00017', false], [1, '', true], [2, '0', false], [3, '1,500.50', false],
    ])
  })

  it('rejects an offset range that SheetJS would silently truncate at the absolute row cutoff', async () => {
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, {
      '!ref': 'A50000:A120000',
      A50000: { t: 's', v: 'First entry' },
      A120000: { t: 's', v: 'Total due' },
    }, 'Payments')
    const bytes: ArrayBuffer = XLSX.write(book, { type: 'array', bookType: 'xlsx' })
    expect(await open(bytes, 'xlsx')).toMatchObject({ kind: 'error', reason: 'limit' })
  })

  it('reads real BIFF XLS cached values and formats', async () => {
    const bytes: ArrayBuffer = XLSX.write(workbook(), { type: 'array', bookType: 'biff8' })
    const value = await open(bytes, 'xls')
    expect(value.kind === 'sheets' && value.sheets.map((sheet) => sheet.name)).toContain('Receipts')
    const row = await request(firstRow)
    expect(row.kind === 'cells' && row.entries.map(([, cell]) => cell.text)).toContain('1,500.50')
  })

  it('keeps a Calc sheet with a hidden table style out of ODS tabs', async () => {
    const original: ArrayBuffer = XLSX.write(workbook(), { type: 'array', bookType: 'ods' })
    const files = unzipSync(new Uint8Array(original))
    const content = strFromU8(files['content.xml'])
      .replace('</office:automatic-styles>', '<style:style style:name="hidden-table" style:family="table"><style:table-properties table:display="false"/></style:style></office:automatic-styles>')
      .replace(/<table:table\b(?=[^>]*table:name="Reserve")[^>]*>/u, (tag) => tag.replace(/\s+table:style-name="[^"]*"/u, '').replace(/>$/u, ' table:style-name="hidden-table">'))
    files['content.xml'] = strToU8(content)
    const value = await open(zipSync(files), 'ods')
    expect(value.kind === 'sheets' && value.sheets.map((sheet) => sheet.name)).toEqual(['Receipts'])
    const row = await request(firstRow)
    expect(row.kind === 'cells' && row.entries.map(([, cell]) => cell.text)).toContain('00017')
  })

  it('keeps semicolon-delimited CSV, line breaks and formula-looking text literal', async () => {
    const bytes = new TextEncoder().encode('00017;"المرفق\nالمالي";"=1+1"\r\n00018;أقلام;لا')
    await open(bytes.buffer, 'csv')
    const row = await request(firstRow)
    expect(row.kind === 'cells' && row.entries.map(([, cell]) => cell.text)).toEqual(['00017', 'المرفق\nالمالي', '=1+1'])
    const match = await request({ kind: 'find', sheet: 0, query: 'أقلام' })
    expect(match.kind === 'match' && match.position).toEqual({ row: 1, column: 1 })
  })
})
