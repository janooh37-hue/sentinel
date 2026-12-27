/**
 * The dock: fixed furniture below the grid, four groups, ONE panel host
 * (UI spec §16.2).
 *
 * It reads at a glance without opening anything — contracted posts and the
 * implied count, all eight code counts, the selected employee, and the two
 * download buttons — and each group is a button carrying `aria-expanded` that
 * opens its panel **upward over the grid**. The upward direction is the whole
 * point: A3's premise is that the page never scrolls and only the grid does, so
 * a panel may not push the grid down, and reaching a download may never mean
 * scrolling past 275 employees. `.ts-panelhost` / `.ts-panel` in `styles/timesheet.css` own
 * that geometry from one declaration; nothing here names a physical side.
 *
 * One host, one open panel — posts, codes, employee, release. `ui.panel` is the
 * single source of truth and lives on `TimesheetPage`, because the grid
 * highlights the same selection and the head's search field opens the employee
 * panel. `Escape` closes whatever is open, from anywhere on the page. An open
 * panel also stands the side glance down, which the page does by taking that
 * column's track to zero — this file only reports which panel is open.
 *
 * The month's CHECKS are not here. They live in the side glance, beside the
 * sheet rather than over it (design §"Checks in the side glance"), so a
 * finding and the row it is about are readable at the same time — which is
 * exactly what a panel covering the grid cannot do.
 *
 * Amendment A3's capability split runs through here: `timesheet.view` gets a
 * complete, usable dock — the posts readout, the code tally, the per-employee
 * extract — and every affordance that WRITES or FREEZES (the post count, the
 * month downloads, close, reopen, the red block) is absent rather than
 * disabled, because a disabled control still answers Enter and Space (UI spec
 * §14). The one exception is the Codes trigger while the roster is being
 * staged: it is the same control, refused, and it says so in its name and its
 * appearance.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import { useTranslation } from 'react-i18next'

import type { TimesheetGridResponse } from '@/lib/api'
import { cn } from '@/lib/utils'

import { DownloadAnywayButton, DownloadAnywayDialog } from './DownloadAnyway'
import { CODES, type CodeSlug } from './codes'
import type { TimesheetCodeIndex } from './timesheetCodeIndex'
import type { TimesheetUiState } from './TimesheetPage'
import type { TimesheetDownloadHandler } from './useTimesheet'
import { CodesPanel } from './panels/CodesPanel'
import { EmployeePanel } from './panels/EmployeePanel'
import { PostsPanel } from './panels/PostsPanel'
import { ReleasePanel } from './panels/ReleasePanel'

type Panel = TimesheetUiState['panel']
export interface TimesheetDockProps {
  ref?: Ref<HTMLDivElement>
  /** The whole GET payload, including `removed`. */
  grid: TimesheetGridResponse
  /** The operator holds `timesheet.edit` (amendment A3). */
  canEdit: boolean
  /** One page-owned pass shared by every code surface. */
  index: TimesheetCodeIndex
  /** Roster edit owns the sheet; filtering is unavailable while it is active. */
  filterDisabled?: boolean
  rosterStaged?: boolean
  ui: TimesheetUiState
  onOpenPanel: (panel: Panel) => void
  /** Activates a code filter in the page. */
  onFilterCode: (code: CodeSlug) => void
  onSelect: (employeeId: string | null) => void
  onQuery: (query: string) => void
  onSetPostCount: (postCount: number) => void
  onDownload: TimesheetDownloadHandler
  onEmployeeDownload: (args: {
    employeeId: string
    year: number
    month: number
    months: 1 | 2
  }) => void
  /** The red-block helper: one call carrying every day to block, edges excluded. */
  onFillRedBlock: (employeeId: string, days: number[]) => void
  onClose: () => void
  onReopen: () => void
  /** On a phone, render the selected panel in the workspace instead of a dock. */
  onShowWeek?: (employeeId: string) => void
}

/** The `-` code prints as a hyphen but reads as an en dash on screen. */
const glyphOf = (slug: CodeSlug): string => (slug === '-' ? '–' : slug)


