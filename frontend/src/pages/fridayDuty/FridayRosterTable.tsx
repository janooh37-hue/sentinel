import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, Pencil, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogRoot } from '@/components/ui/dialog'
import type { FridayEdit, FridayPerson, FridayWeek } from '@/lib/fridayDutyApi'
import { cn } from '@/lib/utils'
import { canSetWorking, employeeName, employeePosition, matchesEmployee, rosterSearchTerms } from './fridayRosterModel'
import { RosterDialogBody, rosterButtonClass, rosterFieldClass } from './FridayRosterScaffold'
import { useRosterFormats } from './useRosterFormats'

const filters = ['work', 'off', 'exceptions', 'all'] as const
type RosterFilter = (typeof filters)[number]

function WeeklyDetails({ row, onApply, onClose, onDirty, returnFocusRef }: {
  row: FridayPerson
  onDirty: (dirty: boolean) => void
  onApply: (edit: FridayEdit) => void
  onClose: () => void
  returnFocusRef: React.RefObject<HTMLElement | null>
}) {
  const { t, i18n } = useTranslation()
  const [working, setWorking] = useState(row.edit.working ?? null)
  const [branch, setBranch] = useState(row.edit.branch ?? '')
  const [post, setPost] = useState(row.edit.post ?? '')
  const formId = useId()
  const canWork = canSetWorking(row)
  const dirty = working !== (row.edit.working ?? null) || branch !== (row.edit.branch ?? '') || post !== (row.edit.post ?? '')
  // Register the guard before Back can follow a paste in the same frame.
  useLayoutEffect(() => {
    onDirty(dirty)
    return () => onDirty(false)
  }, [dirty, onDirty])
  return (
    <RosterDialogBody
      title={t('fridayDuty.personTitle', { name: employeeName(row, i18n.language.startsWith('ar')) })}
      description={t('fridayDuty.weekOnly')}
      returnFocusRef={returnFocusRef}
      footer={<>
        <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" form={formId}>{t('fridayDuty.apply')}</Button>
      </>}
    >
      <form id={formId} className="grid gap-4" onSubmit={(event) => {
        event.preventDefault()
        onApply({ employee_id: row.employee_id, working, branch: branch.trim() || null, post: post.trim() || null })
      }}>
        {canWork && <label className="grid gap-1 text-sm font-medium">
          {t('fridayDuty.dutyThisWeek')}
          <select className={rosterFieldClass} value={working === null ? 'auto' : String(working)} onChange={(event) => {
            const value = event.target.value
            setWorking(value === 'auto' ? null : value === 'true')
          }}>
            <option value="auto">{t('fridayDuty.useRotation')}</option>
            <option value="true">{t('fridayDuty.status.work')}</option>
            <option value="false">{t('fridayDuty.status.off')}</option>
          </select>
        </label>}
        {!canWork && <p className="text-sm text-muted-foreground">{t(`fridayDuty.status.${row.changes.includes('assignment') && row.status === 'off' ? 'conflict' : row.status}`)}</p>}
        <label className="grid gap-1 text-sm font-medium">
          {t('fridayDuty.weekBranch')}
          <input className={rosterFieldClass} dir="auto" maxLength={128} value={branch} onChange={(event) => setBranch(event.target.value)} />
          <span className="font-normal text-muted-foreground">{t('fridayDuty.branchDefault')}{' '}<bdi>{row.group_branch || row.department || '—'}</bdi></span>
        </label>
        <label className="grid gap-1 text-sm font-medium">
          {t('fridayDuty.weekPost')}
          <input className={rosterFieldClass} dir="auto" maxLength={128} value={post} onChange={(event) => setPost(event.target.value)} />
          <span className="font-normal text-muted-foreground">{t('fridayDuty.postDefault')}{' '}<bdi>{row.duty_post || '—'}</bdi></span>
        </label>
      </form>
    </RosterDialogBody>
  )
}

