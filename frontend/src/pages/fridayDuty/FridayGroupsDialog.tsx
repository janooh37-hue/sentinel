import { useId, useMemo, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogRoot } from '@/components/ui/dialog'
import { ApiError } from '@/lib/api'
import { fridayAccessLost, fridayDutyApi, type FridayMemberWrite, type FridayWeek } from '@/lib/fridayDutyApi'
import { employeeName, matchesEmployee, matchPastedMembers, rosterSearchTerms } from './fridayRosterModel'
import { RosterDialogBody, RosterError, rosterFieldClass } from './FridayRosterScaffold'
import { useRosterFormats } from './useRosterFormats'

function GroupOptions() {
  const { t } = useTranslation()
  return <>
    <option value="">{t('fridayDuty.status.unassigned')}</option>
    <option value="A">{t('fridayDuty.group', { group: 'A' })}</option>
    <option value="B">{t('fridayDuty.group', { group: 'B' })}</option>
  </>
}

export function FridayGroupsDialog({ week, onSaved, onClose, onDirty, returnFocusRef }: {
  week: FridayWeek
  onSaved: (week: FridayWeek) => Promise<void>
  onClose: (refresh: boolean) => void
  onDirty: () => void
  returnFocusRef: React.RefObject<HTMLElement | null>
}) {
  const { t, i18n } = useTranslation()
  const { number } = useRosterFormats()
  const ar = i18n.language.startsWith('ar')
  const roster = useId()
  const [origin] = useState(week)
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
      members: members.map((member) => ({ ...member, branch: member.branch?.trim() || null })),
    }),
    onSuccess: onSaved,
  })
  const visible = useMemo(() => {
    const terms = rosterSearchTerms(query)
    return origin.rows.filter((row) => matchesEmployee(row, terms))
  }, [query, origin.rows])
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
    if (dirty) setDiscard(true)
    else onClose(stale || accessLost)
  }

  const allVisibleSelected = visible.length > 0 && visible.every((row) => selected.has(row.employee_id))
  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) requestClose() }}>
      <RosterDialogBody wide title={t('fridayDuty.groupsTitle')} description={t('fridayDuty.groupsHelp')} returnFocusRef={returnFocusRef}
        footer={discard ? <>
          <Button variant="outline" onClick={() => setDiscard(false)}>{t('fridayDuty.keepEditing')}</Button>
          <Button variant="destructive" onClick={() => onClose(stale || accessLost)}>{t('fridayDuty.discard')}</Button>
        </> : <>
          <Button variant="outline" onClick={requestClose} disabled={save.isPending}>{t('common.cancel')}</Button>
          {!accessLost && <Button disabled={!dirty || save.isPending || stale} onClick={() => save.mutate()}>{t('fridayDuty.saveGroups')}</Button>}
        </>}
      >
        {discard ? <p role="alert" className="text-sm">{t('fridayDuty.discardGroups')}</p> : accessLost ? <RosterError error={save.error} /> : <div className="grid gap-4" aria-busy={save.isPending}>
          <div className="flex flex-wrap gap-x-5 gap-y-1 border-b pb-3 text-sm tabular-nums">
            <span>{t('fridayDuty.group', { group: 'A' })} <strong>{number.format(totals.A)}</strong></span>
            <span>{t('fridayDuty.group', { group: 'B' })} <strong>{number.format(totals.B)}</strong></span>
            <span>{t('fridayDuty.status.unassigned')} <strong>{number.format(totals.unassigned)}</strong></span>
          </div>
          <fieldset disabled={save.isPending} className="grid min-w-0 gap-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid min-w-0 gap-1 self-start text-sm font-medium">
                {t('fridayDuty.assignTo')}
                <select className={rosterFieldClass} value={bulkGroup ?? ''} onChange={(event) => {
                  setBulkGroup(event.target.value === 'A' || event.target.value === 'B' ? event.target.value : null)
                }}><GroupOptions /></select>
              </label>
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
                const member = byId.get(row.employee_id)!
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
                    <label className="grid min-w-0 gap-1 text-xs">
                      {t('fridayDuty.rotationGroup')}
                      <select aria-label={t('fridayDuty.groupFor', { name })} className={rosterFieldClass} value={member.group ?? ''} onChange={(event) => {
                        const value = event.target.value
                        changeMembers(new Set([row.employee_id]), { group: value === 'A' || value === 'B' ? value : null })
                      }}><GroupOptions /></select>
                    </label>
                    <label className="grid min-w-0 gap-1 text-xs">
                      {t('fridayDuty.groupBranch')}
                      <input aria-label={t('fridayDuty.branchFor', { name })} className={rosterFieldClass} dir="auto" maxLength={128}
                        placeholder={row.department || '—'} value={member.branch ?? ''} onChange={(event) => {
                          changeMembers(new Set([row.employee_id]), { branch: event.target.value })
                        }} />
                    </label>
                  </li>
                )
              })}
            </ul>
            {!visible.length && <p className="text-sm text-muted-foreground">{t(origin.rows.length ? 'fridayDuty.noMatches' : 'fridayDuty.noPeople')}</p>}
          </fieldset>
          {stale ? <p role="alert" className="text-sm text-destructive-text">{t('fridayDuty.errors.groupsStale')}</p>
            : save.error && <RosterError error={save.error} />}
        </div>}
      </RosterDialogBody>
    </DialogRoot>
  )
}