export function TimesheetDock({
  ref,
  grid,
  canEdit,
  index,
  filterDisabled = false,
  rosterStaged = false,
  ui,
  onOpenPanel,
  onFilterCode,
  onSelect,
  onQuery,
  onSetPostCount,
  onDownload,
  onEmployeeDownload,
  onFillRedBlock,
  onClose,
  onReopen,
  onShowWeek,
}: TimesheetDockProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const phone = onShowWeek !== undefined
  const open = rosterStaged && ui.panel === 'release' ? null : ui.panel
  const closed = grid.closed_at !== null
  const blocked = grid.blocking.length > 0 && !closed
  const daysInMonth = grid.days_in_month
  type DraftPeriod = Pick<TimesheetGridResponse, 'year' | 'month' | 'sheet'>
  const draftScope = canEdit && !closed && !rosterStaged ? `${grid.year}/${grid.month}/${grid.sheet}` : null
  const [previousDraftScope, setPreviousDraftScope] = useState(draftScope)
  const [draftOffer, setDraftOffer] = useState<number | null>(null)
  if (draftScope !== previousDraftScope) {
    setPreviousDraftScope(draftScope)
    setDraftOffer(null)
  }

  const draftScopeRef = useRef(draftScope)
  const draftTriggerRef = useRef<HTMLButtonElement>(null)
  // Preflight can finish after navigation. Read the committed scope, not the
  // render that started the download.
  useLayoutEffect(() => {
    draftScopeRef.current = draftScope
  }, [draftScope])

  const offerDraft = (trigger: HTMLButtonElement, count: number, { year, month, sheet }: DraftPeriod): void => {
    if (draftScopeRef.current !== `${year}/${month}/${sheet}`) return
    draftTriggerRef.current = trigger
    setDraftOffer(count)
  }
  const offerKnownDraft = (trigger: HTMLButtonElement): void => {
    offerDraft(trigger, grid.blocking.length, grid)
  }

  const downloadStatistics = (trigger: HTMLButtonElement): void => {
    onDownload('statistics', { onBlocked: (args, count) => offerDraft(trigger, count, args) })
  }

  /**
   * On `document`, not on the panel: `Escape` has to close the panel from
   * wherever the focus happens to be — the head's search field, a dock button,
   * or nothing at all. Only bound while something is open, so it cannot
   * interfere with the grid's own `Escape` (which cancels a sweep and closes
   * the cell picker).
   */
  useEffect(() => {
    if (phone || open === null) return
    const shut = (event: KeyboardEvent): void => {
      // Radix handles Escape in capture when a confirmation dialog is open.
      if (event.key === 'Escape' && !event.defaultPrevented) onOpenPanel(null)
    }
    document.addEventListener('keydown', shut)
    return () => document.removeEventListener('keydown', shut)
  }, [onOpenPanel, open, phone])

  /**
   * Where focus goes when the panel closes — but ONLY when it was inside.
   *
   * A panel dismissed from the ✕, or with `Escape` from the picker's search
   * field, unmounts with focus inside it, so `document.activeElement` falls back
   * to `<body>` and the next `Tab` restarts at the top of the document: past the
   * head, the toolbar, the ribbon, the notice line and the entire 275-row grid
   * before the dock is reachable again. On a page whose premise is that the
   * release actions are always in reach, that is the keyboard path undone.
   * `CodePicker` sets the precedent on this same page.
   *
   * The condition is load-bearing, not defensive. `Escape` is bound to
   * `document`, and nothing closes a panel when the operator moves into the
   * grid — so a panel left open while a cell has focus is the ordinary state,
   * and there `Escape` closes the panel out from under a keyboard user who was
   * aiming at the sheet. Restoring unconditionally would then yank focus out of
   * the roster down to a dock trigger, which is the exact harm this restore
   * exists to prevent, caused by the restore. `CodePicker` already draws the
   * same line: it restores on `Escape` and not on an outside click, because the
   * operator is already aiming elsewhere.
   *
   * By the time this effect runs the panel is unmounted, so `activeElement`
   * being `<body>` is an exact test for "focus was inside the thing that just
   * went away" — no ref to the panel node and no `contains()` check needed.
   *
   * Clicking a `<button>` focuses it, so the trigger IS `activeElement` at the
   * moment `open` turns non-null; switching panels re-captures the new one.
   */
  const trigger = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (phone) return
    if (open !== null) {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      return
    }
    const back = trigger.current
    trigger.current = null
    if (document.activeElement === document.body) back?.focus()
  }, [open, phone])


  /**
   * Implied posts: the mean daily manned headcount on the ATTENDANCE sheet, in
   * both variants — unlike the strip above, and unlike the grid's headcount
   * footer, which follows the variant. So on the statistics sheet this readout
   * and that footer DISAGREE on one screen, deliberately: the footer reports the
   * derived sheet it sits in, and this reports the sheet the drift is a fact
   * about. They agree on the attendance variant, which is where they are read
   * together.
   * Compare actual average attendance with the contracted count, not the
   * client statistics, where leave is redistributed below the line.
   */
  const impliedPosts = useMemo(() => {
    if (daysInMonth === 0) return 0
    let manned = 0
    for (const row of grid.rows) {
      for (let day = 1; day <= daysInMonth; day += 1) {
        if (row.codes[day - 1] === 'P') manned += 1
      }
    }
    return manned / daysInMonth
  }, [daysInMonth, grid.rows])
  const drift = impliedPosts > grid.post_count

  const group =
    'inline-flex shrink-0 items-center gap-2 rounded-full border border-border bg-surface px-3 py-1.5 text-[0.75em] transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-primary aria-expanded:bg-primary-soft'
  const caps = 'shrink-0 text-[0.6rem] font-semibold uppercase tracking-[0.14em] text-faint'
  const datum = 'shrink-0 font-mono text-[0.78em] font-semibold tabular-nums [unicode-bidi:isolate]'
  const chip = 'shrink-0 rounded-full px-1.5 py-0.5 text-[0.62rem] font-semibold'

  const toggle = (panel: Exclude<Panel, null>) => () => onOpenPanel(open === panel ? null : panel)

  const selectedRow = ui.selected
    ? (grid.rows.find((row) => row.employee_id === ui.selected) ?? null)
    : null

  /** The open panel's title, which is also the region's accessible name. */
  const title =
    open === 'posts'
      ? t('timesheet.postsLabel')
      : open === 'codes'
        ? t('timesheet.cellsByCode')
        : open === 'employee'
          ? t('timesheet.employee.sheet')
          : open === 'release'
            ? t('timesheet.release.title')
            : ''

  /**
   * The subtitle line the A3 mockup gives every panel (`.panel > header p`),
   * which says what the panel is looking AT: which deliverable, how much of it,
   * or which month. Composed here from facts the dock already holds, so it
   * needs no key of its own except the employee panel's, which existed and was
   * rendered nowhere.
   */
  const deliverable =
    ui.variant === 'statistics' ? t('timesheet.statistics') : t('timesheet.attendance')
  const cellCount = CODES.reduce((sum, spec) => sum + index.cellCounts[spec.slug], 0)
  const subtitle =
    open === 'posts'
      ? deliverable
      : open === 'codes'
        ? `${t('timesheet.cells', { count: cellCount })} · ${t('timesheet.rows', {
            count: grid.rows.length,
          })} · ${deliverable}`
        : open === 'employee'
          ? t('timesheet.employee.hint')
          : open === 'release'
            ? grid.year > 0
              ? `${new Intl.DateTimeFormat(i18n.language, { month: 'long' }).format(
                  new Date(grid.year, grid.month - 1, 1),
                )} ${grid.year}`
              : ''
            : ''

  return (
    <div
      ref={ref}
      data-testid="timesheet-dock"
      className={phone ? 'ts-phone-shared rounded-xl border border-border bg-surface p-3' : 'ts-panelhost shrink-0 border-t border-border bg-surface'}
    >
      {!phone && <div className="flex min-h-[54px] flex-wrap items-center gap-2 px-4 py-2 md:px-6">
        <button
          type="button"
          aria-expanded={open === 'posts'}
          onClick={toggle('posts')}
          className={group}
        >
          <span data-ts-caps className={caps}>
            {t('timesheet.postsLabel')}
          </span>
          <span dir="ltr" className={datum}>
            {grid.post_count} · {impliedPosts.toFixed(1)}
          </span>
          {/* A compact flag, because a whole sentence in a 54px bar pushes the
              other three groups off the line (UI spec §14's narrow-column
              trap). The glyph is not the only channel: the words ride along in
              the trigger's accessible name, and the panel states them in full
              beside the number. */}
          <span
            className={cn(chip, drift ? 'bg-accent-soft text-accent' : 'bg-success-soft text-success')}
          >
            <span aria-hidden>{drift ? '▲' : '✓'}</span>
            <span className="sr-only">
              {drift ? t('timesheet.impliedDrift') : t('timesheet.impliedOk')}
            </span>
          </span>
          <span aria-hidden className="text-[0.6rem] text-faint">
            ▲
          </span>
        </button>

        {/*
          An explicit `aria-label`, so the button has a NAME rather than a run of
          glyphs and digits — and so the code labels stay out of it. Those labels
          belong to the tally inside the panel, where each one sits beside its
          own count; repeated in the trigger they would be eight words the
          operator has to hear before reaching the number.
        */}
        <button
          type="button"
          disabled={filterDisabled}
          aria-expanded={!filterDisabled && open === 'codes'}
          aria-label={`${t('timesheet.codesLabel')} — ${t('timesheet.cellsByCode')}${
            filterDisabled ? ` — ${t('timesheet.rosterEdit.cellsLocked')}` : ''
          }`}
          onClick={toggle('codes')}
          className={cn(
            group,
            'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-surface',
          )}
        >
          <span data-ts-caps className={caps} aria-hidden>
            {t('timesheet.codesLabel')}
          </span>
          <span data-testid="dock-codes" className="flex shrink-0 items-center gap-1.5">
            {CODES.map((spec) => (
              <span
                key={spec.slug}
                dir="ltr"
                className={cn(
                  'inline-flex items-center gap-1 font-mono text-[0.68rem] [unicode-bidi:isolate]',
                  index.cellCounts[spec.slug] === 0 && 'opacity-40',
                )}
              >
                <span
                  data-code={spec.slug}
                  aria-hidden
                  className="grid h-[0.9rem] w-[1.3rem] place-items-center rounded-[3px] border border-border text-[0.58rem] font-semibold"
                >
                  {glyphOf(spec.slug)}
                </span>
                <span data-testid={`dock-count-${spec.slug}`} className="tabular-nums">
                  {index.cellCounts[spec.slug]}
                </span>
              </span>
            ))}
          </span>
          <span aria-hidden className="text-[0.6rem] text-faint">
            ▲
          </span>
        </button>

        <button
          type="button"
          data-ts-employee-trigger
          aria-expanded={open === 'employee'}
          onClick={toggle('employee')}
          className={group}
        >
          <span data-ts-caps className={caps}>
            {t('timesheet.employee.sheet')}
          </span>
          <span dir="ltr" className={datum}>
            {selectedRow ? selectedRow.employee_id : `⌕ ${t('common.search')}`}
          </span>
          {selectedRow && (
            <span className={cn(chip, 'bg-primary-soft text-primary')}>
              {t('timesheet.employee.twoMonths')}
            </span>
          )}
          <span aria-hidden className="text-[0.6rem] text-faint">
            ▲
          </span>
        </button>

        {rosterStaged ? (
          <p role="status" className="ms-auto max-w-sm text-sm text-muted-foreground">
            {t('timesheet.rosterEdit.beforeRelease')}
          </p>
        ) : <span className="ms-auto flex flex-wrap items-center gap-2">
          {closed && (
            <span
              data-testid="dock-seal"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-success-soft px-2.5 py-1 text-[0.72em] font-semibold text-success"
            >
              <span
                aria-hidden
                className="grid h-3.5 w-3.5 place-items-center rounded-full border border-success text-[0.55rem]"
              >
                ✓
              </span>
              {t('timesheet.closed')}
            </span>
          )}

          {/* Month downloads require timesheet.edit, including unsealed drafts. */}
          {canEdit && (
            <>
              {blocked && (
                <span className="shrink-0 text-[0.74em] font-semibold text-accent">
                  {t('timesheet.blocking')}
                </span>
              )}
              <button
                type="button"
                disabled={blocked}
                onClick={() => onDownload('attendance')}
                className="min-h-[44px] shrink-0 rounded-full bg-primary px-3 py-1.5 text-[0.76em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 md:min-h-0"
              >
                <span aria-hidden>↓ </span>
                {t('timesheet.attendance')}
              </button>
              <button
                type="button"
                disabled={blocked}
                onClick={(event) => downloadStatistics(event.currentTarget)}
                className="min-h-[44px] shrink-0 rounded-full border border-border-strong bg-surface px-3 py-1.5 text-[0.76em] font-semibold text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 md:min-h-0"
              >
                <span aria-hidden>↓ </span>
                {t('timesheet.statistics')}
              </button>
              {blocked && (
                <DownloadAnywayButton
                  onClick={offerKnownDraft}
                  className="px-3 py-1.5 text-[0.76em]"
                />
              )}
            </>
          )}

          <button
            type="button"
            aria-expanded={open === 'release'}
            onClick={toggle('release')}
            className={group}
          >
            <span data-ts-caps className={caps}>
              {t('timesheet.filesLabel')}
            </span>
            <span dir="ltr" className={datum}>
              2
            </span>
            <span aria-hidden className="text-[0.6rem] text-faint">
              ▲
            </span>
          </button>
        </span>}
      </div>}

      {open !== null && !(filterDisabled && open === 'codes') && (
        <div role="region" aria-label={title} className={phone ? undefined : 'ts-panel'}>
          {!phone && <header className="mb-2.5 flex items-start gap-3">
            <div className="min-w-0">
              <h2 className="text-[0.92em] font-semibold">{title}</h2>
              {subtitle && (
                <p className="text-[0.72em] text-muted-foreground [unicode-bidi:isolate]">{subtitle}</p>
              )}
            </div>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={() => onOpenPanel(null)}
              className="ms-auto shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              ✕
            </button>
          </header>}

          {open === 'posts' && (
            <PostsPanel
              postCount={grid.post_count}
              impliedPosts={impliedPosts}
              canEdit={canEdit}
              closed={closed}
              onSetPostCount={onSetPostCount}
            />
          )}
          {open === 'codes' && (
            <CodesPanel
              index={index}
              onFilterCode={(code) => {
                onOpenPanel(null)
                onFilterCode(code)
              }}
            />
          )}
          {open === 'employee' && (
            <EmployeePanel
              rows={grid.rows}
              year={grid.year}
              month={grid.month}
              closed={closed}
              canEdit={canEdit && !(phone && filterDisabled)}
              variant={ui.variant}
              selected={ui.selected}
              query={ui.query}
              onQuery={onQuery}
              onSelect={onSelect}
              onEmployeeDownload={onEmployeeDownload}
              onFillRedBlock={onFillRedBlock}
              onShowWeek={onShowWeek}
            />
          )}
          {open === 'release' && (
            <ReleasePanel
              year={grid.year}
              month={grid.month}
              closed={closed}
              closedAt={grid.closed_at}
              closedBy={grid.closed_by}
              blocking={grid.blocking}
              canEdit={canEdit}
              onDownloadAttendance={() => onDownload('attendance')}
              onDownloadStatistics={downloadStatistics}
              onDownloadAnyway={offerKnownDraft}
              onClose={onClose}
              onReopen={onReopen}
            />
          )}
        </div>
      )}
      <DownloadAnywayDialog
        blockingCount={draftOffer}
        onClose={() => setDraftOffer(null)}
        onConfirm={() => onDownload('statistics', { force: true })}
        returnFocusRef={draftTriggerRef}
      />
    </div>
  )
}
