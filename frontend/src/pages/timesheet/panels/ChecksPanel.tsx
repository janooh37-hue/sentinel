/**
 * Everything wrong with the month, then everyone who moved (UI spec §16.4,
 * §16.5).
 *
 * `MonthGrid.warnings` is recomputed live even on a sealed month, so an issue
 * may name someone with no row in the same payload. Month-level issues name
 * nobody. Both are rendered from the issue itself, without joining to rows.
 *
 * Which is why the row jump is CONDITIONAL rather than universal.
 * `rosterEmployeeIds` is the page handing over the ids the sheet is actually
 * printing, so a finding that names somebody with no row here does not offer
 * a `Show row` that cannot honour itself. Nothing in this file joins an issue
 * to a row.
 *
 * The jump and the record are separate CONTROLS. As a `<Link>` wrapping a
 * `Show row` button — which is what this panel used to be — one gesture fires
 * the other, and a click meant to scroll the sheet leaves the month instead.
 *
 * `Confirm starting point` is `timesheet.edit` and is offered on a **closed**
 * month too: accepting a starting point creates no override row and changes no
 * cell, so it is not a correction to a sealed workbook.
 */

import { Trans, useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import type { TimesheetDesignationRead, TimesheetIssue, TimesheetRemoved } from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'

import { EDIT_EMPLOYEES_CAP, NationalityPicker, NationalityRepairHint } from '../NationalityPicker'
import type { RosterEdge } from '../useTimesheet'
import { DesignationFix } from './DesignationFix'
import { PostCountFix } from './PostCountFix'

export interface ChecksFixes {
  /** Every active designation, main first, then drivers, in catalog rank order. */
  designations: readonly TimesheetDesignationRead[]
  /** Writes one roster assignment and triggers a grid refetch. */
  onAssignDesignation: (employeeId: string, designationId: number) => Promise<unknown>
  onSetPostCount: (postCount: number) => Promise<unknown>
  /** Designation fixes need an active catalog and must not compete with a draft. */
  designationFixAvailable: boolean
}

const NUMERALS = { num: <span dir="ltr" className="[unicode-bidi:isolate]" /> }

export interface ChecksPanelProps {
  /** Includes month-level findings with no employee. */
  blocking: TimesheetIssue[]
  warnings: TimesheetIssue[]
  /** Derived by `TimesheetPage` from `rows`; not fields on the payload. */
  joined: RosterEdge[]
  leaving: RosterEdge[]
  /** The one movement the server has to report: these people have no row. */
  removed: TimesheetRemoved[]
  year: number
  month: number
  postCount: number
  rowCount: number
  /** Provided only to editors on an open month. */
  fixes?: ChecksFixes
  /**
   * Sealed. Deliberately NOT a gate on `Confirm starting point` — see the file
   * header — but it is why the blocking checks cannot be corrected here.
   */
  closed: boolean
  canEdit: boolean
  /**
   * Who has a row on the sheet on screen. A set rather than the rows
   * themselves: this panel must not be able to join an issue to a row, only to
   * ask whether jumping to one is possible.
   */
  rosterEmployeeIds: ReadonlySet<string>
  onAcknowledge: (employeeId: string) => void
  /** Clears any code filter and jumps to the row or its nationality control. */
  onShowRow: (employeeId: string, target?: 'nationality') => void
}

export function ChecksPanel({
  blocking,
  warnings,
  joined,
  leaving,
  removed,
  year,
  month,
  postCount,
  rowCount,
  fixes,
  closed,
  canEdit,
  rosterEmployeeIds,
  onAcknowledge,
  onShowRow,
}: ChecksPanelProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const canEditEmployees = has(EDIT_EMPLOYEES_CAP)
  const canViewLeaves = has('leaves.view')

  const monthName = (m: number, y: number): string =>
    new Intl.DateTimeFormat(i18n.language, { month: 'long' }).format(new Date(y, m - 1, 1))

  const chip = 'shrink-0 rounded-full px-2 py-0.5 text-[0.62rem] font-semibold'
  const line =
    'flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-sm px-2.5 py-1.5 text-[0.78em]'
  const who =
    'shrink-0 font-mono text-[0.7rem] font-semibold text-muted-foreground [unicode-bidi:isolate]'
  const action =
    'shrink-0 rounded-full border border-border-strong bg-surface px-2.5 py-0.5 text-[0.72em] font-semibold text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
  const issueAction = cn(action, 'inline-block max-w-full content-center max-sm:min-h-11')
  const fixAction = cn(
    issueAction,
    'text-xs text-primary hover:text-primary-hover aria-disabled:cursor-wait aria-disabled:opacity-60',
  )

  // Only identical findings need a suffix; clearing a different one must not
  // reset a neighbouring picker or an in-flight fix.
  const occurrences = new Map<string, number>()

  /**
   * One finding: its level, who it is about, what is wrong, and any fixes or
   * navigation that apply. The actions are never nested.
   *
   * The record link is the one action that works for every EMPLOYEE issue,
   * including the ones naming somebody with no row on this sheet: it goes to
   * the person, not to a grid row. The jump is offered beside it only when the
   * sheet is printing that person. A month-level finding (`employee_id: ''`,
   * today only `stat_overflow`) names nobody, so it carries neither.
   *
   * The level is text plus shape, never colour alone (UI spec §6), and the 3px
   * reading-start rule is the level again in a third channel.
   */
  const issue = (item: TimesheetIssue, stop: boolean, ordinal: number): React.JSX.Element => {
    const employeeId = item.employee_id
    // A month-level finding names nobody and its sentence carries the count, so
    // it is identified by kind alone: a recount mid-save must not remount it.
    const identity = JSON.stringify(
      employeeId === '' ? [item.kind] : [employeeId, item.kind, item.leave_id ?? item.detail],
    )
    const occurrence = occurrences.get(identity) ?? 0
    occurrences.set(identity, occurrence + 1)
    // Bound once. When no translation exists the `<b>` shows the server's
    // sentence, so rendering `detail` again beside it would print the same
    // sentence twice — in exactly the case the fallback exists for.
    const kind = t(`timesheet.issues.${item.kind}`, { defaultValue: '' })
    const suggested = item.kind === 'stat_overflow' ? item.suggested_post_count : null
    const canSetPostCount = fixes !== undefined && suggested != null && suggested < postCount
    let detail: React.ReactNode = item.detail
    if (item.kind === 'stat_overflow' && item.count != null) {
      // The fix explains the count itself when offered; don't repeat it.
      detail = canSetPostCount ? '' : suggested === null ? (
        <Trans t={t} i18nKey="timesheet.fix.postCountNoFit" count={item.count} components={NUMERALS} />
      ) : t('timesheet.statOverflow', { count: item.count })
    }
    const jumpable = employeeId !== '' && rosterEmployeeIds.has(employeeId)
    const openNationalityIssue = !closed && item.kind === 'no_nationality'
    const inlineNationality = openNationalityIssue && fixes !== undefined && canEditEmployees
    const leaveId = !stop && canViewLeaves ? item.leave_id : null
    const repair = jumpable && openNationalityIssue
    const showRow = () => {
      if (repair) onShowRow(employeeId, 'nationality')
      else onShowRow(employeeId)
    }
    return (
      <div
        key={occurrence === 0 ? identity : `${identity}:${occurrence}`}
        data-ts-check-line
        data-testid={`check-issue-${employeeId || 'month'}-${item.kind}-${ordinal}`}
        className={cn(
          line,
          'border-s-[3px]',
          stop ? 'border-accent bg-accent-soft/45' : 'border-warning bg-warning-soft/45',
        )}
      >
        <span
          className={cn(chip, stop ? 'bg-accent-soft text-accent' : 'bg-warning-soft text-warning')}
        >
          {stop ? t('timesheet.blocking') : t('timesheet.warning')}
        </span>
        {/* The id is the shortest way to the row, for the operator who reads
            the number before the sentence. A month-level finding names nobody. */}
        {employeeId &&
          (jumpable ? (
            <button
              type="button"
              dir={repair ? undefined : 'ltr'}
              onClick={showRow}
              className={cn(
                repair ? 'inline-flex min-w-0 max-w-full items-baseline gap-2.5 text-start max-sm:items-center' : who,
                'rounded-sm underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                'max-sm:min-h-11',
              )}
            >
              {repair ? (
                <>
                  <span dir="ltr" className={who}>{employeeId}</span>
                  <span className="min-w-0 font-semibold">{kind}</span>
                </>
              ) : employeeId}
            </button>
          ) : (
            <span dir="ltr" className={who}>
              {employeeId}
            </span>
          ))}
        {!repair && <b className="min-w-0 max-w-full font-semibold">{kind || detail}</b>}
        {openNationalityIssue && !inlineNationality && <NationalityRepairHint />}
        {kind !== '' && detail !== '' && <span className="min-w-0 text-muted-foreground">{detail}</span>}
        {fixes && canSetPostCount && (
          <PostCountFix
            suggested={suggested}
            postCount={postCount}
            rowCount={rowCount}
            leaveDays={item.count}
            onSetPostCount={fixes.onSetPostCount}
            className={fixAction}
          />
        )}
        {(employeeId !== '' || leaveId != null) && (
          <span className="ms-auto flex min-w-0 max-w-full flex-wrap items-center gap-1.5 max-sm:w-full">
            {employeeId !== '' && item.kind === 'no_designation' && fixes?.designationFixAvailable && (
              <DesignationFix
                employeeId={employeeId}
                designations={fixes.designations}
                leaving={leaving}
                removed={removed}
                onAssignDesignation={fixes.onAssignDesignation}
                className={fixAction}
              />
            )}
            {employeeId !== '' && inlineNationality && (
              <NationalityPicker employeeId={employeeId} className={fixAction} />
            )}
            {jumpable && (
              <button type="button" onClick={showRow} className={issueAction}>
                {t('timesheet.showRow')}
              </button>
            )}
            {employeeId !== '' && (
              <Link to={`/employees/${encodeURIComponent(employeeId)}`} className={issueAction}>
                {t('timesheet.openRecord')}
              </Link>
            )}
            {leaveId != null && (
              <Link to={`/leaves?open=${leaveId}`} className={issueAction}>
                {t('timesheet.fix.openLeave')}
              </Link>
            )}
          </span>
        )}
      </div>
    )
  }

  const movement = joined.length + leaving.length + removed.length

  return (
    <div className="flex flex-col gap-3">
      <div
        className="flex flex-col gap-1"
        role="group"
        aria-label={t('timesheet.panelChecks')}
        tabIndex={-1}
        data-ts-checks
        data-ts-nationality-field
      >
        {blocking.length === 0 && warnings.length === 0 ? (
          <p className="text-[0.8em] font-medium text-success">✓ {t('timesheet.allClear')}</p>
        ) : (
          <>
            {blocking.map((item, index) => issue(item, true, index))}
            {warnings.map((item, index) => issue(item, false, blocking.length + index))}
            {/* A sealed month cannot be corrected, so say why the fixes above
                are not reachable from here rather than leaving the operator to
                click at a frozen grid. */}
            {closed && blocking.length > 0 && (
              <p className="px-2.5 text-[0.74em] text-muted-foreground">{t('timesheet.frozen')}</p>
            )}
          </>
        )}
      </div>

      {movement > 0 && (
        <div className="flex flex-col gap-1 border-t border-hairline pt-2.5">
          <span
            data-ts-caps
            className="text-[0.6rem] font-semibold uppercase tracking-[0.14em] text-faint"
          >
            {t('timesheet.rosterMovement')}
          </span>

          {joined.map((edge) => (
            <div
              key={edge.employee_id}
              data-testid={`check-joined-${edge.employee_id}`}
              className={cn(line, 'bg-surface-tinted')}
            >
              <span className={cn(chip, 'bg-warning-soft text-warning')}>
                {t('timesheet.newEmployee')}
              </span>
              <span dir="ltr" className={who}>
                {edge.employee_id}
              </span>
              <b className="shrink-0 font-semibold">{edge.name_en}</b>
              <span className="min-w-0 text-muted-foreground">
                {t('timesheet.startedOn', {
                  day: edge.day,
                  before: Math.max(1, edge.day - 1),
                })}
              </span>
              <span className="ms-auto flex shrink-0 items-center gap-1.5">
                {edge.confirmed ? (
                  <span className={cn(chip, 'bg-success-soft text-success')}>
                    ✓ {t('timesheet.startConfirmed')}
                  </span>
                ) : (
                  canEdit && (
                    <button
                      type="button"
                      onClick={() => onAcknowledge(edge.employee_id)}
                      className={action}
                    >
                      {t('timesheet.confirmStart')}
                    </button>
                  )
                )}
                <button
                  type="button"
                  onClick={() => onShowRow(edge.employee_id)}
                  className={action}
                >
                  {t('timesheet.showRow')}
                </button>
                {/* §16.4: the page flags a date of joining inside the month and
                    links to the record, where the date itself is corrected. */}
                <Link
                  to={`/employees/${encodeURIComponent(edge.employee_id)}`}
                  className={action}
                >
                  {t('timesheet.openRecord')}
                </Link>
              </span>
            </div>
          ))}

          {leaving.map((edge) => (
            <div
              key={edge.employee_id}
              data-testid={`check-leaving-${edge.employee_id}`}
              className={cn(line, 'bg-surface-tinted')}
            >
              <span className={cn(chip, 'bg-accent-soft text-accent')}>
                {t('timesheet.leaving')}
              </span>
              <span dir="ltr" className={who}>
                {edge.employee_id}
              </span>
              <b className="shrink-0 font-semibold">{edge.name_en}</b>
              <span className="min-w-0 text-muted-foreground">
                {t('timesheet.lastWorked', { day: edge.day })}
              </span>
              <button
                type="button"
                onClick={() => onShowRow(edge.employee_id)}
                className={cn(action, 'ms-auto')}
              >
                {t('timesheet.showRow')}
              </button>
            </div>
          ))}

          {/* Removed people have no row on this sheet by construction, so there
              is nothing to show and nothing to confirm — only the reason. */}
          {removed.map((gone) => (
            <div
              key={gone.employee_id}
              data-testid={`check-removed-${gone.employee_id}`}
              className={cn(line, 'bg-surface-tinted')}
            >
              <span className={cn(chip, 'bg-primary-soft text-primary')}>
                {t('timesheet.removedLabel')}
              </span>
              <span dir="ltr" className={who}>
                {gone.employee_id}
              </span>
              <b className="shrink-0 font-semibold">{gone.name_en}</b>
              <span className="min-w-0 text-muted-foreground">
                {t('timesheet.removedReason', {
                  day: gone.last_day,
                  month: monthName(gone.month, gone.year),
                })}
              </span>
            </div>
          ))}
        </div>
      )}

      {year > 0 && (
        <span className="text-[0.7em] text-faint [unicode-bidi:isolate]">
          {monthName(month, year)} {year}
        </span>
      )}
    </div>
  )
}
