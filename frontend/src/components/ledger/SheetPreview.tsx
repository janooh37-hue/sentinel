import { useEffect, useEffectEvent, useId, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { FileText, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { cn } from '@/lib/utils'

import { PasswordPrompt, PreviewNotice, PreviewPending, previewBarClass, previewToolClass } from './PreviewControls'
import { PreviewError, type PreviewFailure, type TextEncoding } from './previewFormats'
import { MAX_SHEET_COLUMNS, type GridCell, type GridPosition, type GridSheet, type SheetRequest, type SheetResult, type SheetWorkerResult } from './sheetPreviewTypes'

interface PendingRequest {
  resolve: (result: SheetResult) => void
  reject: (reason: PreviewError) => void
  timer: number
}

class SheetSession {
  readonly #worker = new Worker(new URL('./sheetPreview.worker.ts', import.meta.url), { type: 'module' })
  readonly #pending = new Map<number, PendingRequest>()
  #id = 0
  #closed = false

  constructor() {
    this.#worker.onmessage = (event: MessageEvent<SheetWorkerResult>) => {
      const result = event.data
      const pending = this.#pending.get(result.id)
      if (!pending) return
      this.#pending.delete(result.id)
      window.clearTimeout(pending.timer)
      if (result.kind === 'error') pending.reject(new PreviewError(result.reason))
      else pending.resolve(result)
    }
    this.#worker.onerror = () => this.close('unavailable')
  }

  request(message: SheetRequest): Promise<SheetResult> {
    return new Promise((resolve, reject) => {
      if (this.#closed) {
        reject(new PreviewError('unavailable'))
        return
      }
      const id = ++this.#id
      const timer = window.setTimeout(() => this.close('limit'), 15_000)
      this.#pending.set(id, { resolve, reject, timer })
      this.#worker.postMessage({ ...message, id })
    })
  }

  close(reason: PreviewFailure = 'unavailable'): void {
    this.#closed = true
    this.#worker.terminate()
    for (const pending of this.#pending.values()) {
      window.clearTimeout(pending.timer)
      pending.reject(new PreviewError(reason))
    }
    this.#pending.clear()
  }
}

const fieldClass = 'h-9 min-w-0 rounded-md border border-border bg-surface px-2 text-base sm:text-sm'
const ROW = 34
const ROW_LABEL = 54

export default function SheetPreview({ blob, extension, onReady, onPrint }: {
  blob: Blob
  extension: string
  onReady: () => void
  onPrint?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [active, setActive] = useState(0)
  const [encoding, setEncoding] = useState<TextEncoding>('unicode')
  const [attempt, setAttempt] = useState(0)
  const password = useRef<string | undefined>(undefined)
  const [loaded, setLoaded] = useState<{ sheets: GridSheet[]; session: SheetSession } | null>(null)
  const [failure, setFailure] = useState<PreviewFailure | null>(null)
  const [printable, setPrintable] = useState(false)

  useEffect(() => {
    let live = true
    let session: SheetSession | undefined
    void (async () => {
      try {
        session = new SheetSession()
        const result = await session.request({ kind: 'open', blob, extension, encoding, password: password.current })
        if (!live || result.kind !== 'sheets') return
        setLoaded({ sheets: result.sheets, session })
      } catch (error) {
        if (live) setFailure(error instanceof PreviewError ? error.reason : 'unavailable')
      } finally {
        if (live) password.current = undefined
      }
    })()
    return () => {
      live = false
      session?.close()
    }
  }, [blob, extension, encoding, attempt])

  function reload(): void {
    setLoaded(null)
    setFailure(null)
    setPrintable(false)
    setActive(0)
    setAttempt((value) => value + 1)
  }

  if (failure === 'locked') return <PasswordPrompt invalid={attempt > 0} onUnlock={(value) => { password.current = value; reload() }} />
  const decoding = extension === 'csv' && (
    <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className="sr-only">{t('ledger.viewer.encoding')}</span>
      <select className={fieldClass} value={encoding} onChange={(event) => {
        setEncoding(event.target.value === 'windows-1256' ? 'windows-1256' : 'unicode')
        reload()
      }}>
        <option value="unicode">{t('ledger.viewer.unicode')}</option>
        <option value="windows-1256">{t('ledger.viewer.windows1256')}</option>
      </select>
    </label>
  )
  if (failure) return <>
    {decoding && <div className={previewBarClass}>{decoding}</div>}
    <PreviewNotice reason={failure} onRetry={failure === 'unavailable' ? reload : undefined} />
  </>
  if (!loaded) return <PreviewPending />
  if (!loaded.sheets.length) return <p className="m-auto p-4 text-sm text-muted-foreground" role="status">{t('ledger.viewer.noVisibleSheets')}</p>
  const sheet = loaded.sheets[active]

  return (
    <>
      <div className="flex shrink-0 items-center gap-1.5 border-b border-hairline bg-surface px-2">
        {decoding}
        {!decoding && (
          <div role="group" aria-label={t('ledger.viewer.sheets')} className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
            {loaded.sheets.map((item, index) => <button type="button" key={item.name} dir="auto" aria-pressed={index === active} className="min-h-10 max-w-52 shrink-0 truncate border-b-2 border-transparent px-2.5 text-sm text-muted-foreground hover:text-foreground aria-pressed:border-primary aria-pressed:font-medium aria-pressed:text-foreground pointer-coarse:min-h-11" onClick={() => setActive(index)}>{item.name}</button>)}
          </div>
        )}
        {printable && onPrint && <button type="button" className={cn(previewToolClass, 'ms-auto')} onClick={onPrint}><FileText aria-hidden />{t('ledger.viewer.printLayout')}</button>}
      </div>
      <SheetGrid key={active} sheet={sheet} index={active} session={loaded.session} onReady={() => {
        setPrintable(true)
        onReady()
      }} />
    </>
  )
}

function excelColumn(index: number): string {
  let name = ''
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name
  return name
}

function SheetGrid({ sheet, index, session, onReady }: { sheet: GridSheet; index: number; session: SheetSession; onReady: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  const scroll = useRef<HTMLDivElement>(null)
  const label = useId()
  const [cursor, setCursor] = useState<GridPosition>({ row: 0, column: 0 })
  const [result, setResult] = useState<GridPosition | null | undefined>()
  const [query, setQuery] = useState('')
  const [cells, setCells] = useState<ReadonlyMap<number, GridCell>>(new Map())
  const [failure, setFailure] = useState<PreviewFailure | null>(null)
  const searchSequence = useRef(0)
  const notified = useRef(false)
  const ready = useEffectEvent(onReady)
  // eslint-disable-next-line react-hooks/incompatible-library
  const rows = useVirtualizer({ count: sheet.rows, getScrollElement: () => scroll.current, estimateSize: () => ROW, overscan: 3, paddingStart: ROW })
  const columns = useVirtualizer({ count: sheet.columns, horizontal: true, getScrollElement: () => scroll.current, estimateSize: (column) => sheet.widths?.[column] ?? 148, overscan: 2, paddingStart: ROW_LABEL })
  const visibleRows = rows.getVirtualItems()
  const visibleColumns = columns.getVirtualItems()
  const rowStart = visibleRows[0]?.index
  const rowEnd = visibleRows.at(-1)?.index
  const columnStart = visibleColumns[0]?.index
  const columnEnd = visibleColumns.at(-1)?.index

  useEffect(() => {
    // Zero-sized/hidden canvases still have a valid sheet, but never ask the
    // worker for cells until the grid has a viewport.
    if (rowStart === undefined || rowEnd === undefined || columnStart === undefined || columnEnd === undefined) return
    let live = true
    void session.request({ kind: 'window', sheet: index, rowStart, rowEnd, columnStart, columnEnd }).then((value) => {
      if (!live || value.kind !== 'cells') return
      setCells(new Map(value.entries))
      if (!notified.current) {
        notified.current = true
        ready()
      }
    }, (error: unknown) => {
      if (live) setFailure(error instanceof PreviewError ? error.reason : 'unavailable')
    })
    return () => { live = false }
  }, [session, index, rowStart, rowEnd, columnStart, columnEnd])

  useEffect(() => () => { searchSequence.current++ }, [])

  function go(position: GridPosition): void {
    const row = Math.max(0, Math.min(sheet.rows - 1, position.row))
    const column = Math.max(0, Math.min(sheet.columns - 1, position.column))
    setCursor({ row, column })
    rows.scrollToIndex(row, { align: 'auto' })
    columns.scrollToIndex(column, { align: 'auto' })
  }

  async function findNext(): Promise<void> {
    const current = ++searchSequence.current
    try {
      const found = await session.request({ kind: 'find', query, sheet: index, after: result ?? undefined })
      if (searchSequence.current !== current || found.kind !== 'match') return
      setResult(found.position)
      if (found.position) go(found.position)
    } catch (error) {
      if (searchSequence.current === current) setFailure(error instanceof PreviewError ? error.reason : 'unavailable')
    }
  }

  if (failure) return <PreviewNotice reason={failure} />
  const activeVisible = rowStart !== undefined && rowEnd !== undefined && columnStart !== undefined && columnEnd !== undefined && cursor.row >= rowStart && cursor.row <= rowEnd && cursor.column >= columnStart && cursor.column <= columnEnd
  const totalWidth = columns.getTotalSize()
  return (
    <>
      <div className={previewBarClass}>
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <input
          className={cn(fieldClass, 'w-40 sm:w-52')}
          aria-label={t('ledger.viewer.searchSheet')}
          placeholder={t('ledger.viewer.searchSheet')}
          dir="auto"
          value={query}
          maxLength={256}
          onChange={(event) => { searchSequence.current++; setQuery(event.target.value); setResult(undefined) }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            if (query.trim()) void findNext()
          }}
        />
        <button type="button" className={previewToolClass} disabled={!query.trim()} onClick={() => { void findNext() }}>{t('ledger.viewer.findNext')}</button>
        {result !== undefined && <span className="shrink-0 text-xs text-muted-foreground" role="status">{result ? <bdi dir="ltr">{excelColumn(result.column + sheet.columnOffset)}{result.row + sheet.rowOffset + 1}</bdi> : t('ledger.viewer.noMatch')}</span>}
      </div>
      <div
        ref={scroll}
        role="grid"
        tabIndex={0}
        dir="ltr"
        aria-readonly="true"
        aria-label={sheet.name || t('ledger.viewer.grid')}
        aria-rowcount={sheet.rows + 1}
        aria-colcount={sheet.columns + 1}
        aria-activedescendant={activeVisible ? `${label}-${cursor.row}-${cursor.column}` : undefined}
        className="min-h-0 flex-1 overflow-auto overscroll-contain bg-surface"
        onKeyDown={(event) => {
          const offsets: Partial<Record<string, GridPosition>> = {
            ArrowDown: { row: 1, column: 0 }, ArrowUp: { row: -1, column: 0 },
            ArrowRight: { row: 0, column: 1 }, ArrowLeft: { row: 0, column: -1 },
            PageUp: { row: -Math.max(1, Math.floor(event.currentTarget.clientHeight / ROW) - 1), column: 0 },
            PageDown: { row: Math.max(1, Math.floor(event.currentTarget.clientHeight / ROW) - 1), column: 0 },
          }
          const offset = offsets[event.key]
          if (offset) {
            event.preventDefault()
            event.stopPropagation()
            go({ row: cursor.row + offset.row, column: cursor.column + offset.column })
          }
        }}
      >
        <div role="presentation" className="relative" style={{ width: totalWidth, height: rows.getTotalSize() }}>
          <div role="row" aria-rowindex={1} className="sticky top-0 z-10 border-b border-hairline bg-surface-raised text-xs text-muted-foreground" style={{ height: ROW }}>
            <div role="columnheader" aria-colindex={1} className="sticky left-0 z-10 h-full border-r border-hairline bg-surface-raised" style={{ width: ROW_LABEL }}><span className="sr-only">{t('ledger.viewer.row')}</span></div>
            {visibleColumns.map((column) => <div key={column.key} role="columnheader" aria-colindex={column.index + 2} className="absolute top-0 grid h-full place-items-center border-r border-hairline" style={{ width: column.size, left: column.start }}>{excelColumn(column.index + sheet.columnOffset)}</div>)}
          </div>
          {visibleRows.map((row) => (
            <div key={row.key} role="row" aria-rowindex={row.index + 2} className="absolute left-0 top-0 w-full border-b border-hairline" style={{ height: row.size, transform: `translateY(${row.start}px)` }}>
              <div role="rowheader" aria-colindex={1} className="sticky left-0 z-1 grid h-full place-items-center border-r border-hairline bg-surface-raised text-xs tabular-nums text-muted-foreground" style={{ width: ROW_LABEL }}>{row.index + sheet.rowOffset + 1}</div>
              {visibleColumns.map((column) => {
                const item = cells.get(row.index * MAX_SHEET_COLUMNS + column.index)
                const active = cursor.row === row.index && cursor.column === column.index
                return (
                  <div
                    key={column.key}
                    id={`${label}-${row.index}-${column.index}`}
                    role="gridcell"
                    aria-colindex={column.index + 2}
                    aria-selected={active}
                    className={cn('absolute top-0 flex h-full items-center border-r border-hairline px-2 text-sm aria-selected:bg-primary-soft', item?.numeric && 'justify-end tabular-nums')}
                    style={{ left: column.start, width: column.size }}
                    onClick={() => setCursor({ row: row.index, column: column.index })}
                  >
                    <span className="truncate" dir="auto" title={item?.noValue ? t('ledger.viewer.noCachedValue') : item?.text}>
                      {item?.noValue ? <><span aria-hidden>—</span><span className="sr-only">{t('ledger.viewer.noCachedValue')}</span></> : item?.text}
                    </span>
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
    </>
  )
}
