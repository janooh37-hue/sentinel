import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import type { TimesheetRow } from '@/lib/api'

import { DesignationDialog } from './DesignationDialog'
import { PHONE_BUTTON, PHONE_FIELD } from './timesheetPhoneModel'
import { TimesheetRosterEditor, type TimesheetRosterEditorProps } from './TimesheetRosterEditor'
import type { RosterDraft } from './rosterDraft'

export interface PhoneRosterProps {
  editor: TimesheetRosterEditorProps
  draft: RosterDraft
  rows: readonly TimesheetRow[]
}

export function TimesheetPhoneRoster({ editor, draft, rows }: PhoneRosterProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const id = useId()
  const [personId, setPersonId] = useState('')
  const [designationId, setDesignationId] = useState('')
  const person = rows.find((row) => row.employee_id === personId)
  const designation = editor.designations.find((item) => String(item.id) === designationId)
  const arrivals = editor.crossStaged.length > 0 ? new Set(editor.crossStaged.map((row) => row.employee_id)) : null
  const stagedHere = draft.size > 0 ? rows.filter((row) => draft.has(row.employee_id) && !arrivals?.has(row.employee_id)) : []
  const printedDesignation = person ? (ar ? person.designation_ar ?? person.designation_en : person.designation_en) : null
  const unchanged = person?.designation_id === designation?.id

  return (
    <div className="grid min-w-0 gap-4">
      <div className="ts-phone-shared rounded-xl border border-border bg-surface">
        <TimesheetRosterEditor {...editor} phone />
      </div>
      {rows.length > 0 && (
        <section aria-labelledby={`${id}-move`} className="grid min-w-0 gap-3 rounded-xl border border-border bg-surface p-3">
          <h2 id={`${id}-move`} className="text-[0.95em] font-semibold">{t('timesheet.phone.moveEmployee')}</h2>
          <form onSubmit={(event) => {
            event.preventDefault()
            if (person && designation && !unchanged && !editor.pending) editor.onStage(person.employee_id, designation.id)
          }} className="grid min-w-0 gap-2.5">
            <div className="grid min-w-0 gap-1">
              <label htmlFor={`${id}-employee`} className="text-[0.85em] font-semibold">{t('timesheet.rosterEdit.cross.employee')}</label>
              <select id={`${id}-employee`} value={person?.employee_id ?? ''} onChange={(event) => setPersonId(event.target.value)} disabled={editor.pending} className={PHONE_FIELD}>
                <option value="">{t('timesheet.rosterEdit.cross.choose')}</option>
                {rows.map((row) => <option key={row.employee_id} value={row.employee_id} dir="ltr">{`${row.employee_id} — ${row.name_en}`}</option>)}
              </select>
            </div>
            {person && (
              <p className="min-w-0 text-[0.85em] text-muted-foreground [overflow-wrap:anywhere]">
                <bdi>{person.name_en}</bdi>{printedDesignation && <> · <bdi>{printedDesignation}</bdi></>}
              </p>
            )}
            <div className="grid min-w-0 gap-1">
              <label htmlFor={`${id}-target`} className="text-[0.85em] font-semibold">{t('timesheet.rosterEdit.targets')}</label>
              <select id={`${id}-target`} value={designation?.id ?? ''} onChange={(event) => setDesignationId(event.target.value)} disabled={editor.pending} className={PHONE_FIELD}>
                <option value="">{t('timesheet.rosterEdit.cross.choose')}</option>
                {editor.designations.map((item) => <option key={item.id} value={item.id}>{ar ? item.name_ar : item.name_en}</option>)}
              </select>
            </div>
            <Button type="submit" variant="secondary" disabled={!person || !designation || unchanged || editor.pending} className={PHONE_BUTTON}>
              {t('timesheet.rosterEdit.cross.stage')}
            </Button>
          </form>
          {stagedHere.length > 0 && (
            <ul className="grid gap-2 border-t border-hairline pt-2">
              {stagedHere.map((row) => (
                <li key={row.employee_id} className="flex min-w-0 flex-wrap items-center justify-between gap-1 text-[0.85em] [overflow-wrap:anywhere]">
                  <span><bdi dir="ltr">{row.employee_id}</bdi> · <bdi>{row.name_en}</bdi></span>
                  <Button type="button" variant="ghost" disabled={editor.pending} aria-label={t('timesheet.phone.unstageEmployee', { id: row.employee_id })} className={PHONE_BUTTON} onClick={(event) => {
                    event.currentTarget.closest('section')?.querySelector('select')?.focus()
                    editor.onUnstage(row.employee_id)
                  }}>
                    {t('timesheet.phone.unstage')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <details className="min-w-0 rounded-xl border border-border bg-surface px-3">
        <summary className="min-h-[44px] cursor-pointer content-center py-2 text-[0.9em] font-semibold">
          {t('timesheet.phone.manageDesignations')}
        </summary>
        <ul className="divide-y divide-hairline">
          {editor.designations.map((item) => {
            const name = ar ? item.name_ar : item.name_en
            return (
              <li key={item.id} className="flex min-w-0 flex-wrap items-center justify-between gap-1 py-1 text-[0.85em] [overflow-wrap:anywhere]">
                <bdi>{name}</bdi>
                <DesignationDialog sheet={editor.sheet} designation={item} phone>
                  <Button type="button" variant="ghost" disabled={editor.pending} className={PHONE_BUTTON} aria-label={t('timesheet.rosterEdit.rename', { name })}>
                    {t('common.edit')}
                  </Button>
                </DesignationDialog>
              </li>
            )
          })}
        </ul>
      </details>
    </div>
  )
}
