import { parseUtcMs } from '@/lib/time'

export const DUBAI_HOUR_MS = 60 * 60 * 1000
export const DUBAI_DAY_MS = 24 * DUBAI_HOUR_MS
// Dubai has no daylight-saving changes. HTML date/time inputs supply wall time,
// independent of the workstation's time zone.
export const DUBAI_OFFSET_MS = 4 * DUBAI_HOUR_MS
export const DUBAI_OFFSET = '+04:00'

export function dubaiInputParts(instant: number): { day: string; time: string } {
  const local = new Date(instant + DUBAI_OFFSET_MS).toISOString()
  return { day: local.slice(0, 10), time: local.slice(11, 16) }
}

export function dubaiDayNumber(instantMs: number): number {
  return Math.floor((instantMs + DUBAI_OFFSET_MS) / DUBAI_DAY_MS)
}

export function nextDubaiMidnightMs(instantMs: number): number {
  return (dubaiDayNumber(instantMs) + 1) * DUBAI_DAY_MS - DUBAI_OFFSET_MS
}

export function isDubaiMidnight(timestamp: string): boolean {
  return dubaiInputParts(parseUtcMs(timestamp)).time === '00:00'
}

export function coverEndInput(timestamp: string, wholeDays: boolean): { day: string; time: string } {
  return dubaiInputParts(parseUtcMs(timestamp) - (wholeDays ? DUBAI_DAY_MS : 0))
}

/** Inclusive last day instant (Dubai midnight) for a whole-day cover using coverEndInput. */
export function inclusiveLastDayMs(timestamp: string, wholeDays: boolean): number {
  if (!wholeDays) return parseUtcMs(timestamp)
  const { day } = coverEndInput(timestamp, true)
  return Date.parse(`${day}T00:00:00${DUBAI_OFFSET}`)
}

export function coverBoundary(day: string, time: string, boundary: 'start' | 'end', wholeDays: boolean): string {
  if (wholeDays && boundary === 'end') {
    const followingDay = new Date(Date.parse(`${day}T00:00:00Z`) + DUBAI_DAY_MS).toISOString().slice(0, 10)
    return `${followingDay}T00:00:00${DUBAI_OFFSET}`
  }
  return `${day}T${wholeDays ? '00:00' : time}:00${DUBAI_OFFSET}`
}

export const COVER_DISPLAY_OPTIONS = {
  timeZone: 'Asia/Dubai',
  calendar: 'gregory',
  numberingSystem: 'latn',
} as const

export const COVER_DATE_OPTIONS = {
  ...COVER_DISPLAY_OPTIONS, day: 'numeric', month: 'short', year: 'numeric',
} as const

export function coverLocale(language: string) {
  return language.startsWith('ar') ? 'ar-AE' : 'en-GB'
}

export function coverTimestampFormatter(language: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(coverLocale(language), {
    ...COVER_DATE_OPTIONS,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
}

export interface CoverDateFormatters {
  date: Intl.DateTimeFormat
  time: Intl.DateTimeFormat
}

export function coverDateFormatters(language: string): CoverDateFormatters {
  return {
    date: new Intl.DateTimeFormat(coverLocale(language), COVER_DATE_OPTIONS),
    time: coverTimestampFormatter(language),
  }
}
