import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CalendarDays, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogHeader, DialogRoot, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { api, ApiError, type OfficeHolidayCalendarRead, type OfficeHolidayCalendarWrite, type OfficeHolidayEntry, type Versioned } from '@/lib/api'
import { workforceAccessOptions } from '@/lib/workforceGlance'

import { invalidateAttendanceQueries } from './attendanceCorrectionForm'
import { HolidayEditor, type HolidayAction } from './HolidayEditor'
import { HolidayAnnouncements } from './OfficeHolidayCalendar'

const YEARS = Array.from({ length: 2099 - 2025 + 1 }, (_, index) => 2025 + index)

type Editor = {
  action: HolidayAction
  // A background refresh must never give an old draft a new If-Match value.
  calendar: Versioned<OfficeHolidayCalendarRead>
}

export function HolidayCalendarManager({ currentYear }: { currentYear: number }) {
  const { t } = useTranslation()
  const access = useQuery({ ...workforceAccessOptions(), refetchOnMount: 'always', retry: false })
  const [open, setOpen] = useState(false)
  if (!access.isFetchedAfterMount || !access.isSuccess || access.data.workforce_access_tier !== 'organization') {
    return null
  }

  return (
    <DialogRoot open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary" size="sm" className="min-h-11 text-primary-text max-md:w-full md:min-h-8">
          <CalendarDays aria-hidden className="size-4" />
          {t('attendance.holidays.title')}
        </Button>
      </DialogTrigger>
      {open && <CalendarDialog currentYear={currentYear} />}
    </DialogRoot>
  )
}

function CalendarDialog({ currentYear }: { currentYear: number }) {
  const { t, i18n } = useTranslation()
  const client = useQueryClient()
  const [year, setYear] = useState(currentYear)
  const [editor, setEditor] = useState<Editor | null>(null)
  const yearField = useRef<HTMLSelectElement>(null)
  const opener = useRef<HTMLButtonElement | null>(null)
  const key = ['office-holidays', year] as const
  const calendar = useQuery({
    queryKey: key,
    queryFn: () => api.getOfficeHolidayCalendar(year),
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
  })
  const write = useMutation({
    mutationFn: ({ etag, changes }: { etag: string } & OfficeHolidayCalendarWrite) =>
      api.updateOfficeHolidayCalendar(year, etag, { changes }),
    onSuccess: async (updated) => {
      await client.cancelQueries({ queryKey: key })
      client.setQueryData(key, updated)
      void invalidateAttendanceQueries(client, null)
      void client.invalidateQueries({ queryKey: ['dashboard'] })
      void client.invalidateQueries({ queryKey: ['company-stats'] })
      void client.invalidateQueries({ queryKey: ['timesheet'] })
      setEditor(null)
    },
  })
  const conflict = write.error instanceof ApiError && (write.error.status === 412 ||
    (write.error.status === 409 && write.error.code === 'WORKFORCE_VERSION_CONFLICT'))
  const cancel = () => {
    if (write.isPending) return
    if (conflict) void calendar.refetch()
    write.reset()
    setEditor(null)
  }
  const start = (action: HolidayAction, button: HTMLButtonElement) => {
    if (!calendar.isSuccess || calendar.isFetching) return
    opener.current = button
    write.reset()
    setEditor({ action, calendar: calendar.data })
  }
  useLayoutEffect(() => {
    if (!editor && opener.current) {
      const button = opener.current
      opener.current = null
      if (button.isConnected && !button.disabled) button.focus()
      else yearField.current?.focus()
    }
  }, [editor])

  const ar = i18n.language.startsWith('ar')
  const format = new Intl.DateTimeFormat(i18n.language, {
    day: 'numeric', month: 'short', weekday: 'short', numberingSystem: 'latn', timeZone: 'UTC',
  })
  const data = calendar.isSuccess && !calendar.isFetching ? calendar.data.data : null
  return (
    <DialogContent
      dir={ar ? 'rtl' : 'ltr'} aria-describedby={undefined} hideClose={!!editor}
      className="max-w-3xl text-start text-sm wrap-anywhere"
      onInteractOutside={(event) => { if (editor) event.preventDefault() }}
      onEscapeKeyDown={(event) => {
        if (editor) {
          event.preventDefault()
          cancel()
        }
      }}
    >
      {!editor && (
        <DialogHeader className="min-h-15 justify-center pe-16">
          <DialogTitle className="text-base">{t('attendance.holidays.title')}</DialogTitle>
        </DialogHeader>
      )}
      <div hidden={!!editor} className="min-h-0 overflow-y-auto overscroll-contain px-4 pb-3">
        <div className="flex flex-wrap items-center gap-3 py-3">
          <label className="flex flex-wrap items-center gap-2 font-medium">
            {t('attendance.holidays.year')}
            <select
              ref={yearField} value={year} className={`${NATIVE_SELECT} min-h-11 tabular-nums md:min-h-9`}
              onChange={(event) => {
                write.reset()
                setYear(Number(event.target.value))
              }}
            >
              {YEARS.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          {currentYear < 2099 && year !== currentYear + 1 && (
            <Button variant="ghost" className="min-h-11 text-primary-text md:min-h-9" onClick={() => {
              write.reset()
              setYear(currentYear + 1)
              yearField.current?.focus()
            }}>
              {t('attendance.holidays.nextYear')} <bdi>{currentYear + 1}</bdi>
            </Button>
          )}
          {data && (
            <Button className="min-h-11 sm:ms-auto md:min-h-9" onClick={(event) => start({ kind: 'add' }, event.currentTarget)}>
              <Plus className="size-4" aria-hidden />{t('attendance.holidays.add')}
            </Button>
          )}
        </div>
        {calendar.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-4">
            {t('attendance.holidays.loadFailed')}
            <Button variant="secondary" onClick={() => void calendar.refetch()}>{t('common.retry')}</Button>
          </div>
        ) : !data ? <p role="status" className="py-4">{t('common.loading')}</p> : (
          <>
            <p className="text-muted-foreground">
              {t('attendance.holidays.rules')} {t('attendance.holidays.verification')}{' '}
              <a
                className="text-primary-text underline underline-offset-2"
                href={`https://hijri.szgmc.gov.ae/${ar ? '' : 'en/'}knowledge-products?type=2`}
                target="_blank" rel="noopener noreferrer"
              >
                {t('attendance.holidays.almanac')}
              </a>
            </p>
            <HolidayAnnouncements key={year} news={data.announcements} />
            {write.isSuccess && <p role="status" className="pt-2 font-medium text-success">{t('attendance.holidays.saved')}</p>}
            {!data.entries.length && <p className="py-6 text-center">{t('attendance.holidays.empty')}</p>}
            <ul className="mt-2 divide-y divide-hairline border-t">
              {data.entries.toSorted((a, b) => a.day.localeCompare(b.day)).map((entry) => (
                <HolidayRow key={entry.day} entry={entry} date={format.format(new Date(entry.day))} start={start} />
              ))}
            </ul>
          </>
        )}
      </div>
      {editor && (
        <HolidayEditor
          action={editor.action} calendar={editor.calendar.data}
          saving={write.isPending} failed={write.isError} conflict={conflict}
          onCancel={cancel} onSave={(changes) => write.mutate({ changes, etag: editor.calendar.etag })}
        />
      )}
    </DialogContent>
  )
}

