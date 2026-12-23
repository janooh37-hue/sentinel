import type { EmployeeBulkRow, EmployeeLookupItem } from '@/lib/api'
import { postsForUnit, unitOptions } from '@/lib/dutyUnits'

export const BULK_FIELDS = ['id', 'name_ar', 'name_en', 'site', 'department', 'duty_unit', 'duty_post', 'position', 'contact', 'nationality', 'doj'] as const
/** `status` is only what an uploaded list said; it shows when it needs fixing. */
export const FIX_FIELDS = [...BULK_FIELDS, 'status'] as const
export type BulkField = (typeof FIX_FIELDS)[number]
export const PLACE_FIELDS = ['department', 'duty_unit', 'duty_post'] as const

export function bulkRowName(row: EmployeeBulkRow, language: string): string {
  return language.startsWith('ar') ? row.name_ar || row.name_en : row.name_en || row.name_ar
}

/** Places already in use, to pick instead of typing a second spelling. */
export function placeOptions(roster: readonly EmployeeLookupItem[], unit: string): Record<(typeof PLACE_FIELDS)[number], string[]> {
  return {
    department: [...new Set(roster.map((person) => person.department?.trim() ?? ''))].filter(Boolean).sort((a, b) => a.localeCompare(b, 'ar')),
    duty_unit: unitOptions(roster),
    duty_post: postsForUnit(roster, unit.trim()),
  }
}
