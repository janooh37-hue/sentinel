import { useId, useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogRoot } from '@/components/ui/dialog'
import { ApiError } from '@/lib/api'
import { fridayAccessLost, fridayDutyApi, type FridayMemberWrite, type FridayPerson, type FridayWeek } from '@/lib/fridayDutyApi'
import { employeeName, matchesEmployee, matchPastedMembers, rosterSearchTerms } from './fridayRosterModel'
import { RosterDialogBody, RosterError, rosterFieldClass, RosterSelect } from './FridayRosterScaffold'
import { useRosterFormats } from './useRosterFormats'

function GroupSelect({ label, name, group, disabled, onChange }: {
  label: string
  name?: string
  group: FridayMemberWrite['group']
  disabled: boolean
  onChange: (group: FridayMemberWrite['group']) => void
}) {
  const { t } = useTranslation()
  return <RosterSelect label={label} name={name} value={group ?? 'none'} disabled={disabled}
    onChange={(value) => onChange(value === 'none' ? null : value)}
    options={[
      { value: 'none', label: t('fridayDuty.status.unassigned') },
      { value: 'A', label: t('fridayDuty.group', { group: 'A' }) },
      { value: 'B', label: t('fridayDuty.group', { group: 'B' }) },
    ]} />
}

export function FridayGroupsDialog({ week, employeeId, onSaved, onClose, onDirty, returnFocusRef }: {
  week: FridayWeek
  employeeId?: string
  onSaved: (week: FridayWeek) => Promise<void>
  onClose: (refresh: boolean) => void
  onDirty: () => void
  returnFocusRef: React.RefObject<HTMLElement | null>
}) {
  const { t, i18n } = useTranslation()
  const { number, date } = useRosterFormats()
  const groupName = (group: FridayMemberWrite['group']) => group ? t('fridayDuty.group', { group }) : t('fridayDuty.status.unassigned')
  const ar = i18n.language.startsWith('ar')
  const roster = useId()
  const [origin] = useState(week)
  const employee = employeeId ? origin.rows.find((row) => row.employee_id === employeeId) : undefined
  const [members, setMembers] = useState<FridayMemberWrite[]>(() => origin.rows.map((row) => ({
    employee_id: row.employee_id, group: row.group, branch: row.group_branch,
  })))
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState('')
  const [paste, setPaste] = useState('')
  const [bulkGroup, setBulkGroup] = useState<FridayMemberWrite['group']>('A')
  const [dirty, setDirty] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [pasteResult, setPasteResult] = useState<{ count: number; unknown: string[] } | null>(null)
  const save = useMutation({
    mutationFn: () => fridayDutyApi.groups(origin.day, {
      token: origin.token,
      members: members.map((member) => ({ ...member, branch: member.group ? member.branch?.trim() || null : null })),
    }),
    onSuccess: onSaved,
  })
  const visible = useMemo(() => {
    if (employee || !query) return origin.rows
    const terms = rosterSearchTerms(query)
    return origin.rows.filter((row) => matchesEmployee(row, terms))
  }, [employee, query, origin.rows])
  const accessLost = fridayAccessLost(save.error)
  const stale = week.token !== origin.token || (save.error instanceof ApiError && save.error.code === 'FRIDAY_STALE')
  const byId = useMemo(() => new Map(members.map((member) => [member.employee_id, member])), [members])
  const totals = useMemo(() => {
    const counts = { A: 0, B: 0, unassigned: 0 }
    for (const member of members) counts[member.group ?? 'unassigned']++
    return counts
  }, [members])

  function changeMembers(ids: Set<string>, patch: Partial<Pick<FridayMemberWrite, 'group' | 'branch'>>) {
    if (!ids.size) return
    setMembers((current) => current.map((member) => ids.has(member.employee_id) ? { ...member, ...patch } : member))
    setDirty(true)
    onDirty()
    save.reset()
  }

  function requestClose() {
    if (save.isPending) return
    if (changed) setDiscard(true)
    else onClose(stale || accessLost)
  }

  function memberFields(row: FridayPerson, name: string) {
    const member = byId.get(row.employee_id)!
    return <>
      <GroupSelect label={t('fridayDuty.rotationGroup')} name={t('fridayDuty.groupFor', { name })} group={member.group}
        disabled={save.isPending || (!!employee && stale)} onChange={(group) => changeMembers(new Set([row.employee_id]), { group })} />
      <label className="grid min-w-0 gap-1 text-sm font-medium">
        {t('fridayDuty.groupBranch')}
        <input aria-label={t('fridayDuty.branchFor', { name })} className={rosterFieldClass} dir="auto" maxLength={128}
          disabled={!!employee && !member.group} placeholder={row.department || '—'} value={member.branch ?? ''} onChange={(event) => {
            changeMembers(new Set([row.employee_id]), { branch: event.target.value })
          }} />
      </label>
    </>
  }

  const allVisibleSelected = !employee && visible.length > 0 && visible.every((row) => selected.has(row.employee_id))
  const selectedMember = employee && byId.get(employee.employee_id)!
  const changed = employee && selectedMember
    ? employee.group !== selectedMember.group || (!!selectedMember.group && (selectedMember.branch?.trim() || null) !== employee.group_branch)
    : dirty
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) requestClose() }}>
      <RosterDialogBody wide={!employee}
        title={employee ? t('fridayDuty.groupFor', { name: employeeName(employee, ar) }) : t('fridayDuty.groupsTitle')}
        description={t(employee ? 'fridayDuty.assignmentHelp' : 'fridayDuty.groupsHelp')} returnFocusRef={returnFocusRef}
        footer={discard ? <>
          <Button variant="outline" onClick={() => setDiscard(false)}>{t('fridayDuty.keepEditing')}</Button>
          <Button variant="destructive" onClick={() => onClose(stale || accessLost)}>{t('fridayDuty.discard')}</Button>
        </> : <>
          <Button variant="outline" onClick={requestClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          {!accessLost && <Button disabled={!changed || save.isPending || stale} onClick={() => save.mutate()}>{t(employee ? 'common.save' : 'fridayDuty.saveGroups')}</Button>}
        </>}
      >
        {discard ? <p role="alert" className="text-sm">{t('fridayDuty.discardGroups')}</p> : accessLost ? <RosterError error={save.error} /> : <div className="grid gap-4" aria-busy={save.isPending}>
          {employee ? (
            <fieldset disabled={save.isPending || stale} className="grid min-w-0 gap-4">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
                <bdi dir="ltr" className="font-semibold text-foreground">{employee.employee_id}</bdi>
                <bdi className="wrap-anywhere">{employee.duty_post}</bdi>
                <span className="ms-auto flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
                  <span>{t('fridayDuty.group', { group: 'A' })} <bdi className="font-semibold">{number.format(totals.A)}</bdi></span>
                  <span>{t('fridayDuty.group', { group: 'B' })} <bdi className="font-semibold">{number.format(totals.B)}</bdi></span>
                </span>
              </div>
              {memberFields(employee, employeeName(employee, ar))}
              <p className="text-sm text-muted-foreground">{t('fridayDuty.groupStarts', { date: date.format(new Date(origin.day)) })}</p>
              <section aria-label={t('fridayDuty.groupHistory')} className="border-t pt-3 text-sm">
                <h3 className="font-semibold">{t('fridayDuty.groupHistory')}</h3>
                {employee.group_history?.length ? <ul className="mt-1 divide-y">
                  {employee.group_history.map((move) => (
                    <li key={`${move.day}:${move.to_group}`} className="py-2">
                      <p className="font-medium">{t('fridayDuty.groupMove', { from: groupName(move.from_group), to: groupName(move.to_group) })}</p>
                      <p className="wrap-anywhere text-muted-foreground"><time dateTime={move.day}>{date.format(new Date(move.day))}</time>{' · '}<bdi>{move.saved_by}</bdi></p>
                    </li>
                  ))}
                </ul> : <p className="mt-1 text-muted-foreground">{t('fridayDuty.noGroupMoves')}</p>}
              </section>
            </fieldset>
          ) : <>
          <div className="flex flex-wrap gap-x-5 gap-y-1 border-b pb-3 text-sm tabular-nums">
            <span>{t('fridayDuty.group', { group: 'A' })} <strong>{number.format(totals.A)}</strong></span>
            <span>{t('fridayDuty.group', { group: 'B' })} <strong>{number.format(totals.B)}</strong></span>
            <span>{t('fridayDuty.status.unassigned')} <strong>{number.format(totals.unassigned)}</strong></span>
          </div>
          <p className="text-sm text-muted-foreground">{t('fridayDuty.groupStarts', { date: date.format(new Date(origin.day)) })}</p>
          <fieldset disabled={save.isPending} className="grid min-w-0 gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <GroupSelect label={t('fridayDuty.assignTo')} group={bulkGroup} disabled={save.isPending} onChange={setBulkGroup} />
              <label className="grid min-w-0 gap-1 text-sm font-medium">
                {t('fridayDuty.pasteIds')}
                <textarea className={rosterFieldClass} rows={2} dir="ltr" value={paste} onChange={(event) => setPaste(event.target.value)} />
              </label>
              <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                <Button variant="outline" disabled={!selected.size} onClick={() => {
                  changeMembers(selected, { group: bulkGroup })
                  setSelected(new Set())
                }}>{t('fridayDuty.assignSelected', { total: number.format(selected.size) })}</Button>
                <Button variant="outline" disabled={!paste.trim()} onClick={() => {
                  const { ids, unknown } = matchPastedMembers(paste, members)
                  changeMembers(ids, { group: bulkGroup })
                  setPasteResult({ count: ids.size, unknown })
                }}>{t('fridayDuty.assignPasted')}</Button>
              </div>
              {pasteResult && <div role="status" className="min-w-0 wrap-anywhere text-sm text-muted-foreground sm:col-span-2">
                <p>{t('fridayDuty.pasteMatched', { total: number.format(pasteResult.count) })}</p>
                {pasteResult.unknown.length > 0 && <p>{t('fridayDuty.pasteUnknown')}{' '}<bdi dir="ltr">{pasteResult.unknown.join(', ')}</bdi></p>}
              </div>}
            </div>
            <div className="grid gap-2">
              <label className="grid gap-1 text-sm font-medium">
                {t('fridayDuty.searchPeople')}
                <input className={rosterFieldClass} type="search" value={query} onChange={(event) => setQuery(event.target.value)} />
              </label>
              <Button variant="ghost" className="justify-self-start" size="sm" aria-controls={roster} disabled={!visible.length} onClick={() => {
                const next = new Set(selected)
                for (const row of visible) {
                  if (allVisibleSelected) next.delete(row.employee_id)
                  else next.add(row.employee_id)
                }
                setSelected(next)
              }}>{t(allVisibleSelected ? 'fridayDuty.clearVisible' : 'fridayDuty.selectVisible')}</Button>
            </div>
            <ul id={roster} className="divide-y border-y">
              {visible.map((row) => {
                const name = employeeName(row, ar)
                return (
                  <li key={row.employee_id} className="grid min-w-0 gap-2 py-2 text-sm sm:grid-cols-[minmax(0,1.25fr)_minmax(0,0.75fr)_minmax(0,1fr)] sm:items-end">
                    <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 wrap-anywhere">
                      <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={selected.has(row.employee_id)} onChange={(event) => {
                        const next = new Set(selected)
                        if (event.target.checked) next.add(row.employee_id)
                        else next.delete(row.employee_id)
                        setSelected(next)
                      }} />
                      <span><bdi>{name}</bdi>{' '}<bdi dir="ltr" className="text-xs text-muted-foreground">{row.employee_id}</bdi></span>
                    </label>
                    {memberFields(row, name)}
                  </li>
                )
              })}
            </ul>
            {!visible.length && <p className="text-sm text-muted-foreground">{t(origin.rows.length ? 'fridayDuty.noMatches' : 'fridayDuty.noPeople')}</p>}
          </fieldset>
          </>}
          {stale ? <p role="alert" className="text-sm text-destructive-text">{t('fridayDuty.errors.groupsStale')}</p>
            : save.error && <RosterError error={save.error} />}
        </div>}
      </RosterDialogBody>
    </DialogRoot>
  )
}