function HolidayRow({ entry, date, start }: {
  entry: OfficeHolidayEntry
  date: string
  start: (action: HolidayAction, button: HTMLButtonElement) => void
}) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const { day, source, name } = entry
  const review = source === 'estimated' || source === 'conditional'
  const edit = t(review ? 'attendance.holidays.review' : 'common.edit')
  const restore = t('attendance.holidays.restore')
  return (
    <li className="grid min-w-0 items-center gap-x-3 gap-y-2 py-3 sm:grid-cols-[7rem_minmax(0,1fr)_auto] sm:rtl:grid-cols-[10rem_minmax(0,1fr)_auto]">
      <time dateTime={day} className="font-semibold tabular-nums">{date}</time>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <bdi lang={ar ? 'ar' : 'en'} className="font-semibold">{ar ? name.ar : name.en}</bdi>
          <bdi lang={ar ? 'en' : 'ar'} className="text-muted-foreground">{ar ? name.en : name.ar}</bdi>
        </div>
        <span className={review ? 'text-xs font-medium text-warning' : 'text-xs text-muted-foreground'}>
          {t(`attendance.holidays.source.${source}`)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {source !== 'removed' && (
          <Button variant={review ? 'secondary' : 'ghost'} className="min-h-11 text-primary-text md:min-h-9"
            aria-label={`${edit} · ${date}`} onClick={(event) => start({ kind: 'edit', entry }, event.currentTarget)}>
            {edit}
          </Button>
        )}
        {(source === 'manual' || source === 'removed') && (
          <Button variant="ghost" title={restore} aria-label={`${restore} · ${date}`}
            className="h-auto min-h-11 min-w-11 whitespace-normal px-2 py-2 leading-normal md:min-h-9 md:min-w-9"
            onClick={(event) => start({ kind: 'restore', entry }, event.currentTarget)}>
            <RotateCcw className="size-4 shrink-0" aria-hidden />{source === 'removed' && restore}
          </Button>
        )}
        {source !== 'removed' && (
          <Button variant="ghost" size="icon" className="max-md:size-11" title={t('common.remove')}
            aria-label={`${t('common.remove')} · ${date}`} onClick={(event) => start({ kind: 'remove', entry }, event.currentTarget)}>
            <Trash2 className="size-4" aria-hidden />
          </Button>
        )}
      </div>
    </li>
  )
}