export function FridayRosterTable({ week, rows, counts, editable, onWeeklyDirty, onAssign, onEdit, onMove }: {
  week: FridayWeek
  rows: readonly FridayPerson[]
  counts: Record<RosterFilter, number>
  editable: boolean
  onWeeklyDirty: (dirty: boolean) => void
  onAssign?: (employeeId: string, event: React.MouseEvent<HTMLButtonElement>) => void
  onEdit: (edit: FridayEdit) => void
  onMove: (employee: string, neighbor: string) => void
}) {
  const { t, i18n } = useTranslation()
  const { number } = useRosterFormats()
  const ar = i18n.language.startsWith('ar')
  const heading = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const rowOpener = useRef<HTMLElement>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<RosterFilter>(counts.work ? 'work' : 'all')
  const [reorder, setReorder] = useState(false)
  const [openRowId, setOpenRowId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const groups = useMemo(() => {
    const branches = new Map<string, FridayPerson[]>()
    const terms = rosterSearchTerms(query)
    for (const row of rows) {
      if (filter !== 'all' && filter !== (canSetWorking(row) ? row.status : 'exceptions')) continue
      if (!matchesEmployee(row, terms)) continue
      const group = branches.get(row.branch)
      if (group) group.push(row)
      else branches.set(row.branch, [row])
    }
    return branches
  }, [filter, query, rows])
  const selectedRow = editable && openRowId ? rows.find((row) => row.employee_id === openRowId) : undefined
  const move = (row: FridayPerson, neighbor: FridayPerson | undefined, up: boolean) => {
    if (!neighbor) return
    onMove(row.employee_id, neighbor.employee_id)
    setAnnouncement(t(up ? 'fridayDuty.movedUp' : 'fridayDuty.movedDown', { name: employeeName(row, ar) }))
  }
  const columns = cn('grid min-w-0 items-center gap-x-4 gap-y-2 px-3 sm:px-5',
    editable
      ? 'lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,0.7fr)_11rem]'
      : 'lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,0.7fr)]')
  return (
    <section aria-labelledby={heading} className="min-w-0 overflow-hidden rounded-lg border bg-surface">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b p-2 sm:px-4 sm:py-3">
        <h2 ref={titleRef} id={heading} tabIndex={-1} className="sr-only focus:not-sr-only">{t('fridayDuty.roster')}</h2>
        <div className="grid min-w-0 grow grid-cols-2 gap-2 sm:flex sm:flex-wrap" role="group" aria-labelledby={heading}>
          {filters.map((value) => (
            <Button key={value} variant="ghost" aria-pressed={filter === value} aria-label={t(`fridayDuty.filters.${value}`)}
              aria-describedby={`${heading}-${value}`} onClick={() => setFilter(value)}
              className={cn(rosterButtonClass, 'min-w-0 justify-between gap-2 px-2 wrap-anywhere sm:px-3',
                filter === value
                  ? 'bg-primary-soft font-semibold text-primary-on-soft inset-ring-1 inset-ring-primary-on-soft hover:bg-primary-soft hover:text-primary-on-soft'
                  : 'text-foreground')}>
              {t(`fridayDuty.filters.${value}`)}
              <span id={`${heading}-${value}`} className={cn('shrink-0 rounded px-1 py-0.5 text-base font-bold whitespace-nowrap tabular-nums sm:px-1.5',
                value === 'exceptions' && counts.exceptions > 0 && 'bg-warning-soft text-warning')}>
                {number.format(counts[value])}
              </span>
            </Button>
          ))}
        </div>
        <div className="flex min-w-0 grow items-center gap-2 sm:grow-0">
          <label className="relative min-w-0 grow sm:w-72">
            <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              className={cn(rosterFieldClass, 'ps-9 max-sm:text-base')}
              type="search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder={t('fridayDuty.searchPeople')} aria-label={t('fridayDuty.searchPeople')}
            />
          </label>
          {editable && rows.length > 1 && <Button variant={reorder ? 'secondary' : 'ghost'}
            className={cn(rosterButtonClass, 'shrink-0 px-2 text-foreground max-sm:min-w-11')} aria-pressed={reorder} onClick={() => setReorder(!reorder)}>
            <ArrowUpDown className="size-4 shrink-0" aria-hidden /><span className="max-sm:sr-only">{t('fridayDuty.reorder')}</span>
          </Button>}
        </div>
      </header>
      <p role="status" className="sr-only">{announcement}</p>
      {groups.size ? (
        <div className="divide-y">
          {[...groups].map(([branch, people]) => (
            <section key={branch} aria-label={branch || t('fridayDuty.noBranch')}>
              <div className={cn(columns, 'bg-surface-tinted py-2 text-sm font-medium text-primary-text')}>
                <h3 className="flex items-baseline gap-2 font-semibold">
                  <bdi className="min-w-0 wrap-anywhere">{branch || t('fridayDuty.noBranch')}</bdi>
                  <span className="tabular-nums">({number.format(people.length)})</span>
                </h3>
                <span aria-hidden className="max-lg:hidden">{t('fridayDuty.weekPost')}</span>
                <span aria-hidden className="max-lg:hidden">{t('fridayDuty.recentHeading')}</span>
              </div>
              <ul className="divide-y">
                {people.map((row, index) => {
                  const name = employeeName(row, ar)
                  const position = employeePosition(row, ar)
                  const working = row.status === 'work'
                  const addCover = !working && row.group !== week.group
                  const changed = row.edit.working != null || !!row.edit.branch || !!row.edit.post
                  const flags = changed && !row.changes.includes('override') ? [...row.changes, 'override' as const] : row.changes
                  const conflict = row.status === 'off' && flags.includes('assignment')
                  const assign = !reorder && onAssign
                  const showStatus = (filter === 'all' || filter === 'exceptions') && !(assign && row.status === 'unassigned')
                  const identity = <>
                    <span className={cn('block font-semibold max-lg:text-base', assign && 'text-primary-text underline decoration-current/40 underline-offset-4 group-hover:decoration-current')}><bdi>{name}</bdi></span>
                    <span className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-muted-foreground">
                      <bdi dir="ltr" className="text-xs tabular-nums">{row.employee_id}</bdi>
                      {row.group ? <span className="text-xs">{t('fridayDuty.group', { group: row.group })}</span>
                        : assign && <span className="rounded bg-warning-soft px-2 py-0.5 font-medium text-warning">{t('fridayDuty.status.unassigned')}</span>}
                      {position && <bdi>{position}</bdi>}
                    </span>
                  </>
                  const notes = flags.filter((flag) => !conflict || flag !== 'assignment')
                    .map((flag) => t(`fridayDuty.changes.${flag}`)).join(t('fridayDuty.flagSeparator'))
                  return (
                    <li key={row.employee_id} className={cn(columns, 'relative py-3 text-sm hover:bg-surface-raised focus-within:bg-surface-raised')}>
                      {assign ? (
                        <button type="button" aria-haspopup="dialog"
                          className={cn('group min-h-11 min-w-0 cursor-pointer rounded text-start wrap-anywhere', !row.group && 'after:absolute after:inset-0')}
                          onClick={(event) => assign(row.employee_id, event)}>
                          {identity}
                          <span className="sr-only">{t('fridayDuty.assignGroup')}</span>
                        </button>
                      ) : <div className="min-w-0 wrap-anywhere">{identity}</div>}
                      <div className="min-w-0 wrap-anywhere">
                        <p className="font-medium"><span className="text-muted-foreground lg:sr-only">{t('fridayDuty.postLabel')}{' '}</span><bdi>{row.post || '—'}</bdi></p>
                        {showStatus && <span className={cn('mt-1 inline-block rounded px-2 py-0.5 font-medium', !canSetWorking(row)
                          ? 'bg-warning-soft text-warning' : working ? 'bg-primary-soft text-primary-on-soft' : 'bg-surface-tinted')}>
                          {t(`fridayDuty.status.${conflict ? 'conflict' : row.status}`)}
                        </span>}
                        {row.cover && <p className="mt-1 font-semibold text-primary-on-soft">{t(week.state === 'final' ? 'fridayDuty.coverIssued' : 'fridayDuty.coverPending')}</p>}
                        {notes && <p className="mt-1 text-sm font-medium text-warning">{notes}</p>}
                      </div>
                      <div className={cn('tabular-nums text-muted-foreground', !row.recent_count && 'max-lg:sr-only')}>
                        <span aria-hidden className="max-lg:hidden">{number.format(row.recent_count)}</span>
                        <span className="lg:sr-only">{t('fridayDuty.recent', { total: number.format(row.recent_count) })}</span>
                      </div>
                      {editable && (
                        <div className="flex flex-wrap items-center gap-2 lg:justify-end [&>button]:relative">
                          {reorder ? (
                            <>
                              <Button variant="ghost" size="icon-sm" className="aria-disabled:opacity-50 max-sm:size-11" aria-label={t('fridayDuty.moveUp', { name })}
                                aria-disabled={index === 0} onClick={() => move(row, people[index - 1], true)}>
                                <ArrowUp className="size-4" aria-hidden />
                              </Button>
                              <Button variant="ghost" size="icon-sm" className="aria-disabled:opacity-50 max-sm:size-11" aria-label={t('fridayDuty.moveDown', { name })}
                                aria-disabled={index === people.length - 1} onClick={() => move(row, people[index + 1], false)}>
                                <ArrowDown className="size-4" aria-hidden />
                              </Button>
                            </>
                          ) : (
                            <>
                              {canSetWorking(row) && <Button variant="outline" size="sm" className={rosterButtonClass}
                                aria-label={t(working ? 'fridayDuty.takeOffPerson' : addCover ? 'fridayDuty.addCoverPerson' : 'fridayDuty.putOnPerson', { name })}
                                onClick={() => onEdit({ ...row.edit, working: !working })}>
                                {t(working ? 'fridayDuty.takeOff' : addCover ? 'fridayDuty.addCover' : 'fridayDuty.putOn')}
                              </Button>}
                              <Button variant="ghost" size="icon-sm" className="max-sm:size-11" aria-label={t('fridayDuty.editPerson', { name })}
                                onClick={(event) => { rowOpener.current = event.currentTarget; setOpenRowId(row.employee_id) }}>
                                <Pencil className="size-4" aria-hidden />
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      ) : (
        <p className="p-5 text-sm text-muted-foreground">{t(rows.length ? 'fridayDuty.noMatches' : 'fridayDuty.noPeople')}</p>
      )}
      {week.removed_ids.length > 0 && (
        <details className="border-t px-3 py-2 sm:px-5">
          <summary className="cursor-pointer rounded-md py-2 text-sm font-medium text-primary-text">{t('fridayDuty.removed', { total: number.format(week.removed_ids.length) })}</summary>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 pb-2 text-sm text-muted-foreground">
            {week.removed_ids.map((id) => <li key={id}><bdi dir="ltr">{id}</bdi></li>)}
          </ul>
        </details>
      )}
      <DialogRoot open={!!selectedRow} onOpenChange={(open) => { if (!open) setOpenRowId(null) }}>
        {selectedRow && <WeeklyDetails key={selectedRow.employee_id} row={selectedRow}
          onDirty={onWeeklyDirty}
          returnFocusRef={rowOpener}
          onClose={() => setOpenRowId(null)} onApply={(edit) => {
            if (filter !== 'all' || (edit.branch ?? null) !== (selectedRow.edit.branch ?? null)) rowOpener.current = titleRef.current
            onEdit(edit)
            setOpenRowId(null)
          }}
        />}
      </DialogRoot>
    </section>
  )
}
