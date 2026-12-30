/**
 * AttendanceToolbar — one day, one shift, three views.
 *
 * Every control here exists to make the next action informed rather than
 * exploratory: the day stepper carries a seven-day strip whose red slice is the
 * exception count for that day, and each shift button carries its own
 * `seen/due`, so switching is a decision, not a probe.
 */

import { ChevronLeft, ChevronRight, Download, FileSpreadsheet, Printer, Search } from 'lucide-react'
import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { unitLabel } from '@/lib/dutyUnits'

import { FilterSheet } from '@/components/ui/filter-sheet'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { cn } from '@/lib/utils'
import { CustomDates } from '@/pages/employees/companyStats/CustomDates'
import { SegmentedFilter } from '@/pages/employees/companyStats/SegmentedFilter'

import { HolidayCalendarManager } from './HolidayCalendarManager'
import type { ShiftCount } from './attendanceModel'
import { shiftIsoDate } from './attendanceModel'
import { REGISTER_MAX_DAYS, REGISTER_PRESETS, type AttendancePeriod } from './attendancePeriod'

export type AttendanceView = 'register' | 'board' | 'timeline'

const VIEWS: readonly AttendanceView[] = ['register', 'board', 'timeline']
const SPANS = ['day', 'period'] as const
export type RegisterFile = 'pdf' | 'xlsx'

export interface DayStripEntry {
  iso: string
  weekday: string
  label: string
  /** Exceptions on that day; `null` when the count is not loaded. */
  exceptions: number | null
  total: number
}

interface Props {
  operationalDate: string
  today: string
  dayStrip: readonly DayStripEntry[]
  /** Null on the day register. */
  period: AttendancePeriod | null
  closedThrough: string
  shifts: readonly string[]
  counts: Readonly<Record<string, ShiftCount>>
  shiftCode: string | null
  company: string | null
  companies: readonly string[]
  view: AttendanceView
  search: string
  onDateChange: (iso: string) => void
  /** A preset or a custom range; null goes back to the day register. */
  onPeriodChange: (period: { preset?: AttendancePeriod['preset']; range?: AttendancePeriod['range'] } | null) => void
  onShiftChange: (shiftCode: string | null) => void
  onCompanyChange: (company: string | null) => void
  onViewChange: (view: AttendanceView) => void
  onSearchChange: (value: string) => void
  onPrint?: () => void
  onDownload?: (file: RegisterFile) => void
}

