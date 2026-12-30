import type { EmployeeBulkRow, EmployeeSuggestion } from '@/lib/api'
import { postsForUnit, unitOptions } from '@/lib/dutyUnits'
import { formatDmy } from '@/lib/formatDmy'

export const BULK_FIELDS = ['id', 'name_ar', 'name_en', 'site', 'department', 'duty_unit', 'duty_post', 'position', 'contact', 'nationality', 'doj', 'uae_id_no', 'uae_id_expiry', 'passport_no', 'passport_expiry', 'dob'] as const
/** `status` is only what an uploaded list said; it shows when it needs fixing. */
export const FIX_FIELDS = [...BULK_FIELDS, 'status'] as const
export type BulkField = (typeof FIX_FIELDS)[number]
export const DATE_FIELDS: readonly BulkField[] = ['doj', 'uae_id_expiry', 'passport_expiry', 'dob']
export const PLACE_FIELDS = ['department', 'duty_unit', 'duty_post'] as const
/** What was typed in one row's boxes and not sent yet. */
export type BulkDraft = Partial<Record<BulkField, string>>

/** Quoted text keeps its own direction inside an Arabic or English sentence. */
export const isolate = (text: string): string => `${/[\u0600-\u06ff]/.test(text) ? '\u2067' : '\u2066'}${text}\u2069`

export function bulkRowName(row: EmployeeBulkRow, language: string): string {
  return language.startsWith('ar') ? row.name_ar || row.name_en : row.name_en || row.name_ar
}

/** A value as people write it: dates day first, everything else as it is. */
export function shownValue(row: EmployeeBulkRow, field: BulkField): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(row[field]) ? formatDmy(row[field]) : row[field]
}

/** A place written in the site column: it goes to its own box once a site is chosen. */
export function placeInSiteBox(row: EmployeeBulkRow): Partial<Record<BulkField, string>> {
  const issue = row.issues.find(({ field, move }) => field === 'site' && move === 'move')
  return issue?.belongs ? { [issue.belongs]: row.site } : {}
}

/** Someone set as loaned keeps the site they come from. */
export function keepHomeSite(from: EmployeeBulkRow, next: EmployeeBulkRow): EmployeeBulkRow {
  return next.site === 'loaned' && (from.site === 'al_wathba_1' || from.site === 'al_wathba_2') ? { ...next, home_site: from.site } : next
}

/** One spelling for a place, as the server compares them (`normalize_ar`). */
const placeKey = (name: string): string => name
  .replace(/\u0640|[\u064b-\u065f]/g, '').replace(/[\u0622\u0623\u0625\u0671]/g, '\u0627').replace(/\u0649/g, '\u064a').replace(/\u0629/g, '\u0647')
  .replace(/\s+/g, ' ').trim().toLowerCase()

/** Someone in one unit goes to another. Naming a missing unit, or respelling it, moves nobody. */
export function changesUnit(row: EmployeeBulkRow, unit: string | undefined): boolean {
  return row.duty_unit !== '' && unit !== undefined && placeKey(unit) !== placeKey(row.duty_unit)
}

/** The post once the unit is changed: it belongs to the old unit, so it is entered again. */
export function postAfter(row: EmployeeBulkRow, typed: BulkDraft): string {
  return typed.duty_post ?? (changesUnit(row, typed.duty_unit) ? '' : row.duty_post)
}

/** A row Sentinel already has, perhaps as someone else: its number may be mistyped. */
export const mayBeSomeoneElse = (row: EmployeeBulkRow): boolean => row.state === 'exists' && row.notes.some(({ code }) => code === 'other_name' || code === 'names_not_compared')

/** What one suggested correction changes: both boxes of a swap, or the move out of one. */
export function correction(row: EmployeeBulkRow, issue: EmployeeBulkRow['issues'][number]): Partial<Record<BulkField, string>> | null {
  // The site is chosen by a person, never filled in by a correction.
  if (!issue.move || !issue.belongs || issue.field === 'site') return null
  // That box is already promised to the place written as the site.
  if (issue.belongs in placeInSiteBox(row)) return null
  return { [issue.field]: issue.move === 'swap' ? row[issue.belongs] : '', [issue.belongs]: row[issue.field] }
}

/** Every suggested correction of one person, except over a box typed in since; `null` when there is none. */
export function allCorrections(row: EmployeeBulkRow, draft: BulkDraft = {}): BulkDraft | null {
  const all: BulkDraft = {}
  for (const issue of row.issues) {
    if (issue.field in draft || (issue.belongs && issue.belongs in draft)) continue
    const change = correction(row, issue)
    // Two swapped boxes each report the same swap: doing it twice would undo it.
    if (change && !Object.keys(change).some((field) => field in all)) Object.assign(all, change)
  }
  return Object.keys(all).length > 0 ? all : null
}

/** Places already in use, to pick instead of typing a second spelling. */
export function placeOptions(suggestions: readonly EmployeeSuggestion[], unit: string): Record<(typeof PLACE_FIELDS)[number], string[]> {
  return {
    department: [...new Set(suggestions.map((person) => person.department?.trim() ?? ''))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'ar')),
    duty_unit: unitOptions(suggestions),
    duty_post: postsForUnit(suggestions, unit.trim()),
  }
}
