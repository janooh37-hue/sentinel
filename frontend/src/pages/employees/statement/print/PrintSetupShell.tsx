/**
 * Full-page print setup (mockup frames 2 and 4): header bar with Back and
 * Print, settings at inline-start, the live A4 preview on a grey canvas at
 * inline-end, and a sticky result bar stating what will print. On a phone the
 * settings stack above the preview, which scales to the width.
 *
 * The preview is one continuous sheet; page breaks exist only in print. The
 * page count is an estimate: a simulation of print pagination over the
 * rendered rows (a row never splits), not a promise.
 */

import { ArrowDown, ArrowLeft, ArrowUp, Printer } from 'lucide-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { apiErrorMessage } from '@/lib/api'

import { paginate, type PageUnit } from './paperBlocks'
import type { Orientation } from './printSettings'
import type { PrintStaleReason } from './statementPrintFlow'

const PX_PER_MM = 96 / 25.4

interface Props {
  backTo: string
  backLabel: string
  title: string
  employeeLine: ReactNode
  onPrint: () => void
  printPending: boolean
  printError: unknown
  /** The setup or its authorized facts changed before printing. */
  printStale?: PrintStaleReason | null
  /** Why Print is unavailable for this setup, stated beside the button. */
  printBlockedReason?: string | null
  /** False while data is loading or failed: there is nothing honest to print. */
  canPrint: boolean
  settings: ReactNode
  notices?: ReactNode
  orient: Orientation
  /** Changes whenever the paper's content changes, to re-measure it. */
  paperKey: string
  result: (pages: number) => ReactNode
  paper: ReactNode
}

