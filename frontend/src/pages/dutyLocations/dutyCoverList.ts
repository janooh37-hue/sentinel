import type { TFunction } from 'i18next'

import { ltr } from '@/lib/bidi'
import type { DutyCover } from '@/lib/dutyCover'
import { parseUtcMs } from '@/lib/time'
import {
  COVER_DATE_OPTIONS,
  COVER_DISPLAY_OPTIONS,
  coverLocale,
  dubaiDayNumber,
  inclusiveLastDayMs,
} from './dutyCoverDates'

export const ENDED_WINDOW_DAYS = 90

export type CoverTab = 'current' | 'upcoming' | 'ended'
export type CoverDirection = 'all' | 'outgoing' | 'incoming'
export type CoverStatusKey =
  | 'active'
  | 'endsToday'
  | 'scheduled'
  | 'endedState'
  | 'returnedState'
  | 'cancelledState'
export type CoverMenuAction = 'extend' | 'openLetter' | 'showLetter' | 'issue' | 'return' | 'cancel'

export const COVER_TABS: readonly CoverTab[] = ['current', 'upcoming', 'ended']
export const COVER_DIRECTIONS: readonly CoverDirection[] = ['all', 'outgoing', 'incoming']

export function parseCoverTab(value: string | null): CoverTab {
  if (value === 'upcoming' || value === 'ended') return value
  return 'current'
}

export function normalizeCoverSearch(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 15))
    .replace(/ـ/g, '')
    .trim()
    .toLowerCase()
}

export function pickCoverCrewName(
  cover: Pick<DutyCover, 'crew_name_en' | 'crew_name_ar' | 'crew_code'>,
  language: string,
): string | null {
  const en = cover.crew_name_en?.trim() || null
  const ar = cover.crew_name_ar?.trim() || null
  const code = cover.crew_code?.trim() || null
  return language.startsWith('ar') ? ar ?? en ?? code : en ?? ar ?? code
}

export function coverTabOf(cover: Pick<DutyCover, 'starts_at' | 'outcome' | 'ended_at'>, now: number): CoverTab {
  if (cover.outcome !== null || cover.ended_at !== null) return 'ended'
  return parseUtcMs(cover.starts_at) > now ? 'upcoming' : 'current'
}

export function coverStatusOf(
  cover: Pick<DutyCover, 'starts_at' | 'ends_at' | 'outcome' | 'ended_at'>,
  now: number,
): CoverStatusKey {
  const tab = coverTabOf(cover, now)
  if (tab === 'upcoming') return 'scheduled'
  if (tab === 'current') {
    return dubaiDayNumber(parseUtcMs(cover.ends_at)) <= dubaiDayNumber(now) ? 'endsToday' : 'active'
  }
  if (cover.outcome === 'returned') return 'returnedState'
  if (cover.outcome === 'cancelled') return 'cancelledState'
  return 'endedState'
}

export function isCoverVisible(
  cover: Pick<DutyCover, 'in_home_scope' | 'in_receiving_scope'>,
  canViewIncoming: boolean,
): boolean {
  return cover.in_home_scope || (canViewIncoming && cover.in_receiving_scope)
}

export function matchesCoverDirection(
  cover: Pick<DutyCover, 'in_home_scope' | 'in_receiving_scope'>,
  direction: CoverDirection,
  canViewIncoming: boolean,
): boolean {
  if (direction === 'all') return isCoverVisible(cover, canViewIncoming)
  if (direction === 'outgoing') return cover.in_home_scope
  return canViewIncoming && cover.in_receiving_scope
}

export function matchesCoverSearch(
  cover: Pick<DutyCover, 'employee_id' | 'name_en' | 'name_ar'>,
  query: string,
): boolean {
  const normalized = normalizeCoverSearch(query)
  if (!normalized) return true
  return [cover.employee_id, cover.name_en, cover.name_ar ?? ''].some((value) =>
    normalizeCoverSearch(value).includes(normalized),
  )
}

