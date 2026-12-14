import { useLayoutEffect, useRef, useState, type SubmitEvent } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import type { OfficeHolidayCalendarRead, OfficeHolidayCalendarWrite, OfficeHolidayEntry } from '@/lib/api'

import { shiftIsoDate } from './attendanceModel'

export type HolidayAction = { kind: 'add' } | { kind: 'edit' | 'remove' | 'restore'; entry: OfficeHolidayEntry }

type Changes = OfficeHolidayCalendarWrite['changes']

interface Props {
  action: HolidayAction
  calendar: OfficeHolidayCalendarRead
  saving: boolean
  failed: boolean
  conflict: boolean
  onCancel: () => void
  onSave: (changes: Changes) => void
}

export function HolidayEditor({ action, calendar, saving, failed, conflict, onCancel, onSave }: Props) {
  const { t, i18n } = useTranslation()
  const [error, setError] = useState('')
  const dateField = useRef<HTMLInputElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const alert = useRef<HTMLParagraphElement>(null)
  const { year, entries } = calendar
  const entry = action.kind === 'add' ? null : action.entry
  const review = entry?.source === 'estimated' || entry?.source === 'conditional'
  const removing = action.kind === 'remove'
  const restoring = action.kind === 'restore'
  const title = removing ? 'remove' : restoring ? 'restoreTitle' : review ? 'reviewTitle' : entry ? 'edit' : 'add'
  const hint = removing ? (review ? 'removeEstimate' : 'removeHint') : restoring ? 'restoreHint' : review ? 'reviewHint' : 'apply'
  const submitLabel = removing ? 'common.remove' : restoring ? 'attendance.holidays.restore' :
    review ? 'attendance.holidays.confirm' : 'common.save'
  const min = `${year}-01-01`
  const max = `${year}-12-31`
  const [day, setDay] = useState(entry?.day ?? '')
  const [through, setThrough] = useState('')
  const end = through || day
  const validDates = day >= min && end <= max && day <= end
  // The native picker follows the device's date order, not the app language.
  const preview = validDates && !removing && !restoring
    ? new Intl.DateTimeFormat(i18n.language, {
        dateStyle: 'long', calendar: 'gregory', numberingSystem: 'latn', timeZone: 'UTC',
      }).formatRange(new Date(day), new Date(end))
    : null

  useLayoutEffect(() => {
    (dateField.current ?? cancelButton.current)?.focus()
  }, [])
  useLayoutEffect(() => {
    if (error || failed) alert.current?.focus()
  }, [error, failed])

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || conflict) return
    if (action.kind === 'remove' || action.kind === 'restore') {
      onSave([{ day: action.entry.day, name: null, reset: restoring }])
      return
    }

    const form = event.currentTarget
    const values = new FormData(form)
    if (!form.checkValidity() || !validDates) {
      setError(t('attendance.holidays.invalidDates', { year }))
      return
    }
    const name = { en: String(values.get('en')).trim(), ar: String(values.get('ar')).trim() }
    if (!name.en || !name.ar || name.en.length > 100 || name.ar.length > 100) {
      setError(t('attendance.holidays.invalidNames'))
      return
    }
    const occupied = entries.find((other) =>
      other.source !== 'removed' && other.day !== entry?.day && other.day >= day && other.day <= end)
    if (occupied) {
      setError(t('attendance.holidays.occupied', { date: occupied.day }))
      return
    }
    // Move in one versioned request, including suppression of a built-in estimate.
    const changes: Changes = []
    if (entry && entry.day !== day) changes.push({ day: entry.day, name: null, reset: false })
    for (let date = day; date <= end; date = shiftIsoDate(date, 1)) {
      changes.push({ day: date, name, reset: false })
    }
    setError('')
    onSave(changes)
  }

  return (
    <form noValidate onSubmit={submit} className="min-h-0 overflow-y-auto overscroll-contain">
      <DialogHeader>
        <DialogTitle className="text-base">{t(`attendance.holidays.${title}`)} · <bdi>{year}</bdi></DialogTitle>
      </DialogHeader>
      <div className="space-y-4 p-4">
        {entry && (
          <p className="flex flex-wrap items-baseline gap-x-2 font-medium">
            <time dateTime={entry.day} dir="ltr" className="tabular-nums">{entry.day}</time>
            <bdi>{i18n.language.startsWith('ar') ? entry.name.ar : entry.name.en}</bdi>
            <span className="text-muted-foreground">{t(`attendance.holidays.source.${entry.source}`)}</span>
          </p>
        )}
        <p className="text-muted-foreground">{t(`attendance.holidays.${hint}`)}</p>
        {!removing && !restoring && (
          <fieldset disabled={saving} className="grid min-w-0 gap-4 sm:grid-cols-2" onChange={() => setError('')}>
            <label className="grid min-w-0 gap-1.5 font-medium">
              {t('attendance.holidays.date')}
              <Input ref={dateField} type="date" dir="ltr" name="day" required min={min} max={max}
                className="min-h-11 min-w-0 tabular-nums max-md:text-base" value={day}
                onChange={(event) => setDay(event.target.value)} />
            </label>
            {!entry && (
              <label className="grid min-w-0 gap-1.5 font-medium">
                {t('attendance.holidays.through')}
                <Input type="date" dir="ltr" name="through" min={min} max={max}
                  className="min-h-11 min-w-0 tabular-nums max-md:text-base" value={through}
                  onChange={(event) => setThrough(event.target.value)} />
              </label>
            )}
            <label className="grid min-w-0 gap-1.5 font-medium sm:col-start-1">
              {t('attendance.holidays.nameEn')}
              <Input name="en" dir="ltr" lang="en" maxLength={100} defaultValue={entry?.name.en}
                className="min-h-11 min-w-0 max-md:text-base" />
            </label>
            <label className="grid min-w-0 gap-1.5 font-medium">
              {t('attendance.holidays.nameAr')}
              <Input name="ar" dir="rtl" lang="ar" maxLength={100} defaultValue={entry?.name.ar}
                className="min-h-11 min-w-0 max-md:text-base" />
            </label>
          </fieldset>
        )}
        {(error || failed) && (
          <p ref={alert} tabIndex={-1} role="alert" className="rounded-md bg-warning-soft p-3 text-warning">
            {error || t(conflict ? 'attendance.holidays.conflict' : 'attendance.holidays.saveFailed')}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 border-t p-4">
        {preview && <p aria-live="polite" className="me-auto font-semibold tabular-nums max-sm:basis-full">{preview}</p>}
        <Button ref={cancelButton} type="button" variant="secondary" disabled={saving} onClick={onCancel} className="min-h-11">
          {t(conflict ? 'attendance.holidays.reload' : 'common.cancel')}
        </Button>
        {!conflict && (
          <Button type="submit" variant={removing ? 'destructive' : 'default'} disabled={saving}
            className="h-auto min-h-11 whitespace-normal py-2 leading-normal">
            {t(saving ? 'common.saving' : submitLabel)}
          </Button>
        )}
      </div>
    </form>
  )
}
