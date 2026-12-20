import type { PreviewFailure, TextEncoding } from './previewFormats'

export const MAX_SHEET_COLUMNS = 1_024
export const MAX_SHEET_ROWS = 100_000
export const MAX_SHEET_CELLS = 200_000

export interface GridSheet {
  name: string
  rowOffset: number
  columnOffset: number
  rows: number
  columns: number
  widths?: number[]
}

export interface GridCell {
  text: string
  numeric?: boolean
  noValue?: boolean
}

export interface GridPosition {
  row: number
  column: number
}

export type SheetRequest =
  | { kind: 'open'; blob: Blob; extension: string; encoding: TextEncoding; password?: string }
  | { kind: 'window'; sheet: number; rowStart: number; rowEnd: number; columnStart: number; columnEnd: number }
  | { kind: 'find'; sheet: number; query: string; after?: GridPosition }

export type SheetResult =
  | { kind: 'sheets'; sheets: GridSheet[] }
  | { kind: 'cells'; entries: [number, GridCell][] }
  | { kind: 'match'; position: GridPosition | null }
  | { kind: 'error'; reason: PreviewFailure }

export type SheetWorkerRequest = SheetRequest & { id: number }
export type SheetWorkerResult = SheetResult & { id: number }