export function sortCovers(rows: readonly DutyCover[], tab: CoverTab): DutyCover[] {
  return [...rows].sort((a, b) => {
    const primary = tab === 'current'
      ? parseUtcMs(a.ends_at) - parseUtcMs(b.ends_at)
      : tab === 'upcoming'
        ? parseUtcMs(a.starts_at) - parseUtcMs(b.starts_at)
        : parseUtcMs(b.ended_at ?? b.ends_at) - parseUtcMs(a.ended_at ?? a.ends_at)
    return primary || a.employee_id.localeCompare(b.employee_id) || a.id - b.id
  })
}

export function splitOpenCovers(openRows: readonly DutyCover[], now: number): {
  current: DutyCover[]
  upcoming: DutyCover[]
} {
  const current: DutyCover[] = []
  const upcoming: DutyCover[] = []
  for (const row of openRows) {
    if (parseUtcMs(row.starts_at) > now) upcoming.push(row)
    else current.push(row)
  }
  return { current, upcoming }
}

export interface CoverFilterOptions {
  tab: CoverTab
  canViewIncoming: boolean
  canOpenLetter: boolean
  direction: CoverDirection
  search: string
  letter: string
}

export function selectCovers(rows: readonly DutyCover[], options: CoverFilterOptions): DutyCover[] {
  const { tab, canViewIncoming, canOpenLetter, direction, search, letter } = options
  const effectiveDirection: CoverDirection = canViewIncoming ? direction : 'all'
  const effectiveLetter = canOpenLetter ? letter : ''
  const filtered = rows.filter(
    (row) =>
      matchesCoverDirection(row, effectiveDirection, canViewIncoming) &&
      (!effectiveLetter || row.letter_ref === effectiveLetter) &&
      matchesCoverSearch(row, search),
  )
  return sortCovers(filtered, tab)
}

export function availableLetterRefs(
  rows: readonly DutyCover[],
  options: { canViewIncoming: boolean; direction: CoverDirection },
): string[] {
  const effectiveDirection: CoverDirection = options.canViewIncoming ? options.direction : 'all'
  const refs = new Set<string>()
  for (const row of rows) {
    if (!matchesCoverDirection(row, effectiveDirection, options.canViewIncoming)) continue
    if (row.letter_ref) refs.add(row.letter_ref)
  }
  return [...refs].sort()
}

export function allowedCoverActions(
  cover: DutyCover,
  now: number,
  caps: { canManage: boolean; canOpenLetter: boolean; canIssueLetter: boolean },
): CoverMenuAction[] {
  const tab = coverTabOf(cover, now)
  const canChange = caps.canManage && cover.can_manage && tab !== 'ended'
  const actions: CoverMenuAction[] = []
  if (canChange) actions.push('extend')
  if (caps.canOpenLetter && cover.letter_book_id != null) {
    actions.push('openLetter')
    if (cover.letter_ref) actions.push('showLetter')
  }
  if (canChange && caps.canIssueLetter && cover.can_issue_letter && cover.letter_book_id == null) {
    actions.push('issue')
  }
  if (canChange) actions.push(tab === 'upcoming' ? 'cancel' : 'return')
  return actions
}

export interface ManageDateFormatters {
  short: Intl.DateTimeFormat
  full: Intl.DateTimeFormat
  time: Intl.DateTimeFormat
  number: Intl.NumberFormat
  isAr: boolean
}

export function manageDateFormatters(language: string): ManageDateFormatters {
  const locale = coverLocale(language)
  const isAr = locale === 'ar-AE'
  return {
    short: new Intl.DateTimeFormat(locale, { ...COVER_DISPLAY_OPTIONS, day: 'numeric', month: 'short' }),
    full: new Intl.DateTimeFormat(locale, COVER_DATE_OPTIONS),
    time: new Intl.DateTimeFormat(locale, { ...COVER_DISPLAY_OPTIONS, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }),
    number: new Intl.NumberFormat(locale, { numberingSystem: 'latn' }),
    isAr,
  }
}

function isolateTime(formatted: string, isAr: boolean): string {
  return isAr ? ltr(formatted) : formatted
}

