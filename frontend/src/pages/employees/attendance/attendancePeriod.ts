/** The register's period: the same presets, limits and closed-day rule as Company Stats. */
import {
  addDays, PERIOD_PRESETS, presetRange, type PeriodPreset,
} from '@/pages/employees/companyStats/companyStatsModel'
import { customRangeError } from '@/pages/employees/companyStats/useCompanyStatsParams'

export interface AttendancePeriod {
  preset: PeriodPreset
  range: { from: string; to: string }
}

export const DEFAULT_PERIOD_PRESET = '1m'

/** Null on the day register. A broken custom range falls back to the default period. */
export function parsePeriod(params: URLSearchParams, today: string): AttendancePeriod | null {
  const preset = PERIOD_PRESETS.find((candidate) => candidate === params.get('period'))
  if (!preset) return null
  if (preset !== 'custom') return { preset, range: presetRange(preset, today) }
  const range = { from: params.get('from') ?? '', to: params.get('to') ?? '' }
  return customRangeError(range, addDays(today, -1)) === null
    ? { preset, range }
    : { preset: DEFAULT_PERIOD_PRESET, range: presetRange(DEFAULT_PERIOD_PRESET, today) }
}

export function writePeriod(base: URLSearchParams, period: AttendancePeriod | null): URLSearchParams {
  const next = new URLSearchParams(base)
  for (const key of ['period', 'from', 'to']) next.delete(key)
  if (!period) return next
  // A period has no single day to step, no other view, and nobody "on site now".
  for (const key of ['date', 'view', 'who']) next.delete(key)
  next.set('period', period.preset)
  if (period.preset === 'custom') {
    next.set('from', period.range.from)
    next.set('to', period.range.to)
  }
  return next
}

/** «Thu 17/12/2026»: complete on every line, so a detached page still dates its rows. */
export function registerDate(iso: string, language: string): string {
  const [year, month, day] = iso.split('-')
  const weekday = new Intl.DateTimeFormat(language.startsWith('ar') ? 'ar-AE' : 'en-GB', {
    weekday: language.startsWith('ar') ? 'long' : 'short', timeZone: 'UTC',
  }).format(new Date(`${iso}T00:00:00Z`))
  return `${weekday} \u2066${day}/${month}/${year}\u2069`
}
