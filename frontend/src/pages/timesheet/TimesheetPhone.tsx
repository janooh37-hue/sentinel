import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, CalendarDays, ChevronLeft, ChevronRight, Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import type { TimesheetRow, TimesheetSheet, TimesheetVariant } from '@/lib/api'
import { cn } from '@/lib/utils'

import { CODES, slugOf, type CodeSlug } from './codes'
import { MissingNationality } from './NationalityPicker'
import { TimesheetDock, type TimesheetDockProps } from './TimesheetDock'
import { PhoneCodeEditor, PhoneDatePicker } from './TimesheetPhoneEditors'
import { dateKey, isDayEditable, isWorkbookDate, PHONE_BUTTON, PHONE_FIELD, searchText } from './timesheetPhoneModel'
import { TimesheetPhoneRoster, type PhoneRosterProps } from './TimesheetPhoneRoster'
import { ChecksPanel, type ChecksPanelProps } from './panels/ChecksPanel'
import { TimesheetMasthead, type TimesheetGridProps } from './TimesheetGrid'
import type { TimesheetParams } from './useTimesheet'

import './timesheetPhone.css'

type DockPanel = NonNullable<TimesheetDockProps['ui']['panel']>
type Section = DockPanel | 'checks' | 'workbook' | 'roster'

type Props = {
  onEditingChange: (active: boolean) => void
  tabs: ReactNode
  params: TimesheetParams
  variant: TimesheetVariant
  day: number
  daysInMonth: number
  fridayDuty: ReactNode
  rows: readonly TimesheetRow[]
  editable: boolean
  unavailable: 'loading' | 'error' | null
  dock?: TimesheetDockProps
  checks?: ChecksPanelProps
  roster?: PhoneRosterProps
  canRoster: boolean
  corrections: number
  filterCode: CodeSlug | null
  filteredEmployeeIds: ReadonlySet<string> | null
  onRetry: () => void
  onDate: (date: Date) => void
  onSheet: (sheet: TimesheetSheet) => void
  onVariant: (variant: TimesheetVariant) => void
  onEditRoster: () => void
  onClearFilter: () => void
  onSetCell: TimesheetGridProps['onSetCell']
  onFill: TimesheetGridProps['onFill']
  onUndo: () => void
}

const SECTION_TITLES: Record<Section, string> = {
  workbook: 'timesheet.phone.workbook',
  checks: 'timesheet.panelChecks',
  roster: 'timesheet.rosterEdit.enter',
  posts: 'timesheet.postsLabel',
  codes: 'timesheet.cellsByCode',
  employee: 'timesheet.employee.sheet',
  release: 'timesheet.release.title',
}

function isDockPanel(section: Section | null): section is DockPanel {
  return section === 'posts' || section === 'codes' || section === 'employee' || section === 'release'
}

const STEP_BUTTON = 'size-[44px] p-0'
const NAV_BUTTON = 'h-auto min-h-[44px] min-w-0 flex-auto flex-wrap gap-1 whitespace-normal px-1 py-1 text-[clamp(13px,4.5vw,0.875em)] leading-tight aria-pressed:bg-surface-tinted aria-pressed:text-foreground'