export function formatDateTimeText(
  instantMs: number,
  formatters: ManageDateFormatters,
  t: TFunction,
  full = true,
): string {
  const date = (full ? formatters.full : formatters.short).format(instantMs)
  const time = isolateTime(formatters.time.format(instantMs), formatters.isAr)
  return t('dutyLocations.cover.manage.at', { date, time })
}

type CoverPeriod = Pick<DutyCover, 'whole_days' | 'starts_at' | 'ends_at' | 'requested_end_at' | 'outcome' | 'ended_at'>

/** Only a planned whole-day end is exclusive. A return is an exact instant, even at midnight. */
export function coverPeriodBounds(cover: CoverPeriod) {
  const returned = cover.outcome === 'returned'
  const endsMs = returned
    ? parseUtcMs(cover.ended_at ?? cover.ends_at)
    : cover.whole_days ? inclusiveLastDayMs(cover.requested_end_at, true) : parseUtcMs(cover.ends_at)
  return { startsMs: parseUtcMs(cover.starts_at), endsMs, wholeDays: cover.whole_days, returned }
}

export function formatCoverPeriodText(
  cover: CoverPeriod,
  formatters: ManageDateFormatters,
  t: TFunction,
): string {
  const { startsMs, endsMs, wholeDays, returned } = coverPeriodBounds(cover)
  const sameDay = dubaiDayNumber(startsMs) === dubaiDayNumber(endsMs)
  if (wholeDays) {
    if (returned) {
      return sameDay
        ? formatDateTimeText(endsMs, formatters, t, false)
        : t('dutyLocations.cover.manage.range', {
            from: formatters.short.format(startsMs),
            to: formatDateTimeText(endsMs, formatters, t, false),
          })
    }
    if (sameDay) return formatters.short.format(startsMs)
    return t('dutyLocations.cover.manage.range', {
      from: formatters.short.format(startsMs),
      to: formatters.short.format(endsMs),
    })
  }
  if (sameDay) {
    return t('dutyLocations.cover.manage.sameDayHours', {
      date: formatters.short.format(startsMs),
      from: isolateTime(formatters.time.format(startsMs), formatters.isAr),
      to: isolateTime(formatters.time.format(endsMs), formatters.isAr),
    })
  }
  return t('dutyLocations.cover.manage.range', {
    from: formatDateTimeText(startsMs, formatters, t, false),
    to: formatDateTimeText(endsMs, formatters, t, false),
  })
}

export function formatCoverRelativeText(
  cover: Pick<DutyCover, 'starts_at' | 'ends_at' | 'outcome' | 'ended_at'>,
  now: number,
  formatters: ManageDateFormatters,
  t: TFunction,
): string {
  const tab = coverTabOf(cover, now)
  if (tab === 'ended') {
    const endedMs = parseUtcMs(cover.ended_at ?? cover.ends_at)
    const key = cover.outcome === 'cancelled'
      ? 'dutyLocations.cover.manage.cancelledOn'
      : 'dutyLocations.cover.manage.endedOn'
    return t(key, { date: formatters.short.format(endedMs) })
  }
  if (tab === 'upcoming') {
    const days = Math.max(0, dubaiDayNumber(parseUtcMs(cover.starts_at)) - dubaiDayNumber(now))
    return t('dutyLocations.cover.manage.startsDays', { count: days })
  }
  const endsMs = parseUtcMs(cover.ends_at)
  const days = Math.max(0, dubaiDayNumber(endsMs) - dubaiDayNumber(now))
  return t('dutyLocations.cover.manage.leftDays', {
    count: days,
    time: isolateTime(formatters.time.format(endsMs), formatters.isAr),
  })
}

export function formatCoverTypeLabel(
  cover: Pick<DutyCover, 'mode' | 'crew_name_en' | 'crew_name_ar' | 'crew_code'>,
  language: string,
  t: TFunction,
): string {
  const modeLabel = t(`dutyLocations.cover.${cover.mode}`)
  const crewLabel = pickCoverCrewName(cover, language)
  return crewLabel ? `${modeLabel} · ${crewLabel}` : modeLabel
}
