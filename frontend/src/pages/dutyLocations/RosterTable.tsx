/**
 * RosterTable — the right detail pane: the active unit's employees grouped by
 * post in a GSSG-style table (columns الرقم / الاسم / المسمى الوظيفي), each row
 * a checkbox for multi-select transfer and an Assign/edit action.
 *
 * Selection state is owned by the parent page; this component renders it and
 * reports toggles. `groups` is a Map<post, employees[]> for the active unit
 * (empty-string post key = "no post"). Female staff are keyed by position
 * instead, and the last columns then show the post and whose schedule they follow.
 *
 * A departed group (Ended service, Transferred) is keyed by status instead of
 * post and is read-only: a departed employee cannot be selected for a
 * transfer or given a duty location.
 */

import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { ArrowRight, Pencil } from 'lucide-react'

import { cn } from '@/lib/utils'
import type { EmployeeLookupItem } from '@/lib/api'
import { DUTY_COVER_SERVICE_PATH } from '@/lib/dutyCover'
import { OFFICE_UNIT } from '@/lib/dutyUnits'
import { pickEmployeeName } from '@/lib/employeeName'
import { pickPosition } from '@/lib/employeePosition'
import { useIsMobile } from '@/lib/useIsMobile'

export interface RosterCoverNote {
  coverId: number
  text: string
}

export interface RosterTableProps {
  /** Active unit's employees, grouped by post (already filtered by search). */
  groups: ReadonlyMap<string, EmployeeLookupItem[]>
  /** The rows are keyed by position. */
  byPosition?: boolean
  selected: ReadonlySet<string>
  /** Active temporary assignments, independent of permanent posting and status. */
  coverNotes?: ReadonlyMap<string, RosterCoverNote>
  onToggle: (id: string, on: boolean) => void
  onAssign: (employee: EmployeeLookupItem) => void
  /** The rows are a departed group, keyed by employee status. */
  departed?: boolean
  searching: boolean
}

