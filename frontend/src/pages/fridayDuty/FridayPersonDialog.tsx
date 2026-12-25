import { useId, useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import type { FridayEdit, FridayPerson, FridayWeek } from '@/lib/fridayDutyApi'
import { canSetWorking, employeeName, employeePosition } from './fridayRosterModel'
import { RosterAttendance } from './RosterAttendance'
import { RosterDialogBody, rosterFieldClass, RosterSelect } from './FridayRosterScaffold'
import { useRosterFormats } from './useRosterFormats'

type Duty = 'auto' | 'on' | 'off' | 'cover' | 'penalty' | 'unspecified'

function dutyOf({ working, reason }: FridayEdit, otherGroup: boolean, came: boolean): Duty {
  if (working === false) return 'off'
  if (!otherGroup) return working ? 'on' : 'auto'
  if (working || came) return reason ?? (came ? 'unspecified' : 'cover')
  return 'off'
}

/** Everything the roster leaves out: why the person was on duty, minutes, group and one-off changes. */
export function FridayPersonDialog({ row, week, editable, adding, onApply, onChangeGroup, onClose, onDirty, returnFocusRef }: {
  row: FridayPerson
  week: FridayWeek
  editable: boolean
  /** Opened from "Add to duty": start on cover, the usual reason. */
  adding: boolean
  onApply: (edit: FridayEdit) => void
  onChangeGroup?: () => void
  onClose: () => void
  onDirty: (dirty: boolean) => void
  returnFocusRef: React.RefObject<HTMLElement | null>
}) {
  const { t, i18n } = useTranslation()
  const { number } = useRosterFormats()
  const ar = i18n.language.startsWith('ar')
  const formId = useId()
  const otherGroup = row.group !== week.group
  const came = !!row.on_record
  const saved = dutyOf(row.edit, otherGroup, came)
  const [duty, setDuty] = useState<Duty>(adding ? 'cover' : saved)
  const [branch, setBranch] = useState(row.edit.branch ?? '')
  const [post, setPost] = useState(row.edit.post ?? '')
  const canWork = canSetWorking(row)
  const live = JSON.stringify([saved, row.status, row.edit])
  const [opened, setOpened] = useState({ live, saved, edit: row.edit })
  const dirty = duty !== opened.saved || branch !== (opened.edit.branch ?? '') || post !== (opened.edit.post ?? '')
  // A refetch may change this person: follow it until something is typed, then ask for a reload.
  const outdated = opened.live !== live
  if (outdated && !dirty) {
    setOpened({ live, saved, edit: row.edit })
    setDuty(saved)
    setBranch(row.edit.branch ?? '')
    setPost(row.edit.post ?? '')
  }
  const blocked = dirty && (outdated || !editable)
  const showForm = editable || dirty
  // Register the guard before Back can follow a paste in the same frame.
  useLayoutEffect(() => {
    onDirty(dirty)
    return () => onDirty(false)
  }, [dirty, onDirty])
  const options: Duty[] = !otherGroup ? ['auto', 'off'] : came ? ['unspecified', 'cover', 'penalty', 'off'] : ['cover', 'penalty', 'off']
  const position = employeePosition(row, ar)
  const conflict = row.changes.includes('assignment') && row.status === 'off'
  return (
    <RosterDialogBody
      title={employeeName(row, ar)}
      description={position || t(editable ? 'fridayDuty.weekOnly' : 'fridayDuty.dutyThisWeek')}
      returnFocusRef={returnFocusRef}
      footer={showForm ? <>
        <Button variant="outline" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="submit" form={formId} disabled={!dirty || blocked}>{t('fridayDuty.apply')}</Button>
      </> : undefined}
    >
      <form id={formId} className="grid gap-4 text-sm" onSubmit={(event) => {
        event.preventDefault()
        if (blocked) return
        onApply({
          employee_id: row.employee_id,
          working: duty === saved ? row.edit.working : duty === 'off' ? false : duty === 'auto' || came ? null : true,
          reason: duty === saved ? row.edit.reason : duty === 'cover' || duty === 'penalty' ? duty : null,
          branch: branch.trim() || null,
          post: post.trim() || null,
        })
      }}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <bdi dir="ltr" className="font-semibold tabular-nums">{row.employee_id}</bdi>
          <span>{row.group ? t('fridayDuty.group', { group: row.group }) : t('fridayDuty.status.unassigned')}</span>
          {onChangeGroup && <Button variant="link" size="sm" className="ms-auto px-0 text-primary-text" disabled={dirty} onClick={onChangeGroup}>{t('fridayDuty.changeGroup')}</Button>}
        </div>
        {blocked && <p role="alert" className="text-destructive-text">{t(editable ? 'fridayDuty.errors.groupsStale' : 'fridayDuty.errors.stale')}</p>}
        {row.attendance && <div className="rounded-md border bg-surface-raised px-3 py-2">
          <RosterAttendance row={row} recorded={week.state === 'final'} detailed />
        </div>}
        {!canWork ? <p className="text-muted-foreground">{t(`fridayDuty.status.${conflict ? 'conflict' : row.status}`)}</p>
          : showForm ? <RosterSelect label={t(otherGroup ? 'fridayDuty.reasonLabel' : 'fridayDuty.dutyThisWeek')}
              value={duty === 'on' ? 'auto' : duty} onChange={setDuty}
              options={options.map((value) => ({ value, label: t(`fridayDuty.duty.${value}`) }))} />
            : <dl>
                <dt className="text-muted-foreground">{t('fridayDuty.reasonLabel')}</dt>
                <dd className="font-semibold">{t(`fridayDuty.duty.${saved === 'on' ? 'auto' : saved}`)}</dd>
              </dl>}
        {showForm && !week.recording && <>
          <label className="grid gap-1 font-medium">
            {t('fridayDuty.weekBranch')}
            <input className={rosterFieldClass} dir="auto" maxLength={128} value={branch} onChange={(event) => setBranch(event.target.value)} />
            <span className="font-normal text-muted-foreground">{t('fridayDuty.branchDefault')}{' '}<bdi>{row.group_branch || row.department || '—'}</bdi></span>
          </label>
          <label className="grid gap-1 font-medium">
            {t('fridayDuty.weekPost')}
            <input className={rosterFieldClass} dir="auto" maxLength={128} value={post} onChange={(event) => setPost(event.target.value)} />
            <span className="font-normal text-muted-foreground">{t('fridayDuty.postDefault')}{' '}<bdi>{row.duty_post || '—'}</bdi></span>
          </label>
        </>}
        <p className="text-muted-foreground">{t('fridayDuty.recent', { total: number.format(row.recent_count) })}</p>
      </form>
    </RosterDialogBody>
  )
}
