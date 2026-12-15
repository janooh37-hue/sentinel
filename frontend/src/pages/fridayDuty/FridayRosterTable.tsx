import { useId, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, Pencil, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogRoot } from '@/components/ui/dialog'
import type { FridayEdit, FridayPerson, FridayWeek } from '@/lib/fridayDutyApi'
import { cn } from '@/lib/utils'
import { canSetWorking, employeeName, employeePosition, matchesEmployee, rosterSearchTerms } from './fridayRosterModel'
import { RosterDialogBody, rosterButtonClass, rosterFieldClass } from './FridayRosterScaffold'
import { useRosterFormats } from './useRosterFormats'

const filters = ['all', 'work', 'off', 'exceptions'] as const

const statusStyle: Record<FridayPerson['status'], string> = {
  work: 'bg-primary-soft text-primary-on-soft',
  off: 'bg-surface-tinted text-foreground',
  annual: 'bg-surface-tinted text-foreground',
  leave: 'bg-surface-tinted text-foreground',
  rest: 'bg-surface-tinted text-foreground',
  unassigned: 'text-muted-foreground',
}

function WeeklyDetails({ row, onApply, onClose, returnFocusRef }: {
  row: FridayPerson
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

export function FridayRosterTable({ week, rows, editable, onEdit, onMove }: {
  week: FridayWeek
  rows: readonly FridayPerson[]
  editable: boolean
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
  const [filter, setFilter] = useState<(typeof filters)[number]>(() =>
    rows.some((row) => row.status === 'work') ? 'work' : 'all',
  )
  const [reorder, setReorder] = useState(false)
  const [openRowId, setOpenRowId] = useState<string | null>(null)
  const [announcement, setAnnouncement] = useState('')
  const groups = useMemo(() => {
    const branches = new Map<string, FridayPerson[]>()
    const terms = rosterSearchTerms(query)
    for (const row of rows) {
      const flexible = canSetWorking(row)
      if (filter === 'exceptions' ? flexible : filter !== 'all' && (!flexible || filter !== row.status)) continue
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
  return (
    <section aria-labelledby={heading} className="min-w-0 overflow-hidden rounded-lg border bg-surface">
      <header className="grid gap-3 border-b px-3 py-3 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 ref={titleRef} id={heading} tabIndex={-1} className="text-base font-semibold">{t('fridayDuty.roster')}</h2>
          <label className="relative w-full min-w-0 sm:max-w-72">
            <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input
              className={cn(rosterFieldClass, 'ps-9')}
              type="search" value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder={t('fridayDuty.searchPeople')} aria-label={t('fridayDuty.searchPeople')}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {filters.map((value) => (
            <Button key={value} size="sm" variant={filter === value ? 'secondary' : 'ghost'}
              className={rosterButtonClass} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {t(`fridayDuty.filters.${value}`)}
            </Button>
          ))}
          {editable && rows.length > 1 && <Button variant={reorder ? 'secondary' : 'ghost'} size="sm"
            className={cn(rosterButtonClass, 'sm:ms-auto')} aria-pressed={reorder} onClick={() => setReorder(!reorder)}>
            <ArrowUpDown className="size-4 shrink-0" aria-hidden /> {t('fridayDuty.reorder')}
          </Button>}
        </div>
      </header>
      <p role="status" className="sr-only">{announcement}</p>
      {groups.size ? (
        <div className="divide-y">
          {[...groups].map(([branch, people]) => (
            <section key={branch} aria-label={branch || t('fridayDuty.noBranch')}>
              <h3 className="flex items-baseline justify-between gap-2 bg-surface-tinted px-3 py-2 text-sm font-semibold sm:px-5">
                <bdi className="min-w-0 wrap-anywhere">{branch || t('fridayDuty.noBranch')}</bdi>
                <span className="tabular-nums font-normal text-muted-foreground">{number.format(people.length)}</span>
              </h3>
              <ul className="divide-y">
                {people.map((row, index) => {
                  const name = employeeName(row, ar)
                  const position = employeePosition(row, ar)
                  const working = row.status === 'work'
                  const addCover = !working && row.group !== week.group
                  const changed = row.edit.working != null || !!row.edit.branch || !!row.edit.post
                  const flags = changed && !row.changes.includes('override') ? [...row.changes, 'override' as const] : row.changes
                  const conflict = row.status === 'off' && flags.includes('assignment')
                  return (
                    <li key={row.employee_id} className="grid min-w-0 gap-x-4 gap-y-2 px-3 py-3 text-sm sm:px-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(10rem,auto)] lg:items-start">
                      <div className="min-w-0 wrap-anywhere">
                        <p className="font-semibold"><bdi>{name}</bdi></p>
                        <p className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                          <bdi dir="ltr" className="tabular-nums">{row.employee_id}</bdi>
                          {row.group && <span>{t('fridayDuty.group', { group: row.group })}</span>}
                          {position && <bdi>{position}</bdi>}
                        </p>
                      </div>
                      <div className="min-w-0 wrap-anywhere">
                        <span className={cn('inline-block rounded-md px-2 py-0.5 font-medium', statusStyle[row.status])}>{t(`fridayDuty.status.${conflict ? 'conflict' : row.status}`)}</span>
                        <p className="mt-1 text-xs text-muted-foreground">{t('fridayDuty.postLabel')}{' '}<bdi>{row.post || '—'}</bdi></p>
                        {row.cover && <p className="mt-1 text-xs font-medium text-primary-text">{t(week.state === 'final' ? 'fridayDuty.coverIssued' : 'fridayDuty.coverPending')}</p>}
                      </div>
                      <div className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
                        <p>{t('fridayDuty.recent', { total: number.format(row.recent_count) })}</p>
                        <p className="mt-1 font-medium text-foreground">
                          {flags.filter((flag) => !conflict || flag !== 'assignment')
                            .map((flag) => t(`fridayDuty.changes.${flag}`)).join(t('fridayDuty.flagSeparator'))}
                        </p>
                      </div>
                      {editable && (
                        <div className="flex flex-wrap gap-1 lg:justify-end">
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
