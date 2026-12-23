import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { fridayDutyApi, fridayHistoryKey, type FridayAccess } from '@/lib/fridayDutyApi'
import { FridayCalendarDialog } from './FridayDutyDialogs'
import { FIRST_FRIDAY, shiftRosterDay } from './fridayRosterModel'
import { useRosterFormats } from './useRosterFormats'

type OpenWeek = (day: string, revision?: number) => void

/** The date itself opens the list of Fridays; the arrows move one week. */
export function FridayWeekNav({ day, access, busy, headingRef, status, actions, onOpenWeek }: {
  day: string
  access: FridayAccess
  busy?: boolean
  headingRef?: React.RefObject<HTMLHeadingElement | null>
  status?: React.ReactNode
  actions?: React.ReactNode
  onOpenWeek: OpenWeek
}) {
  const { t } = useTranslation()
  const { date } = useRosterFormats()
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const label = date.format(new Date(day))
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-2 sm:px-5 sm:py-4">
      <div className="flex min-w-0 items-center justify-between gap-2 max-sm:w-full sm:gap-3">
        <Button variant="outline" size="icon" className="shrink-0 max-sm:size-[44px]" disabled={busy || day <= FIRST_FRIDAY}
          aria-label={t('fridayDuty.previousFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, -7))}>
          <ChevronLeft aria-hidden className="size-4 rtl:rotate-180" />
        </Button>
        <div className="min-w-0 text-center wrap-anywhere">
          <h2 ref={headingRef} id="friday-week-heading" tabIndex={-1} className="text-balance text-lg font-bold leading-snug max-[360px]:text-base sm:text-2xl">
            <button ref={opener} type="button" disabled={busy} aria-haspopup="dialog" aria-label={t('fridayDuty.chooseFriday', { date: label })}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-md px-2 hover:bg-surface-tinted" onClick={() => setOpen(true)}>
              <time dateTime={day}>{label}</time>
              <ChevronDown aria-hidden className="size-5 shrink-0 text-muted-foreground" />
            </button>
          </h2>
          {status && <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm">{status}</div>}
        </div>
        <Button variant="outline" size="icon" className="shrink-0 max-sm:size-[44px]" disabled={busy}
          aria-label={t('fridayDuty.nextFriday')} onClick={() => onOpenWeek(shiftRosterDay(day, 7))}>
          <ChevronRight aria-hidden className="size-4 rtl:rotate-180" />
        </Button>
      </div>
      {actions}
      {open && <FridayCalendarDialog day={day} access={access} onClose={() => setOpen(false)} onSelect={onOpenWeek} returnFocusRef={opener} />}
    </div>
  )
}

/** Issued copies never change. They are only offered once a Friday has more than one. */
export function FridayVersions({ day, revision, access, busy, onOpenWeek }: {
  day: string
  revision: number
  access: FridayAccess
  busy?: boolean
  onOpenWeek: OpenWeek
}) {
  const { t } = useTranslation()
  const { number, stamp } = useRosterFormats()
  const [open, setOpen] = useState(false)
  const history = useQuery({
    queryKey: fridayHistoryKey(access),
    queryFn: ({ signal }) => fridayDutyApi.history(signal),
    enabled: open,
  })
  const versions = history.data?.filter((item) => item.day === day && item.state === 'final')
  const name = (value: number) => t('fridayDuty.revision', { revision: number.format(value) })
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button type="button" disabled={busy} className="inline-flex min-h-8 items-center gap-1 rounded px-1 text-muted-foreground hover:bg-surface-tinted pointer-coarse:min-h-11">
          {name(revision)}<ChevronDown aria-hidden className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        {history.isError ? <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void history.refetch() }}>{t('fridayDuty.versionsError')}</DropdownMenuItem>
          : versions?.length ? versions.map((item) => (
          <DropdownMenuItem key={item.revision} onSelect={() => onOpenWeek(day, item.revision)}>
            <bdi>{name(item.revision)}</bdi>
            {item.saved_at && <bdi className="ms-auto text-muted-foreground">{stamp.format(new Date(item.saved_at))}</bdi>}
          </DropdownMenuItem>
        )) : <DropdownMenuItem disabled>{t(history.isPending ? 'common.loading' : 'fridayDuty.noVersions')}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