export function AttendanceToolbar({
  operationalDate,
  today,
  dayStrip,
  period,
  closedThrough,
  shifts,
  counts,
  shiftCode,
  company,
  companies,
  view,
  search,
  onDateChange,
  onPeriodChange,
  onShiftChange,
  onCompanyChange,
  onViewChange,
  onSearchChange,
  onPrint,
  onDownload,
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const isMobile = useIsMobile()
  const { has } = useCapabilities()
  const companyId = useId()
  const activeFilterCount = (shiftCode ? 1 : 0) + (company ? 1 : 0)
  const fileButton = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm font-semibold text-primary-text enabled:hover:bg-primary-soft disabled:opacity-60 md:min-h-9'
  const printButton = (
    <div role="group" aria-label={t('attendance.toolbar.export')} className="flex flex-wrap gap-1.5 max-md:*:flex-auto">
      <button type="button" disabled={!onPrint} onClick={onPrint} className={fileButton}>
        <Printer aria-hidden className="size-4" />
        {t('attendance.print.action')}
      </button>
      <button type="button" disabled={!onDownload || !onPrint} onClick={() => onDownload?.('pdf')} className={fileButton}>
        <Download aria-hidden className="size-4" />
        <bdi dir="ltr">{t('companyStats.export.pdf')}</bdi>
      </button>
      <button type="button" disabled={!onDownload} onClick={() => onDownload?.('xlsx')} className={fileButton}>
        <FileSpreadsheet aria-hidden className="size-4" />
        <bdi dir="ltr">{t('companyStats.export.excel')}</bdi>
      </button>
    </div>
  )

  const spanSwitcher = (
    <SegmentedFilter
      compact
      label={t('attendance.toolbar.span')}
      choices={SPANS}
      value={period ? 'period' : 'day'}
      onChange={(span) => onPeriodChange(span === 'day' ? null : {})}
      optionLabel={(span) => t(`attendance.toolbar.${span}`)}
    />
  )
  const periodPresets = period && (
    <SegmentedFilter
      compact
      label={t('companyStats.filters.period')}
      choices={REGISTER_PRESETS}
      value={period.preset}
      onChange={(preset) => onPeriodChange({ preset })}
      optionLabel={(preset) => t(`companyStats.period.${preset}`)}
    />
  )

  const dateStepper = (
    <div className="flex items-stretch overflow-hidden rounded-xl border border-border">
      <button
        type="button"
        aria-label={t('attendance.toolbar.previousDay')}
        onClick={() => onDateChange(shiftIsoDate(operationalDate, -1))}
        className="inline-flex items-center justify-center px-2.5 py-1.5 text-muted-foreground hover:bg-surface-tinted pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
      >
        <ChevronLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />
      </button>
      {/* The native control: WebView2 draws its calendar, and it already
          speaks to the keyboard and screen readers. No min: any recorded
          day is fair game. Max today: there is no register for tomorrow. */}
      <input
        type="date"
        dir="ltr"
        value={operationalDate}
        max={today}
        aria-label={t('attendance.toolbar.chooseDay')}
        onChange={(event) => {
          const picked = event.target.value
          if (picked && picked <= today) onDateChange(picked)
        }}
        className="min-h-[44px] min-w-0 border-x border-border bg-transparent px-2.5 py-1.5 font-mono text-[0.82em] font-bold tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:px-3 lg:min-h-0"
      />
      <button
        type="button"
        aria-label={t('attendance.toolbar.nextDay')}
        disabled={operationalDate >= today}
        onClick={() => onDateChange(shiftIsoDate(operationalDate, 1))}
        className="inline-flex items-center justify-center px-2.5 py-1.5 text-muted-foreground enabled:hover:bg-surface-tinted disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
      >
        <ChevronRight className="h-4 w-4 rtl:rotate-180" aria-hidden />
      </button>
    </div>
  )

  const viewSwitcher = (
    <div
      role="group"
      aria-label={t('attendance.toolbar.viewsHint')}
      className={cn(
        'flex gap-0.5 rounded-xl bg-surface-tinted p-[3px]',
        isMobile ? 'w-full' : 'ms-auto',
      )}
    >
      {VIEWS.map((candidate) => (
        <button
          key={candidate}
          type="button"
          aria-pressed={view === candidate}
          onClick={() => onViewChange(candidate)}
          className={cn(
            'rounded-lg px-2.5 py-1 text-[0.78em] pointer-coarse:min-h-[40px]',
            isMobile && 'flex-1',
            view === candidate
              ? 'bg-surface font-bold text-primary shadow-sm'
              : 'text-muted-foreground',
          )}
        >
          {t(`attendance.views.${candidate}`)}
        </button>
      ))}
    </div>
  )

  return (
    <div data-print-hide>
      <div
        data-testid="attendance-toolbar"
        className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-2xl border border-hairline bg-surface p-2.5 shadow-[0_10px_26px_-22px_rgba(13,40,69,.4)] md:gap-2.5"
      >
        {spanSwitcher}
        {period ? periodPresets : dateStepper}

        {isMobile ? (
          <>
            <div className="ms-auto">
              <FilterSheet
                title={t('attendance.filter.button')}
                triggerLabel={t('attendance.filter.button')}
                activeCount={activeFilterCount}
                footer={
                  activeFilterCount > 0 ? (
                    <button
                      type="button"
                      onClick={() => {
                        onShiftChange(null)
                        onCompanyChange(null)
                      }}
                      className="min-h-[44px] w-full rounded-xl border border-border bg-surface-tinted px-4 py-2 text-sm font-semibold text-foreground transition-colors hover:bg-surface"
                    >
                      {t('leaves.filters.clear')}
                    </button>
                  ) : undefined
                }
              >
                <div className="flex flex-col gap-5">
                  {!period && operationalDate !== today && (
                    <button
                      type="button"
                      onClick={() => onDateChange(today)}
                      className="min-h-[44px] w-full rounded-xl border border-border px-3 py-2 text-sm font-semibold text-primary hover:bg-primary-soft"
                    >
                      {t('attendance.toolbar.today')}
                    </button>
                  )}

                  {shifts.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:normal-case rtl:tracking-normal">
                        {t('attendance.print.colShift')}
                      </div>
                      <div role="group" aria-label={t('attendance.title')} className="flex flex-wrap gap-2">
                        {shifts.map((code) => {
                          const count = counts[code]
                          const active = shiftCode === code
                          return (
                            <button
                              key={code}
                              type="button"
                              aria-pressed={active}
                              onClick={() => onShiftChange(active ? null : code)}
                              className={`flex min-h-[44px] items-center gap-1.5 rounded-xl border px-3.5 py-2 text-sm font-medium ${
                                active
                                  ? 'border-primary bg-primary text-primary-foreground'
                                  : 'border-border bg-surface text-muted-foreground hover:bg-surface-tinted'
                              }`}
                            >
                              {t(`attendance.shift.${code}`, code)}
                              <span className="font-mono text-[0.88em] font-bold opacity-75">
                                {count?.due ? `${count.seen}/${count.due}` : '—'}
                              </span>
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-col gap-1.5">
                    <label htmlFor={companyId} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:normal-case rtl:tracking-normal">
                      {t('attendance.toolbar.company')}
                    </label>
                    <select
                      id={companyId}
                      value={company ?? ''}
                      onChange={(event) => onCompanyChange(event.target.value || null)}
                      className={cn(NATIVE_SELECT, 'min-h-[44px] w-full')}
                    >
                      <option value="">{t('leaves.report.allCompanies')}</option>
                      {companies.map((candidate) => (
                        <option key={candidate} value={candidate}>{unitLabel(candidate, t)}</option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-col gap-2">
                    <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:normal-case rtl:tracking-normal">
                      {t('attendance.toolbar.print')}
                    </div>
                    {printButton}
                  </div>
                </div>
              </FilterSheet>
            </div>

            <label className="flex min-h-[44px] w-full min-w-0 items-center gap-2 rounded-xl border border-border px-3 py-1.5">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <input
                type="search"
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder={t('attendance.toolbar.search')}
                aria-label={t('attendance.toolbar.search')}
                className="min-w-0 flex-1 border-0 bg-transparent text-base outline-none placeholder:text-faint"
              />
            </label>

            {!period && viewSwitcher}
          </>
        ) : (
          <>
            {!period && (
              <button
                type="button"
                onClick={() => onDateChange(today)}
                className="rounded-xl border border-border px-3 py-1.5 text-[0.78em] font-semibold text-primary hover:bg-primary-soft"
              >
                {t('attendance.toolbar.today')}
              </button>
            )}

            <div role="group" aria-label={t('attendance.title')} className="flex overflow-hidden rounded-xl border border-border">
              {shifts.map((code) => {
                const count = counts[code]
                const active = shiftCode === code
                return (
                  <button
                    key={code}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onShiftChange(active ? null : code)}
                    className={`flex items-center gap-1.5 border-e border-border px-3 py-1.5 text-[0.78em] last:border-e-0 ${
                      active ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-surface-tinted'
                    }`}
                  >
                    {t(`attendance.shift.${code}`, code)}
                    <span className="font-mono text-[0.88em] font-bold opacity-75">
                      {count?.due ? `${count.seen}/${count.due}` : '—'}
                    </span>
                  </button>
                )
              })}
            </div>

            <div className="flex w-full min-w-0 flex-col gap-1.5 lg:w-auto lg:flex-row lg:items-center lg:gap-2">
              <label htmlFor={companyId} className="text-[0.75em] text-muted-foreground">
                {t('attendance.toolbar.company')}
              </label>
              <select
                id={companyId}
                value={company ?? ''}
                onChange={(event) => onCompanyChange(event.target.value || null)}
                className={cn(NATIVE_SELECT, 'min-h-[44px] w-full lg:min-h-9 lg:w-auto lg:max-w-[200px]')}
              >
                <option value="">{t('leaves.report.allCompanies')}</option>
                {companies.map((candidate) => (
                  <option key={candidate} value={candidate}>{unitLabel(candidate, t)}</option>
                ))}
              </select>
            </div>

            <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-xl border border-border px-2.5 py-1.5 md:max-w-[280px]">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                type="search"
                value={search}
                onChange={(event) => onSearchChange(event.target.value)}
                placeholder={t('attendance.toolbar.search')}
                aria-label={t('attendance.toolbar.search')}
                className="min-w-0 flex-1 border-0 bg-transparent text-[0.82em] outline-none placeholder:text-faint"
              />
              <kbd className="rounded border border-border px-1 font-mono text-[0.7em] text-faint pointer-coarse:hidden">/</kbd>
            </label>

            {!period && viewSwitcher}

            {printButton}
          </>
        )}
        {has('workforce.policy.manage') && <HolidayCalendarManager currentYear={Number(today.slice(0, 4))} />}
        {period?.preset === 'custom' && (
          <div className="w-full">
            <CustomDates maxDays={REGISTER_MAX_DAYS} range={period.range} closedThrough={closedThrough} update={(range) => onPeriodChange({ range })} />
          </div>
        )}
      </div>

      {!period && <>
      <div className="mt-2 flex gap-1.5 overflow-x-auto pb-0.5 [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:grid md:grid-cols-7 md:overflow-visible md:pb-0">
        {dayStrip.map((day) => {
          const active = day.iso === operationalDate
          const ratio = day.exceptions === null || day.total === 0 ? 0 : day.exceptions / day.total
          return (
            <button
              key={day.iso}
              type="button"
              onClick={() => onDateChange(day.iso)}
              aria-current={active ? 'date' : undefined}
              className={`min-w-[78px] shrink-0 rounded-lg border bg-surface px-2 py-1 text-start md:grid md:min-w-0 md:grid-cols-[auto_1fr] md:items-baseline md:gap-x-2 ${
                active ? 'border-primary shadow-[0_0_0_2px_var(--primary-soft)]' : 'border-hairline'
              }`}
            >
              <div className="text-xs uppercase text-muted-foreground rtl:normal-case">{day.weekday}</div>
              <div className="mt-0.5 font-mono text-[0.82em] font-bold tabular-nums">{day.label}</div>
              <div className="col-span-full mt-1 flex h-1 overflow-hidden rounded-full bg-surface-tinted">
                {day.exceptions === null ? null : (
                  <>
                    <i className="h-full bg-success" style={{ width: `${(1 - ratio) * 100}%` }} />
                    <i className="h-full bg-accent" style={{ width: `${ratio * 100}%` }} />
                  </>
                )}
              </div>
            </button>
          )
        })}
      </div>

      <div className="mt-2 hidden flex-wrap gap-3.5 px-1 text-[0.7em] text-faint md:flex pointer-coarse:hidden">
        <span>
          <Kbd>←</Kbd> <Kbd>→</Kbd> {t('attendance.toolbar.keyboardDay')}
        </span>
        <span>
          <Kbd>1</Kbd>–<Kbd>4</Kbd> {t('attendance.toolbar.keyboardShift')}
        </span>
        <span>
          <Kbd>/</Kbd> {t('attendance.toolbar.keyboardSearch')}
        </span>
        <span className="ms-auto">{t('attendance.toolbar.viewsHint')}</span>
      </div>
      </>}
    </div>
  )
}

function Kbd({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <kbd className="rounded border border-border px-1 font-mono text-[0.95em] text-muted-foreground">
      {children}
    </kbd>
  )
}
