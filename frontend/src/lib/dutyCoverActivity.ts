import type { TFunction } from 'i18next'

import type { EmployeeActivityItemRead } from '@/lib/api'
import { unitLabel } from '@/lib/dutyUnits'
import { parseUtcMs } from '@/lib/time'

export type DutyCoverActivityValue = NonNullable<EmployeeActivityItemRead['duty_cover']>

const KEY = 'employees.activity.dutyCover'
const formatters: Partial<Record<'ar' | 'en', Intl.DateTimeFormat>> = {}

export function formatDutyCoverActivityInstant(iso: string, language: string): string {
  const lang = language.startsWith('ar') ? 'ar' : 'en'
  const format = formatters[lang] ??= new Intl.DateTimeFormat(lang === 'ar' ? 'ar-AE' : 'en-GB', {
    timeZone: 'Asia/Dubai', numberingSystem: 'latn',
    day: 'numeric', month: lang === 'ar' ? 'long' : 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
  return format.format(parseUtcMs(iso))
}

export function dutyCoverActivityTitle(cover: DutyCoverActivityValue, t: TFunction): string {
  return t(`${KEY}.event.${cover.event_kind}`)
}

export function dutyCoverActivityLocations(cover: DutyCoverActivityValue, t: TFunction) {
  const present = (part: string | null | undefined): part is string => !!part
  const home = [cover.home_department, unitLabel(cover.home_unit, t), cover.home_post].filter(present)
  return [
    { label: t(`${KEY}.home`), parts: home.length ? home : [t('employees.activity.dutyLocation.unassigned')] },
    { label: t(`${KEY}.destination`), parts: [cover.to_department, unitLabel(cover.to_unit, t), cover.to_post].filter(present) },
  ]
}

export function dutyCoverActivityDates(cover: DutyCoverActivityValue, language: string, t: TFunction) {
  const fact = (label: string, iso: string) => ({
    label: t(`${KEY}.${label}`), value: formatDutyCoverActivityInstant(iso, language),
  })
  const dates = [fact(cover.event_kind === 'cancelled' ? 'scheduledStart' : 'start', cover.starts_at)]
  if (cover.event_kind !== 'finished') dates.push(fact('effectiveAt', cover.effective_at))
  if (cover.event_kind === 'cancelled') {
    // A cancellation left no effective window. Show its former schedule,
    // not the empty range's boundary as though the employee actually worked.
    if (cover.old_ends_at) dates.push(fact('scheduledEnd', cover.old_ends_at))
    return dates
  }
  if (cover.old_ends_at) dates.push(fact('previousEnd', cover.old_ends_at))
  const ended = cover.event_kind === 'returned' || cover.event_kind === 'finished'
  dates.push(fact(ended ? 'actualEnd' : cover.event_kind === 'extended' ? 'newEnd' : 'scheduledEnd', cover.new_ends_at))
  return dates
}

export function dutyCoverActivityActor(cover: DutyCoverActivityValue, actor: string | null | undefined, t: TFunction): string {
  return cover.event_kind === 'finished' ? t(`${KEY}.automatic`) : actor || t(`${KEY}.unknownRecorder`)
}
