import { useId, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogClose, DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import type { TimesheetRow } from '@/lib/api'

import { CODES, isCode, type Code } from './codes'
import type { FillCell } from './TimesheetGrid'
import {
  dateKey, FIRST_WORKBOOK_DATE, isDayEditable, isWorkbookDate, LAST_WORKBOOK_DATE, PHONE_BUTTON, PHONE_FIELD,
} from './timesheetPhoneModel'

const BUTTON_ROW = 'flex flex-wrap justify-end gap-2'

interface ModalProps {
  onClose: () => void
  returnFocusRef: RefObject<HTMLElement | null>
}

export function PhoneDatePicker({ date, onDate, onClose, returnFocusRef }: ModalProps & {
  date: Date
  onDate: (date: Date) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const [draft, setDraft] = useState(() => dateKey(date))
  const fieldId = useId()

  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="max-w-sm overflow-y-auto overscroll-contain" hideClose returnFocusRef={returnFocusRef} aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="text-[1em]">{t('timesheet.phone.chooseDate')}</DialogTitle>
        </DialogHeader>
        <form className="grid min-w-0 gap-3 p-4" onSubmit={(event) => {
          event.preventDefault()
          const [year, month, day] = draft.split('-').map(Number)
          const next = new Date(year, month - 1, day)
          if (!isWorkbookDate(next)) return
          onClose()
          onDate(next)
        }}>
          <div className="grid min-w-0 gap-1">
            <label htmlFor={fieldId} className="text-[0.85em] font-semibold">{t('timesheet.phone.date')}</label>
            <input
              id={fieldId}
              type="date"
              min={FIRST_WORKBOOK_DATE}
              max={LAST_WORKBOOK_DATE}
              required
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              className={`ts-phone-date ${PHONE_FIELD}`}
            />
          </div>
          <div className={BUTTON_ROW}>
            <DialogClose asChild><Button type="button" variant="secondary" className={PHONE_BUTTON}>{t('common.cancel')}</Button></DialogClose>
            <Button type="submit" disabled={!draft} className={PHONE_BUTTON}>{t('timesheet.phone.showDate')}</Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}

type CodeEditorProps = ModalProps & {
  row: TimesheetRow
  day: number
  daysInMonth: number
  range: boolean
  formatDay: (day: number) => string
  onSetCell: (employeeId: string, day: number, code: Code | null, note?: string) => void
  onFill: (cells: FillCell[], code: Code) => void
}

export function PhoneCodeEditor({ row, day, daysInMonth, range, formatDay, onSetCell, onFill, onClose, returnFocusRef }: CodeEditorProps): React.JSX.Element {
  const { t } = useTranslation()
  const id = useId()
  const eligibleDays: number[] = []
  if (range) {
    for (let candidate = 1; candidate <= daysInMonth; candidate += 1) {
      if (isDayEditable(row, candidate)) eligibleDays.push(candidate)
    }
  }
  const anchor = !range || eligibleDays.includes(day) ? day : (eligibleDays[0] ?? day)
  const [first, setFirst] = useState(anchor)
  const [last, setLast] = useState(anchor)
  const [code, setCode] = useState('')
  const [note, setNote] = useState(() => row.notes[String(day)] ?? '')
  const firstIndex = eligibleDays.indexOf(first)
  const lastIndex = eligibleDays.indexOf(last)
  const count = firstIndex >= 0 && lastIndex >= firstIndex ? lastIndex - firstIndex + 1 : 0
  const valid = range ? count > 0 && isCode(code) : isDayEditable(row, day) && (code === 'clear' || isCode(code))

  function submit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (!valid) return
    if (range && isCode(code)) {
      const cells: FillCell[] = []
      for (let i = firstIndex; i <= lastIndex; i += 1) {
        cells.push({ employeeId: row.employee_id, day: eligibleDays[i] })
      }
      onFill(cells, code)
    } else if (!range) {
      onSetCell(row.employee_id, day, isCode(code) ? code : null, code === 'AB' ? note.trim() || undefined : undefined)
    }
    onClose()
  }

  return (
    <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent
        className="max-w-sm overflow-y-auto overscroll-contain"
        hideClose
        returnFocusRef={returnFocusRef}
      >
        <DialogHeader>
          <DialogTitle className="text-[1em] [overflow-wrap:anywhere]">
            {t(range ? 'timesheet.phone.editRange' : 'timesheet.phone.editDay')}
          </DialogTitle>
          <DialogDescription className="text-[0.85em] [overflow-wrap:anywhere]">
            <bdi dir="auto">{row.name_en}</bdi> · <bdi dir="ltr">{row.employee_id}</bdi>
            <br />
            {range ? t('timesheet.phone.rangeHint') : formatDay(day)}
          </DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-3 p-4" onSubmit={submit}>
          {range && <>
            <div className="grid min-w-0 gap-1">
              <label htmlFor={`${id}-from`} className="text-[0.85em] font-semibold">{t('timesheet.phone.fromDate')}</label>
              <select id={`${id}-from`} value={first} onChange={(event) => {
                const start = Number(event.target.value)
                setFirst(start)
                if (start > last) setLast(start)
              }} className={PHONE_FIELD}>
                {eligibleDays.map((candidate) => <option key={candidate} value={candidate}>{formatDay(candidate)}</option>)}
              </select>
            </div>
            <div className="grid min-w-0 gap-1">
              <label htmlFor={`${id}-to`} className="text-[0.85em] font-semibold">{t('timesheet.phone.toDate')}</label>
              <select id={`${id}-to`} value={last} onChange={(event) => setLast(Number(event.target.value))} className={PHONE_FIELD}>
                {eligibleDays.map((candidate) => candidate >= first && <option key={candidate} value={candidate}>{formatDay(candidate)}</option>)}
              </select>
            </div>
          </>}
          <div className="grid min-w-0 gap-1">
            <label htmlFor={`${id}-code`} className="text-[0.85em] font-semibold">{t('timesheet.phone.dayCode')}</label>
            <select id={`${id}-code`} value={code} onChange={(event) => setCode(event.target.value)} className={PHONE_FIELD}>
              <option value="" disabled>{t('timesheet.phone.chooseCode')}</option>
              {CODES.map((spec) => <option key={spec.slug} value={spec.code}>{`\u2066${spec.slug === '-' ? '–' : spec.slug}\u2069 · ${t(spec.labelKey)}`}</option>)}
              {!range && <option value="clear">{t('timesheet.clearCell')}</option>}
            </select>
          </div>
          {!range && code === 'AB' && (
            <div className="grid min-w-0 gap-1">
              <label htmlFor={`${id}-note`} className="text-[0.85em] font-semibold">{t('timesheet.note')}</label>
              <input id={`${id}-note`} dir="auto" value={note} onChange={(event) => setNote(event.target.value)} className={PHONE_FIELD} />
            </div>
          )}
          {range && <p aria-live="polite" className="text-[0.8em] text-muted-foreground">{t('timesheet.days', { count })}</p>}
          <div className={BUTTON_ROW}>
            <DialogClose asChild><Button type="button" variant="secondary" className={PHONE_BUTTON}>{t('common.cancel')}</Button></DialogClose>
            <Button type="submit" disabled={!valid} className={PHONE_BUTTON}>{t('common.save')}</Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}
