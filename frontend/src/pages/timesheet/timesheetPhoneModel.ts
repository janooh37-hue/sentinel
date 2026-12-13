import type { TimesheetRow } from '@/lib/api'

export const PHONE_FIELD = 'min-h-[44px] w-full min-w-0 max-w-full rounded-lg border border-border-strong bg-surface px-2.5 py-1.5 text-[0.9em] text-foreground'
export const PHONE_BUTTON = 'h-auto min-h-[44px] min-w-0 max-w-full whitespace-normal px-2.5 py-1.5 text-[0.85em] leading-snug [overflow-wrap:anywhere]'

export function searchText(text: string): string {
  return text.normalize('NFD').replace(/[\p{M}ـ]/gu, '')
    .replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) & 15))
    .trim().toLowerCase()
}

// The supported workbook period in the timesheet API.
const FIRST_YEAR = 2000
const LAST_YEAR = 2100
export const FIRST_WORKBOOK_DATE = `${FIRST_YEAR}-01-01`
export const LAST_WORKBOOK_DATE = `${LAST_YEAR}-12-31`

export function dateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

export function isWorkbookDate(date: Date): boolean {
  const year = date.getFullYear()
  return year >= FIRST_YEAR && year <= LAST_YEAR
}

export function isDayEditable(row: TimesheetRow, day: number): boolean {
  return row.codes[day - 1] != null && day >= (row.joined_day ?? 1) && day <= (row.left_day ?? 31)
}