export function TimesheetPhone({
  tabs, params, variant, day, daysInMonth, fridayDuty, rows, editable, unavailable, dock, checks,
  roster, canRoster, corrections, filterCode, filteredEmployeeIds, onRetry, onDate, onSheet,
  onVariant, onEditRoster, onClearFilter, onSetCell, onFill, onUndo, onEditingChange,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [query, setQuery] = useState('')
  const [section, setSection] = useState<Section | null>(null)
  const [fromWorkbook, setFromWorkbook] = useState(false)
  const [selection, setSelection] = useState<{ scope: string; id: string } | null>(null)
  const [datePicker, setDatePicker] = useState(false)
  const [editor, setEditor] = useState<{ id: string; day: number; range: boolean } | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const listPosition = useRef<{ top: number; employeeId?: string; trigger?: HTMLElement }>({ top: 0 })
  const nationalityTarget = useRef(false)
  const modalOpener = useRef<HTMLElement | null>(null)

  const { year, month, sheet } = params
  const arabic = i18n.language.startsWith('ar')
  const scope = `${year}-${month}-${sheet}`
  const week = !unavailable && selection?.scope === scope ? rows.find((row) => row.employee_id === selection.id) : undefined
  const workspace = section === 'roster' && !roster ? 'workbook'
    : section && (dock || section === 'workbook') ? section : null
  const visible = workspace ?? (week ? 'week' : 'day')
  const isStatistics = variant === 'statistics'
  const rosterStaged = dock?.rosterStaged ?? false
  const releaseBlocked = rosterStaged && visible === 'release'
  const issueCount = (checks?.blocking.length ?? 0) + (checks?.warnings.length ?? 0)
  const readOnlyHint = roster ? t('timesheet.rosterEdit.cellsLocked')
    : isStatistics ? t('timesheet.phone.derivedHint')
      : dock && !dock.grid.closed_at && !dock.canEdit ? t('timesheet.readOnlyHint') : null
  const previousView = useRef(visible)
  const actualDay = Math.min(day, daysInMonth)
  const current = new Date(year, month - 1, actualDay)
  const dayOffset = (current.getDay() + 6) % 7
  const weekStart = Math.max(1, actualDay - dayOffset)
  const weekEnd = Math.min(daysInMonth, actualDay + 6 - dayOffset)

  const dates = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    weekday: 'short', day: 'numeric', month: 'short', calendar: 'gregory', numberingSystem: 'latn',
  }), [i18n.language])
  const fullDate = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', calendar: 'gregory', numberingSystem: 'latn',
  }), [i18n.language])
  const monthName = useMemo(() => new Intl.DateTimeFormat(i18n.language, {
    month: 'long', year: 'numeric', calendar: 'gregory', numberingSystem: 'latn',
  }), [i18n.language])
  const formatDay = (n: number): string => dates.format(new Date(year, month - 1, n))
  const currentDayLabel = dates.format(current)
  const previousDay = new Date(year, month - 1, actualDay - 1)
  const nextDay = new Date(year, month - 1, actualDay + 1)

  const filtered = useMemo(() => {
    const needle = searchText(query)
    if (!needle && !filteredEmployeeIds) return rows
    return rows.filter((row) => {
      if (filteredEmployeeIds && !filteredEmployeeIds.has(row.employee_id)) return false
      return !needle || searchText(row.employee_id).includes(needle)
        || searchText(row.name_en).includes(needle)
        || searchText(row.designation_en ?? '').includes(needle)
        || searchText(row.designation_ar ?? '').includes(needle)
    })
  }, [filteredEmployeeIds, query, rows])

  const editRow = editable && editor ? rows.find((row) => row.employee_id === editor.id) : undefined
  const editing = editor && editRow && (editor.range || isDayEditable(editRow, editor.day))
  const editorActive = datePicker || Boolean(editing) || visible === 'roster'
  useLayoutEffect(() => { onEditingChange(editorActive) }, [editorActive, onEditingChange])
  const codeLabels = useMemo(() => {
    const labels: Partial<Record<CodeSlug, string>> = {}
    for (const { slug, labelKey } of CODES) labels[slug] = t(labelKey)
    return labels
  }, [t])
  const noCode = t('timesheet.phone.noCode')
  const onPost = visible === 'workbook' ? rows.reduce((count, row) =>
    count + Number((isStatistics ? row.stat_codes : row.codes)[actualDay - 1] === 'P'), 0) : 0

  useLayoutEffect(() => {
    if (visible === previousView.current && !nationalityTarget.current) return
    previousView.current = visible
    const content = scroller.current
    if (!content) return
    if (visible === 'day') content.scrollTop = listPosition.current.top
    else content.scrollTop = 0
    const target = visible === 'week' && nationalityTarget.current
      ? content.querySelector<HTMLElement>('[data-ts-nationality]')
      : visible === 'day' && listPosition.current.employeeId
        ? content.querySelector<HTMLElement>(`[data-phone-week="${CSS.escape(listPosition.current.employeeId)}"]`)
        : visible === 'day' && listPosition.current.trigger?.isConnected
          ? listPosition.current.trigger
          : null
    nationalityTarget.current = false
    if (target) target.focus()
    else heading.current?.focus()
  }, [visible, week?.employee_id])

  function openSection(next: Section | null, trigger?: HTMLElement): void {
    if (visible === 'day') listPosition.current = { top: scroller.current?.scrollTop ?? 0, trigger }
    setFromWorkbook(visible === 'workbook' && (next === 'roster' || isDockPanel(next)))
    if (next === 'employee') dock?.onQuery('')
    if (isDockPanel(next)) dock?.onOpenPanel(next)
    else if (isDockPanel(section)) dock?.onOpenPanel(null)
    setSection(next)
  }

  function showWeek(employeeId: string, fromCheck = false, nationality = false): void {
    if (visible === 'day') listPosition.current = { top: scroller.current?.scrollTop ?? 0, employeeId }
    nationalityTarget.current = nationality
    if (fromCheck) onClearFilter()
    if (isDockPanel(section)) dock?.onOpenPanel(null)
    dock?.onSelect(employeeId)
    setSelection({ scope, id: employeeId })
    setFromWorkbook(false)
    setSection(null)
  }

  function back(): void {
    if (workspace) openSection(fromWorkbook && workspace !== 'workbook' ? 'workbook' : null)
    else setSelection(null)
  }

  function openEditor(id: string, requestedDay: number, range: boolean, button: HTMLButtonElement): void {
    modalOpener.current = button
    setEditor({ id, day: requestedDay, range })
  }

  function dayCode(row: TimesheetRow, n: number, dateLabel: string, showMeaning: boolean): React.JSX.Element {
    const slug = slugOf((isStatistics ? row.stat_codes : row.codes)[n - 1] ?? null)
    const meaning = (slug && codeLabels[slug]) || noCode
    const canChange = editable && isDayEditable(row, n)
    const glyph = (
      <bdi dir="ltr" aria-hidden className="inline-grid min-w-8 shrink-0 place-items-center rounded-sm px-1 py-0.5 text-[0.9em] font-bold tabular-nums" data-code={slug || undefined}>
        {slug === '-' || !slug ? '–' : slug}
      </bdi>
    )
    if (!canChange) return <span className="flex min-w-0 items-center gap-1.5 text-[0.9em]">{glyph}<span className={showMeaning ? 'min-w-0' : 'sr-only'}>{meaning}</span></span>
    return (
      <Button
        type="button"
        variant="secondary"
        aria-haspopup="dialog"
        aria-label={t('timesheet.phone.editCell', { name: row.name_en, id: row.employee_id, date: dateLabel, code: meaning })}
        onClick={(event) => openEditor(row.employee_id, n, false, event.currentTarget)}
        className={cn(PHONE_BUTTON, 'min-w-[44px] gap-1.5 px-1.5', showMeaning && 'justify-start text-start')}
      >
        {glyph}
        {showMeaning ? <span>{meaning}</span> : <Pencil aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
      </Button>
    )
  }

  const loadState = unavailable === 'loading' ? <p role="status" className="text-[0.9em] text-muted-foreground">{t('timesheet.loading')}</p>
    : unavailable === 'error' ? (
      <div role="alert" className="grid justify-items-start gap-2 text-[0.9em]">
        <p>{t('common.loadError')}</p>
        <Button type="button" variant="secondary" className={PHONE_BUTTON} onClick={onRetry}>{t('common.retry')}</Button>
      </div>
    ) : null

  return (
    <>
      <div ref={scroller} className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain">
        {visible === 'day' && tabs}
        <div className="ts-phone-gutters mx-auto grid w-full max-w-[44rem] min-w-0 content-start gap-3 py-3 [overflow-wrap:anywhere]">
          {visible !== 'day' && (
            <Button type="button" variant="ghost" className={`${PHONE_BUTTON} justify-self-start`} onClick={back}>
              <ArrowLeft className="size-4 shrink-0 rtl:rotate-180" aria-hidden />
              {t(fromWorkbook && workspace !== 'workbook' ? 'timesheet.phone.backWorkbook'
                : workspace && week ? 'timesheet.phone.backWeek' : 'timesheet.phone.backDay')}
            </Button>
          )}
          <header className="min-w-0">
            <h1 ref={heading} tabIndex={-1} className="min-w-0 text-[1.2em] font-bold leading-snug text-foreground">
              {t(workspace ? SECTION_TITLES[workspace] : week ? 'timesheet.phone.week' : 'timesheet.title')}
            </h1>
            <p className="mt-0.5 text-[0.8em] text-muted-foreground">
              {workspace && <><bdi>{monthName.format(current)}</bdi> · </>}
              {t(sheet === 'main' ? 'timesheet.sheetMain' : 'timesheet.sheetDrivers')}
              {!workspace && <> · {t(isStatistics ? 'timesheet.statistics' : 'timesheet.attendance')}</>}
              {dock?.grid.closed_at && <> · {t('timesheet.closed')}</>}
            </p>
            {!workspace && readOnlyHint && <p className="mt-1 text-[0.8em] text-muted-foreground">{readOnlyHint}</p>}
            {visible === 'day' && fridayDuty}
          </header>

          {visible === 'day' && <>
            <div className="grid grid-cols-[44px_minmax(0,1fr)_44px] items-stretch gap-1.5">
              <Button type="button" variant="secondary" size="icon" className={STEP_BUTTON} aria-label={t('timesheet.phone.prevDay')} disabled={!isWorkbookDate(previousDay)} onClick={() => onDate(previousDay)}>
                <ChevronLeft aria-hidden className="rtl:rotate-180" />
              </Button>
              <Button type="button" variant="secondary" className={`${PHONE_BUTTON} min-w-0`} aria-haspopup="dialog" onClick={(event) => {
                modalOpener.current = event.currentTarget
                setDatePicker(true)
              }}>
                <CalendarDays aria-hidden className="size-4 shrink-0" />
                <time dateTime={dateKey(current)}>{fullDate.format(current)}</time>
                <span className="sr-only">{t('timesheet.phone.chooseDate')}</span>
              </Button>
              <Button type="button" variant="secondary" size="icon" className={STEP_BUTTON} aria-label={t('timesheet.phone.nextDay')} disabled={!isWorkbookDate(nextDay)} onClick={() => onDate(nextDay)}>
                <ChevronRight aria-hidden className="rtl:rotate-180" />
              </Button>
            </div>
            {loadState ?? <>
              <div className="grid min-w-0 gap-1">
                <label htmlFor="phone-timesheet-search" className="text-[0.85em] font-semibold text-foreground">{t('timesheet.searchLabel')}</label>
                <input ref={searchField} id="phone-timesheet-search" type="search" dir="auto" autoComplete="off" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t('timesheet.searchPlaceholder')} className={PHONE_FIELD} />
              </div>
              {filterCode && (
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg bg-primary-soft px-2.5 py-1 text-[0.85em] text-primary-on-soft">
                  <span>{t('timesheet.phone.monthFilter', { code: codeLabels[filterCode] ?? noCode })}</span>
                  <Button type="button" variant="ghost" className={PHONE_BUTTON} onClick={() => {
                    searchField.current?.focus()
                    onClearFilter()
                  }}>{t('timesheet.filter.clear')}</Button>
                </div>
              )}
              {filtered.length === 0 ? (
                <p role="status" className="rounded-xl border border-border bg-surface p-3 text-[0.9em] text-muted-foreground">
                  {rows.length ? t('timesheet.employee.noMatch') : t('timesheet.emptyReason')}
                </p>
              ) : (
                <ul aria-label={t('timesheet.phone.dayRoster')} className="min-w-0 divide-y divide-hairline rounded-xl border border-border bg-surface">
                  {filtered.map((row) => {
                    const someone = row.employee_id
                    const designation = arabic ? row.designation_ar ?? row.designation_en : row.designation_en
                    return (
                      <li key={someone} className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-2.5 py-1.5">
                        <button type="button" data-phone-week={someone} onClick={() => showWeek(someone)} className="flex min-h-[44px] min-w-0 flex-col justify-center rounded-md py-1 text-start hover:text-primary-text">
                          <bdi className="max-w-full text-[0.95em] font-semibold leading-snug">{row.name_en}</bdi>
                          <span className="max-w-full text-[0.78em] leading-snug text-muted-foreground">
                            <bdi dir="ltr" className="tabular-nums">{someone}</bdi>{designation && <> · <bdi>{designation}</bdi></>}
                          </span>
                          <span className="sr-only">{t('timesheet.phone.showWeek')}</span>
                        </button>
                        {dayCode(row, actualDay, currentDayLabel, false)}
                      </li>
                    )
                  })}
                </ul>
              )}
            </>}
          </>}

          {visible === 'week' && week && <>
            <div className="grid min-w-0 gap-2 rounded-xl border border-border bg-surface p-3">
              <h2 className="min-w-0 text-[1em] font-semibold leading-snug"><bdi>{week.name_en}</bdi></h2>
              <div tabIndex={-1} data-ts-nationality-field className="ts-phone-shared text-[0.8em] text-muted-foreground">
                <bdi dir="ltr" className="tabular-nums">{week.employee_id}</bdi>
                {week.nationality_en && <> · <bdi>{week.nationality_en}</bdi></>}
                {week.nationality_en === null && !dock?.grid.closed_at && <> · <MissingNationality employeeId={week.employee_id} /></>}
              </div>
              {week.joined_day !== null && <p className="text-[0.8em] text-muted-foreground">{t('timesheet.startedOn', { day: week.joined_day, before: Math.max(1, week.joined_day - 1) })}</p>}
              {week.left_day !== null && <p className="text-[0.8em] text-muted-foreground">{t('timesheet.lastWorked', { day: week.left_day })}</p>}
              <div className="flex flex-wrap items-center gap-2">
                {editable && week.codes.some((_, i) => i < daysInMonth && isDayEditable(week, i + 1)) && (
                  <Button type="button" variant="secondary" aria-haspopup="dialog" className={PHONE_BUTTON} onClick={(event) => openEditor(week.employee_id, actualDay, true, event.currentTarget)}>{t('timesheet.phone.editRange')}</Button>
                )}
                <Button type="button" variant="ghost" className={PHONE_BUTTON} onClick={() => {
                  dock?.onSelect(week.employee_id)
                  openSection('employee')
                }}>{t('timesheet.employee.sheet')}</Button>
              </div>
            </div>
            <div className="grid grid-cols-[44px_minmax(0,1fr)_44px] items-center gap-1.5">
              <Button type="button" variant="secondary" size="icon" className={STEP_BUTTON} aria-label={t('timesheet.phone.prevWeek')} disabled={weekStart === 1} onClick={() => onDate(new Date(year, month - 1, weekStart - 1))}>
                <ChevronLeft aria-hidden className="rtl:rotate-180" />
              </Button>
              <p aria-live="polite" className="text-center text-[0.9em] font-semibold">
                {dates.formatRange(new Date(year, month - 1, weekStart), new Date(year, month - 1, weekEnd))}
              </p>
              <Button type="button" variant="secondary" size="icon" className={STEP_BUTTON} aria-label={t('timesheet.phone.nextWeek')} disabled={weekEnd === daysInMonth} onClick={() => onDate(new Date(year, month - 1, weekEnd + 1))}>
                <ChevronRight aria-hidden className="rtl:rotate-180" />
              </Button>
            </div>
            <ul className="divide-y divide-hairline rounded-xl border border-border bg-surface">
              {Array.from({ length: weekEnd - weekStart + 1 }, (_, i) => {
                const n = weekStart + i
                const date = new Date(year, month - 1, n)
                const dateLabel = dates.format(date)
                const note = week.notes[String(n)]
                const edit = week.edits[String(n)]
                return (
                  <li key={n} className="grid min-w-0 gap-1.5 px-3 py-2">
                    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                      <time dateTime={dateKey(date)} className="text-[0.9em] font-semibold">{dateLabel}</time>
                      {dayCode(week, n, dateLabel, true)}
                    </div>
                    {note && <p dir="auto" className="text-[0.85em] text-muted-foreground">{note}</p>}
                    {edit && <p className="text-[0.75em] text-muted-foreground">{t('timesheet.editedBy', {
                      by: edit.by ?? t('timesheet.editedByUnknown'),
                      date: dates.format(new Date(edit.at)),
                    })}</p>}
                  </li>
                )
              })}
            </ul>
          </>}

          {visible === 'workbook' && <>
            <div className="grid min-w-0 gap-3 rounded-xl border border-border bg-surface p-3">
              <label className="grid min-w-0 gap-1 text-[0.9em] font-semibold">
                {t('timesheet.roster')}
                <select value={sheet} onChange={(event) => onSheet(event.target.value === 'drivers' ? 'drivers' : 'main')} disabled={roster?.editor.pending} className={PHONE_FIELD}>
                  <option value="main">{t('timesheet.sheetMain')}</option>
                  <option value="drivers">{t('timesheet.sheetDrivers')}</option>
                </select>
              </label>
              <label className="grid min-w-0 gap-1 text-[0.9em] font-semibold">
                {t('timesheet.deliverable')}
                <select value={variant} onChange={(event) => onVariant(event.target.value === 'statistics' ? 'statistics' : 'attendance')} className={PHONE_FIELD}>
                  <option value="attendance">{t('timesheet.attendance')}</option>
                  <option value="statistics">{t('timesheet.statistics')}</option>
                </select>
              </label>
            </div>
            {loadState ?? <>
              <div className="grid min-w-0 gap-2">
                {canRoster && <Button type="button" variant="secondary" className={PHONE_BUTTON} onClick={() => {
                  if (!roster) onEditRoster()
                  openSection('roster')
                }}>{t(roster ? 'timesheet.phone.resumeRoster' : 'timesheet.rosterEdit.enter')}</Button>}
                <Button type="button" variant="secondary" className={PHONE_BUTTON} onClick={() => openSection('employee')}>{t('timesheet.employee.sheet')}</Button>
                <Button type="button" variant="secondary" className={PHONE_BUTTON} onClick={() => openSection('posts')}>{t('timesheet.postsLabel')}</Button>
                {!roster && <Button type="button" variant="secondary" className={PHONE_BUTTON} onClick={() => openSection('codes')}>{t('timesheet.cellsByCode')}</Button>}
                {dock && !dock.canEdit && <Button type="button" variant="secondary" className={PHONE_BUTTON} onClick={() => openSection('release')}>{t('timesheet.filesLabel')}</Button>}
              </div>
              {checks && (
                <details className="ts-phone-shared min-w-0 rounded-xl border border-border bg-surface">
                  <summary className="min-h-[44px] cursor-pointer content-center px-3 py-2 text-[0.9em] font-semibold">
                    {t('timesheet.asPrinted')}
                  </summary>
                  <TimesheetMasthead year={year} month={month} />
                  <p className="px-3 py-2 text-[0.85em] text-muted-foreground">
                    <time dateTime={dateKey(current)}>{currentDayLabel}</time>
                    {' · '}{t('timesheet.headcount')}{' '}
                    <bdi dir="ltr" className="font-semibold tabular-nums">{onPost}</bdi>
                  </p>
                </details>
              )}
              {editable && corrections > 0 && <div className="flex flex-wrap items-center justify-between gap-2 text-[0.85em] text-muted-foreground">
                <span aria-live="polite">{t('timesheet.corrections', { count: corrections })}</span>
                <Button type="button" variant="ghost" className={PHONE_BUTTON} onClick={onUndo}>{t('timesheet.undo')}</Button>
              </div>}
            </>}
          </>}

          {visible === 'checks' && checks && (
            <div className="ts-phone-shared">
              <ChecksPanel {...checks} onShowRow={(id, target) => showWeek(id, true, target === 'nationality')} />
            </div>
          )}
          {visible === 'roster' && roster && <TimesheetPhoneRoster {...roster} />}
          {releaseBlocked && <p role="status" className="text-[0.9em] text-muted-foreground">{t('timesheet.rosterEdit.beforeRelease')}</p>}
          {dock && isDockPanel(workspace) && !releaseBlocked && (
            <TimesheetDock {...dock} ui={{ ...dock.ui, panel: workspace }} onShowWeek={showWeek} onFilterCode={(code) => {
              dock.onFilterCode(code)
              setSelection(null)
              listPosition.current = { top: 0 }
              setFromWorkbook(false)
              setSection(null)
            }} />
          )}
        </div>
      </div>

      <nav aria-label={t('timesheet.phone.actions')} className="ts-phone-gutters shrink-0 border-t border-border bg-surface">
        <div className="mx-auto flex w-full max-w-[44rem] min-w-0 items-stretch gap-1 py-1">
          {checks && <Button type="button" variant="ghost" className={NAV_BUTTON} aria-pressed={visible === 'checks'} onClick={(event) => openSection('checks', event.currentTarget)}>
            {t('timesheet.panelChecks')}
            {issueCount > 0 && <bdi dir="ltr" className={cn('shrink-0 tabular-nums', checks.blocking.length > 0 ? 'text-destructive-text' : 'text-warning')}>{issueCount}</bdi>}
          </Button>}
          <Button type="button" variant="ghost" className={NAV_BUTTON} aria-pressed={visible === 'workbook' || visible === 'roster'} onClick={(event) => openSection('workbook', event.currentTarget)}>
            {t('timesheet.phone.workbook')}
          </Button>
          {dock?.canEdit && <Button type="button" variant="ghost" className={NAV_BUTTON} aria-pressed={visible === 'release'} onClick={(event) => openSection('release', event.currentTarget)}>
            {t('timesheet.phone.export')}
          </Button>}
        </div>
      </nav>

      {datePicker && <PhoneDatePicker date={current} onDate={onDate} onClose={() => setDatePicker(false)} returnFocusRef={modalOpener} />}
      {editing && (
        <PhoneCodeEditor row={editRow} day={editor.day} daysInMonth={daysInMonth} range={editor.range} formatDay={formatDay} onSetCell={onSetCell} onFill={onFill} onClose={() => setEditor(null)} returnFocusRef={modalOpener} />
      )}
    </>
  )
}