export function PrintSetupShell({
  backTo,
  backLabel,
  title,
  employeeLine,
  onPrint,
  printPending,
  printError,
  printStale = null,
  printBlockedReason = null,
  canPrint,
  settings,
  notices,
  orient,
  paperKey,
  result,
  paper,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const scrollRef = useRef<HTMLDivElement>(null)
  const previewButtonRef = useRef<HTMLButtonElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ pages: 1, scale: 1, width: 0, height: 0 })

  useLayoutEffect(() => {
    const measure = (): void => {
      const canvas = canvasRef.current
      const sheet = stageRef.current?.querySelector<HTMLTableElement>('table.statement-sheet')
      if (!canvas || !sheet || !sheet.tHead || !sheet.tFoot) return
      const page = (orient === 'landscape' ? 210 : 297) * PX_PER_MM
      const per = page - sheet.tHead.offsetHeight - sheet.tFoot.offsetHeight - 4 * PX_PER_MM
      // Rects are scaled by the preview transform; divide it back out.
      const zoom = sheet.getBoundingClientRect().height / (sheet.offsetHeight || 1) || 1
      const h = (el: Element): number => el.getBoundingClientRect().height / zoom
      const units: PageUnit[] = []
      for (const row of Array.from(sheet.tBodies[0]?.rows ?? [])) {
        const flow = row.querySelector<HTMLElement>('.st-flow')
        const table = flow?.querySelector('table')
        const lead = flow?.querySelector('tbody.lead')
        if (!flow || !table?.tHead || !lead) {
          units.push({ height: row.offsetHeight })
          continue
        }
        // Title + header + lead rows travel together; later rows break freely
        // and re-print the header on the page they start.
        const top = flow.getBoundingClientRect().top
        units.push({ height: (lead.getBoundingClientRect().bottom - top) / zoom })
        const rest = Array.from(table.tBodies).slice(1).flatMap((body) => Array.from(body.rows))
        rest.forEach((tr, i) => {
          const trailing = i === rest.length - 1 ? h(row) - (tr.getBoundingClientRect().bottom - top) / zoom : 0
          units.push({ height: h(tr) + Math.max(0, trailing), header: h(table.tHead as Element), continues: true })
        })
      }
      const pages = paginate(units, per)
      const width = sheet.offsetWidth
      const avail = canvas.clientWidth - 32
      const scale = width > 0 && avail > 0 ? Math.min(1, avail / width) : 1
      const height = sheet.offsetHeight
      setLayout((prev) =>
        prev.pages === pages &&
        Math.abs(prev.scale - scale) < 0.001 &&
        prev.width === width &&
        Math.abs(prev.height - height) < 2
          ? prev
          : { pages, scale, width, height },
      )
    }
    measure()
    if (typeof ResizeObserver === 'undefined' || !canvasRef.current) return
    const observer = new ResizeObserver(measure)
    observer.observe(canvasRef.current)
    return () => observer.disconnect()
  }, [paperKey, orient])

  const rtl = i18n.dir() === 'rtl'
  const error = printError ? apiErrorMessage(printError) : null

  const jumpToPreview = () => {
    const scroll = scrollRef.current
    const canvas = canvasRef.current
    if (!scroll || !canvas) return
    scroll.scrollTop += canvas.getBoundingClientRect().top - scroll.getBoundingClientRect().top
    canvas.focus({ preventScroll: true })
  }

  const backToSettings = () => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    previewButtonRef.current?.focus({ preventScroll: true })
  }

  return (
    <div
      ref={scrollRef}
      className="statement-setup flex min-h-0 flex-1 flex-col bg-background max-lg:min-w-0 max-lg:overflow-y-auto max-lg:overscroll-y-contain print:overflow-visible"
    >
      <div
        data-print-hide
        className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border bg-surface px-4 py-3 max-lg:shrink-0 md:px-7"
      >
        <Link
          to={backTo}
          className="inline-flex items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-primary hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-lg:min-h-11 max-lg:basis-full"
        >
          <ArrowLeft className="size-4 rtl:-scale-x-100" aria-hidden="true" />
          {backLabel}
        </Link>
        <h1 className="text-lg font-semibold text-primary max-lg:basis-full">{title}</h1>
        <span className="text-sm text-muted-foreground max-lg:min-w-0 max-lg:basis-full max-lg:wrap-anywhere">{employeeLine}</span>
        <span className="flex-1 max-lg:hidden" />
        <Button
          onClick={onPrint}
          disabled={!canPrint || printPending}
          aria-busy={printPending || undefined}
          className="max-lg:h-auto max-lg:min-h-11 max-lg:py-2 max-lg:leading-snug max-lg:whitespace-normal"
        >
          <Printer className="size-4" aria-hidden="true" />
          {printPending ? t('statementPrint.printing') : t('statementPrint.print')}
        </Button>
        <Button ref={previewButtonRef} type="button" variant="secondary" onClick={jumpToPreview} className="min-h-11 lg:hidden">
          <ArrowDown className="size-4" aria-hidden="true" />
          {t('statementPrint.jumpToPreview')}
        </Button>
        {error && (
          <p role="alert" className="basis-full text-sm text-accent">
            {t('statementPrint.printFailed', { message: error })}
          </p>
        )}
        {printStale && (
          <p role="alert" className="basis-full text-sm text-accent">
            {t(printStale === 'settings' ? 'statementPrint.printStale' : 'statementPrint.snapshotChanged')}
          </p>
        )}
        {printBlockedReason && (
          <p role="status" data-testid="print-blocked" className="basis-full text-sm text-foreground">
            {printBlockedReason}
          </p>
        )}
      </div>

      {/* Below lg the whole setup scrolls together; App already reserves dock clearance. */}
      <div className="max-lg:flex-none lg:grid lg:h-[calc(100dvh-8.25rem)] lg:min-h-0 lg:flex-1 lg:grid-cols-[400px_minmax(0,1fr)]">
        <aside
          data-print-hide
          aria-label={t('statementPrint.settingsLabel')}
          className="flex flex-col border-border bg-surface lg:min-h-0 lg:overflow-y-auto lg:border-e"
        >
          {/* Frozen while a reference is being issued: the serial belongs to the setup it was asked for. */}
          <fieldset
            disabled={printPending}
            inert={printPending || undefined}
            aria-busy={printPending || undefined}
            className="m-0 min-w-0 flex-1 border-0 px-5 pb-2 md:px-6"
          >
            {settings}
          </fieldset>
          <div
            aria-live="polite"
            className="border-t border-primary bg-surface px-5 py-3.5 text-sm md:px-6 lg:sticky lg:bottom-0"
          >
            {result(layout.pages)}
          </div>
        </aside>

        <div
          ref={canvasRef}
          role="region"
          aria-label={t('statementPrint.previewLabel')}
          tabIndex={-1}
          className="statement-canvas min-w-0 bg-border-strong px-4 pb-12 pt-6 focus-visible:-outline-offset-2 lg:overflow-auto lg:px-7"
        >
          <div data-print-hide className="mb-4 lg:hidden">
            <Button type="button" variant="secondary" onClick={backToSettings} className="h-auto min-h-11 max-w-full whitespace-normal">
              <ArrowUp className="size-4" aria-hidden="true" />
              {t('statementPrint.backToSettings')}
            </Button>
          </div>
          {notices && (
            <div data-print-hide className="mx-auto mb-4 grid max-w-[210mm] gap-2">
              {notices}
            </div>
          )}
          <div
            className="statement-zoom mx-auto shadow-[0_2px_14px_rgba(20,30,45,0.28)] max-lg:overflow-clip print:overflow-visible"
            style={
              layout.width
                ? { width: layout.width * layout.scale, height: layout.height * layout.scale }
                : undefined
            }
          >
            <div
              ref={stageRef}
              className="statement-stage"
              style={{
                transform: layout.scale < 1 ? `scale(${layout.scale})` : undefined,
                transformOrigin: rtl ? 'top right' : 'top left',
                width: layout.width || undefined,
              }}
            >
              {paper}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/** A quiet notice above the preview. Errors are announced (`role="alert"`) and their copy names what failed. */
export function SetupNotice({
  children,
  tone = 'info',
  action,
}: {
  children: ReactNode
  tone?: 'info' | 'error'
  action?: ReactNode
}): React.JSX.Element {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      className={
        tone === 'error'
          ? 'flex flex-wrap items-center gap-3 rounded-md border border-accent/40 bg-accent-soft px-3 py-2 text-sm text-foreground'
          : 'flex flex-wrap items-center gap-3 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-sm text-foreground'
      }
    >
      <span className="flex-1 max-lg:min-w-0 max-lg:wrap-anywhere">{children}</span>
      {action}
    </div>
  )
}
