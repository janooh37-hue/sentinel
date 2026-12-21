/**
 * LeavesReport — the desktop "Annual Report" assembly: a view toolbar
 * (Register | Report switch + the register's status line) → scope chips →
 * figure folio (Fig. 2 is the controller) → insight line → register table,
 * or the printable report (ReportView).
 *
 * One state owner: the scope lives in `useLeaveReport`; this component adds
 * the table-presentation state (group / profileEmployeeId) and passes
 * everything down — RegisterTable stays presentational.
 *
 * The expanded row is shared with the phone drawer through `?open=<id>`.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useLocation, useSearchParams } from 'react-router-dom'
import { FileText, List } from 'lucide-react'

import { Button } from '@/components/ui/button'
import type { LeaveListItem } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Skeleton, SkeletonRow } from '@/components/ui/skeleton'

import { displayState } from '../lifecycle'
import { leaveEmployeeName } from '../leaveEmployeeName'
import { LeaveRefreshNotice } from '../LeaveRefreshNotice'
import { FigKindBars } from './FigKindBars'
import { FigMonthColumns } from './FigMonthColumns'
import { FigOutcomes } from './FigOutcomes'
import { InsightLine } from './InsightLine'
import { RegisterTable } from './RegisterTable'
import { ReportMasthead } from './ReportMasthead'
import { ReportView, type ReportSeed } from './ReportView'
import { SEGMENT_BUTTON, SEGMENT_GROUP, SEGMENT_OFF, SEGMENT_ON } from './controls'
import { dateLocale, fmtMonthYear } from './fmt'
import type { GroupMode } from './reportData'
import { useLeaveReport } from './useLeaveReport'

const SCOPE_CHIP =
  'inline-flex items-center gap-1.5 rounded-full bg-primary-soft px-3 py-1 text-[0.75em] font-semibold text-primary transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 motion-reduce:transition-none'

interface LeavesReportProps {
  openId: number | null
  onOpenChange: (id: number | null, previewButton?: HTMLButtonElement) => void
  renderUnlistedRecord: (id: number) => React.JSX.Element
  retainOpenDetail: boolean
}

export function LeavesReport({
  openId,
  onOpenChange,
  renderUnlistedRecord,
  retainOpenDetail,
}: LeavesReportProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const onDate = searchParams.get('on')
  const endFrom = searchParams.get('end_from')
  const endTo = searchParams.get('end_to')
  const qc = useQueryClient()
  const report = useLeaveReport()
  // The `figures` wrapper is a fresh object every render — destructure the
  // INNER memoized arrays and pass those down, never the wrapper itself.
  const { kinds: figKinds, months: figMonths, outcomes: figOutcomes, insights } = report.figures
  const { scope, setMonth, setEmployeeId, setKinds, setStatuses, setQ, sort, setSort } = report

  const [group, setGroup] = useState<GroupMode>('none')
  const clickedRow = useRef<number | null>(null)
  const [profileEmployeeId, setProfileEmployeeId] = useState<string | null>(null)
  const [printing, setPrinting] = useState(false)
  const [view, setView] = useState<'register' | 'report'>('register')
  const [lastDetail, setLastDetail] = useState<{ id: number; row: LeaveListItem | null } | null>(null)
  // Pre-activate the awaiting-return filter when navigating from the bell /
  // dashboard attention area (they pass `{ state: { awaitingReturn: true } }`).
  const [awaitingReturnOnly, setAwaitingReturnOnly] = useState(
    () => !!(location.state as Record<string, unknown> | null)?.awaitingReturn,
  )

  const locale = dateLocale(i18n.language)
  const currentMonthIndex = Number(report.today.slice(5, 7)) - 1

  const handleExpand = (id: number | null, previewButton?: HTMLButtonElement): void => {
    clickedRow.current = id
    onOpenChange(id, previewButton)
  }

  // The sheet mounts on `beforeprint`, not in the button handler, so Ctrl+P and
  // the browser menu print it too, and a non-blocking `print()` can't unmount
  // it before the preview lays out. `flushSync`: the DOM must hold the sheet
  // when the listener returns.
  useEffect(() => {
    const show = (): void => flushSync(() => setPrinting(true))
    const hide = (): void => setPrinting(false)
    window.addEventListener('beforeprint', show)
    window.addEventListener('afterprint', hide)
    return () => {
      window.removeEventListener('beforeprint', show)
      window.removeEventListener('afterprint', hide)
    }
  }, [])

  const pendingActive = scope.statuses.length === 1 && scope.statuses[0] === 'Pending'
  const awaitingReturnActive = awaitingReturnOnly
  const sickActive = scope.kinds.includes('Sick Leave')

  const monthChipLabel =
    scope.month !== null
      ? fmtMonthYear(
          `${scope.month.year}-${String(scope.month.monthIndex + 1).padStart(2, '0')}`,
          locale,
        )
      : null
  const scopeLabel = monthChipLabel ?? t('leaves.report.scopeAllYear', { year: report.year })

  // Employee chip label: name from the employee's first fetched row (the
  // shared fallback-to-G-number helper); the filter can only be set from a
  // profile strip, so a row always exists in practice.
  const employeeChipName = useMemo(() => {
    if (scope.employeeId === null) return null
    const first = report.all.find((r) => r.employee_id === scope.employeeId)
    return first ? leaveEmployeeName(first, i18n.language) : scope.employeeId
  }, [scope.employeeId, report.all, i18n.language])

  const busiestMonthLabel = useMemo(() => {
    if (insights.busiestMonthIndex === null) return null
    return new Intl.DateTimeFormat(i18n.language, { month: 'long', timeZone: 'UTC' }).format(
      new Date(Date.UTC(report.year, insights.busiestMonthIndex, 1)),
    )
  }, [insights.busiestMonthIndex, i18n.language, report.year])

  // Invalidations are owned by RecordExpansion / the table's quick-action
  // mutation (both invalidate ['leaves-list'] + ['leave-balance', …] on
  // success) — duplicating them here would double-fetch. `onMutated` is
  // UI-state only: collapsing the expansion keeps a deleted row from leaving
  // a stale `expandedId` behind, and RegisterTable's focus-return effect
  // hands focus back to the row's chevron after a decision.
  const handleMutated = useCallback(() => onOpenChange(null), [onOpenChange])

  const clearScope = useCallback(() => {
    setMonth(null)
    setEmployeeId(null)
    setKinds([])
    setStatuses([])
    setQ('')
    setAwaitingReturnOnly(false)
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous)
      for (const key of ['status', 'on', 'end_from', 'end_to', 'from', 'to']) next.delete(key)
      return next
    }, { replace: true, state: location.state })
  }, [setMonth, setEmployeeId, setKinds, setStatuses, setQ, setSearchParams, location.state])

  // Awaiting-return filter is a computed display state, not a stored status, so
  // it cannot go through applyScope's statuses facet. Apply it as a post-filter
  // on tableRows, mirroring the pending filter's toggle semantics.
  const visibleRows = useMemo(
    () =>
      awaitingReturnOnly
        ? report.tableRows.filter(
            (r) =>
              displayState(r.leave_type, r.status, r.end_date, report.today, r.has_certificate) ===
              'AwaitingReturn',
          )
        : report.tableRows,
    [awaitingReturnOnly, report.tableRows, report.today],
  )

  const selection = view === 'register' && !report.isPending && !report.isError ? openId : null
  const previousDetail = lastDetail?.id === selection ? lastDetail : null
  const selectedRow = selection === null ? undefined : visibleRows.find((row) => row.id === selection)
  const inReport = selectedRow !== undefined || (selection !== null && report.all.some((row) => row.id === selection))
  // A scoped result can omit an active inline row without the record being
  // removed. Keep it in place until the edit ends, but not on access errors
  // or when the record disappears from the unfiltered full register.
  const retainedRow = retainOpenDetail && !selectedRow && (inReport || report.serverScoped)
    ? previousDetail?.row ?? undefined
    : undefined
  const fallbackOpen = previousDetail?.row === null
  const showDrawer = selection !== null && (
    (retainOpenDetail && fallbackOpen) ||
    (!inReport && !retainedRow && (report.isSettledSuccess || fallbackOpen))
  )
  const inlineRow = showDrawer ? undefined : selectedRow ?? retainedRow
  if (selection !== null && (showDrawer || inlineRow)) {
    const row = inlineRow ?? null
    if (previousDetail?.row !== row) setLastDetail({ id: selection, row })
  } else if (lastDetail !== null) {
    setLastDetail(null)
  }

  const registerRows = useMemo(
    () => retainedRow ? [...visibleRows, retainedRow] : visibleRows,
    [visibleRows, retainedRow],
  )
  const expandedId = inlineRow?.id ?? null

  // Center a shared/rotated selection when its actual row becomes available.
  // Clicking an already visible row expands in place just as before.
  useEffect(() => {
    const fromRegister = clickedRow.current === expandedId
    clickedRow.current = null
    if (fromRegister || expandedId === null) return
    const raf = requestAnimationFrame(() => {
      document.querySelector(`[data-leave-row-id="${expandedId}"]`)?.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(raf)
  }, [expandedId])

  const reportSeed: ReportSeed = {
    kinds: scope.kinds,
    statuses: scope.statuses,
    employeeId: scope.employeeId,
    month: scope.month,
  }

  if (report.isPending) {
    return (
      <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-4" aria-busy="true">
        <div className="grid grid-cols-3 gap-3.5 max-xl:grid-cols-1">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-[220px] rounded-2xl" />
          ))}
        </div>
        <div className="overflow-hidden rounded-2xl border border-hairline bg-surface">
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonRow key={i} cols={6} />
          ))}
        </div>
      </div>
    )
  }

  if (report.isError) {
    return (
      <div className="mx-auto flex w-full max-w-[1180px] flex-col items-center gap-3 py-16">
        <p role="alert" className="text-sm text-foreground">{t('common.loadError')}</p>
        <Button
          variant="secondary"
          size="sm"
          className="rounded-full"
          onClick={() => void qc.invalidateQueries({ queryKey: ['leaves-list'] })}
        >
          {t('common.retry')}
        </Button>
      </div>
    )
  }

  return (
    <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-4">
      <div className="flex flex-col gap-4" data-print-hide>
        {report.refreshFailed && <LeaveRefreshNotice retry={() => void report.refetch()} />}
        {/* View toolbar: the switch keeps its place in both views. */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="group" aria-label={t('leaves.report.viewLabel')} className={SEGMENT_GROUP}>
            {(
              [
                ['register', List],
                ['report', FileText],
              ] as const
            ).map(([v, Icon]) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setView(v)}
                className={cn(SEGMENT_BUTTON, 'px-4 py-2 text-[0.85em]', view === v ? SEGMENT_ON : SEGMENT_OFF)}
              >
                <Icon className="h-4 w-4" aria-hidden />
                {t(`leaves.report.view_${v}`)}
              </button>
            ))}
          </div>
          {view === 'register' && (
            <ReportMasthead
              today={report.today}
              onLeaveTodayCount={report.onLeaveTodayCount}
              pendingCount={report.pendingCount}
              pendingActive={pendingActive}
              onPendingClick={() => setStatuses(pendingActive ? [] : ['Pending'])}
              awaitingReturnCount={report.awaitingReturnCount}
              awaitingReturnActive={awaitingReturnActive}
              onAwaitingReturnClick={() => setAwaitingReturnOnly(!awaitingReturnOnly)}
              endingSoonCount={report.endingSoonCount}
            />
          )}
        </div>

        {view === 'register' && (
          <>
            {/* active-scope chips (dismiss = clear that facet) */}
            {(onDate || endFrom || endTo) && <button type="button" className={SCOPE_CHIP} onClick={clearScope}>
              {onDate ? t('dashboard.widgets.on_leave_today.filter', { date: onDate }) : t('dashboard.widgets.upcoming_leave.filter', { from: endFrom ?? '', to: endTo ?? '' })}
              <span aria-hidden>×</span>
            </button>}
            {(scope.month !== null || scope.employeeId !== null) && (
              <div className="flex flex-wrap items-center gap-2">
                {scope.month !== null && (
                  <button type="button" onClick={() => setMonth(null)} className={SCOPE_CHIP}>
                    {t('leaves.report.scopedToMonth', { month: monthChipLabel })}
                    <span aria-hidden="true" className="text-[0.9em]">
                      ✕
                    </span>
                  </button>
                )}
                {scope.employeeId !== null && (
                  <button type="button" onClick={() => setEmployeeId(null)} className={SCOPE_CHIP}>
                    {t('leaves.report.scopedToEmployee', { name: employeeChipName })}
                    <span aria-hidden="true" className="text-[0.9em]">
                      ✕
                    </span>
                  </button>
                )}
              </div>
            )}

            {/* figure folio — Fig. 2 controls the report scope */}
            <div className="grid grid-cols-3 gap-3.5 max-xl:grid-cols-1">
              <FigKindBars data={figKinds} scopeLabel={scopeLabel} yearToDate={scope.month === null} />
              <FigMonthColumns
                data={figMonths}
                selected={scope.month}
                currentMonthIndex={currentMonthIndex}
                year={report.year}
                onSelect={setMonth}
              />
              <FigOutcomes data={figOutcomes} scopeLabel={scopeLabel} />
            </div>

            <InsightLine
              insights={insights}
              monthLabel={busiestMonthLabel}
              sickActive={sickActive}
              onSickClick={() =>
                setKinds(
                  sickActive
                    ? scope.kinds.filter((k) => k !== 'Sick Leave')
                    : [...scope.kinds, 'Sick Leave'],
                )
              }
            />
          </>
        )}

        {view === 'register' && (
          <RegisterTable
            rows={registerRows}
            allRows={report.all}
            today={report.today}
            sort={sort}
            onSort={setSort}
            group={group}
            onGroup={setGroup}
            scope={scope}
            onKindsChange={setKinds}
            onStatusesChange={setStatuses}
            onQChange={setQ}
            onClearScope={clearScope}
            expandedId={expandedId}
            onExpand={handleExpand}
            profileEmployeeId={profileEmployeeId}
            onProfile={setProfileEmployeeId}
            onFilterEmployee={setEmployeeId}
            onMutated={handleMutated}
          />
        )}
      </div>

      {/* Wait for a complete result before opening the fallback. Once it has
          an active draft, keep it mounted even if that row enters the register. */}
      {showDrawer && renderUnlistedRecord(selection)}
      {view === 'report' && <ReportView all={report.all} today={report.today} seed={reportSeed} />}
      {/* Ctrl+P from the register prints the report for its current filters. */}
      {view === 'register' && printing && (
        <ReportView all={report.all} today={report.today} seed={reportSeed} paperOnly />
      )}
    </div>
  )
}