export function RosterTable({
  groups,
  byPosition = false,
  selected,
  coverNotes,
  onToggle,
  onAssign,
  departed = false,
  searching,
}: RosterTableProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isMobile = useIsMobile()

  const posts = [...groups.keys()]
  const isEmpty = posts.every((p) => (groups.get(p)?.length ?? 0) === 0)
  const detail = (e: EmployeeLookupItem): string =>
    (byPosition ? e.duty_post : pickPosition(e, i18n.language)) || '—'

  if (isEmpty) {
    return (
      <p className="px-5 py-12 text-center text-sm text-muted-foreground">
        {t(departed || searching ? 'dutyLocations.roster.noMatch' : 'dutyLocations.roster.empty')}
      </p>
    )
  }

  return (
    <div className="py-1.5">
      {posts.map((post) => {
        const rows = groups.get(post) ?? []
        if (rows.length === 0) return null
        return (
          <div key={post || '__none__'} className="pb-1">
            <div className="flex items-center gap-2.5 bg-surface-tinted px-4 py-2 md:px-5">
              <span className="text-[0.84em] font-bold" dir="auto">
                {departed
                  ? t(`employees.status.${post}`, { defaultValue: post })
                  : post || t(byPosition ? 'dutyLocations.roster.noPosition' : 'dutyLocations.roster.noPost')}
              </span>
              <span className="text-xs tabular-nums text-muted-foreground">{rows.length}</span>
            </div>

            {isMobile ? (
              <div className="flex flex-col gap-2 px-3 pb-2">
                {rows.map((e) => {
                  const isSel = selected.has(e.id)
                  const name = pickEmployeeName(e, i18n.language)
                  const coverNote = coverNotes?.get(e.id)
                  return (
                    <div
                      key={e.id}
                      className={cn(
                        'flex items-center gap-2 rounded-xl border px-2 py-2 transition-colors',
                        isSel
                          ? 'border-primary/40 bg-primary-soft'
                          : 'border-hairline bg-surface',
                      )}
                    >
                      {!departed && (
                        <label className="inline-flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center rounded-lg">
                          <input
                            type="checkbox"
                            checked={isSel}
                            aria-label={t('dutyLocations.roster.selectRow', { name })}
                            onChange={(ev) => onToggle(e.id, ev.target.checked)}
                            className="h-4 w-4 cursor-pointer accent-primary"
                          />
                        </label>
                      )}
                      <div className={cn('min-w-0 flex-1 py-0.5', departed && 'ps-2')}>
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="font-mono text-xs font-semibold text-primary">
                            <bdi dir="ltr">{e.id}</bdi>
                          </span>
                          <span className="truncate text-sm font-medium text-foreground" dir="auto">
                            {name}
                          </span>
                        </div>
                        <div
                          className="mt-0.5 truncate text-xs text-muted-foreground"
                          dir={byPosition ? undefined : 'auto'}
                        >
                          <bdi>{detail(e)}</bdi>
                          {byPosition && <> · {t('employees.fields.works_with')}: <bdi>{e.works_with ?? OFFICE_UNIT}</bdi></>}
                        </div>
                        {coverNote && (
                          <Link
                            to={`${DUTY_COVER_SERVICE_PATH}?cover=${coverNote.coverId}`}
                            dir="auto"
                            className="mt-1 inline-flex items-center gap-1 break-words text-xs font-medium text-primary-text underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                          >
                            <span>{coverNote.text}</span>
                            <ArrowRight className="size-3 shrink-0 rtl:rotate-180" strokeWidth={2} aria-hidden />
                          </Link>
                        )}
                      </div>
                      {!departed && (
                        <button
                          type="button"
                          onClick={() => onAssign(e)}
                          aria-label={t('dutyLocations.assign.edit')}
                          title={t('dutyLocations.assign.edit')}
                          className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg border border-hairline bg-surface-raised text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                        >
                          <Pencil className="h-4 w-4" aria-hidden />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            ) : (
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr>
                    {!departed && <th className="w-9 px-5 py-1.5" />}
                    <th className="px-5 py-1.5 text-start text-[0.68em] font-bold uppercase tracking-[0.05em] text-faint">
                      {t('dutyLocations.column.id')}
                    </th>
                    <th className="px-5 py-1.5 text-start text-[0.68em] font-bold uppercase tracking-[0.05em] text-faint">
                      {t('dutyLocations.column.name')}
                    </th>
                    <th className="px-5 py-1.5 text-start text-[0.68em] font-bold uppercase tracking-[0.05em] text-faint">
                      {t(byPosition ? 'dutyLocations.field.post' : 'dutyLocations.column.position')}
                    </th>
                    {byPosition && (
                      <th className="px-5 py-1.5 text-start text-[0.68em] font-bold uppercase tracking-[0.05em] text-faint">
                        {t('employees.fields.works_with')}
                      </th>
                    )}
                    {!departed && <th className="w-9 px-5 py-1.5" />}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((e) => {
                    const isSel = selected.has(e.id)
                    const coverNote = coverNotes?.get(e.id)
                    return (
                      <tr
                        key={e.id}
                        className={cn(
                          'group border-t border-hairline transition-colors',
                          isSel ? 'bg-primary-soft' : 'hover:bg-surface-raised',
                        )}
                      >
                        {!departed && (
                          <td className="px-5 py-2">
                            <input
                              type="checkbox"
                              checked={isSel}
                              aria-label={t('dutyLocations.roster.selectRow', {
                                name: pickEmployeeName(e, i18n.language),
                              })}
                              onChange={(ev) => onToggle(e.id, ev.target.checked)}
                              className="h-4 w-4 cursor-pointer accent-primary"
                            />
                          </td>
                        )}
                        <td className="px-5 py-2 font-mono font-semibold text-primary">{e.id}</td>
                        <td className="px-5 py-2" dir="auto">
                          {pickEmployeeName(e, i18n.language)}
                          {coverNote && (
                            <p className="mt-1">
                              <Link
                                to={`${DUTY_COVER_SERVICE_PATH}?cover=${coverNote.coverId}`}
                                dir="auto"
                                className="inline-flex items-center gap-1 break-words text-xs font-medium text-primary-text underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <span>{coverNote.text}</span>
                                <ArrowRight className="size-3 shrink-0 rtl:rotate-180" strokeWidth={2} aria-hidden />
                              </Link>
                            </p>
                          )}
                        </td>
                        <td className="px-5 py-2 text-[0.92em] text-muted-foreground" dir="auto">
                          {detail(e)}
                        </td>
                        {byPosition && (
                          <td className="px-5 py-2 text-[0.92em] text-muted-foreground"><bdi>{e.works_with ?? OFFICE_UNIT}</bdi></td>
                        )}
                        {!departed && (
                          <td className="px-5 py-2">
                            <button
                              type="button"
                              onClick={() => onAssign(e)}
                              aria-label={t('dutyLocations.assign.edit')}
                              title={t('dutyLocations.assign.edit')}
                              className="rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-surface-tinted hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 group-hover:opacity-100 pointer-coarse:inline-flex pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] pointer-coarse:items-center pointer-coarse:justify-center pointer-coarse:opacity-100"
                            >
                              <Pencil className="h-3.5 w-3.5" aria-hidden />
                            </button>
                          </td>
                        )}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            )}
          </div>
        )
      })}
    </div>
  )
}
