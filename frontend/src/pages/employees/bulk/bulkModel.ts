import type { EmployeeBulkRow } from '@/lib/api'

export const BULK_FIELDS = ['id', 'name_ar', 'name_en', 'department', 'position', 'contact', 'nationality', 'doj'] as const
export type BulkField = (typeof BULK_FIELDS)[number]

export function bulkRowName(row: EmployeeBulkRow, language: string): string {
  return language.startsWith('ar') ? row.name_ar || row.name_en : row.name_en || row.name_ar
}
