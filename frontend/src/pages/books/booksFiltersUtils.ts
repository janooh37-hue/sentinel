import type { BookRead } from '@/lib/api'

export interface BooksFilters {
  categoryIds: string[]
  direction: 'all' | 'incoming' | 'outgoing'
  status: 'all' | 'none' | 'pending' | 'awaiting_scan' | 'approved' | 'returned' | 'rejected'
  fromDate: string
  toDate: string
  q: string
  drafts?: boolean
  serviceId: string
  /** "Created by me": `created_by_user_id = me`, server-side (`created_by_me`). */
  mine: boolean
}

export const DEFAULT_BOOKS_FILTERS: BooksFilters = {
  categoryIds: [],
  direction: 'all',
  status: 'all',
  fromDate: '',
  toDate: '',
  q: '',
  drafts: false,
  serviceId: 'all',
  mine: false,
}

/**
 * The one "is any filter narrowing this list" predicate (BooksFilterBar's
 * Clear button, BooksPage's empty-state wording). `q` and `drafts` override the
 * values on `filters` for callers that hold them separately (desktop keeps the
 * live search box and the drafts toggle outside the filters object).
 */
export function hasActiveFilters(
  filters: BooksFilters,
  { q = filters.q, drafts = !!filters.drafts }: { q?: string; drafts?: boolean } = {},
): boolean {
  return (
    filters.categoryIds.length > 0 ||
    filters.serviceId !== 'all' ||
    filters.direction !== 'all' ||
    filters.status !== 'all' ||
    filters.fromDate !== '' ||
    filters.toDate !== '' ||
    filters.mine ||
    q.trim() !== '' ||
    drafts
  )
}

/**
 * One-character local search only. Every other filter (and a debounced
 * server search from two characters up) is applied by GET /books.
 */
export function matchesLocalSearch(row: BookRead, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  const haystack =
    `${row.ref_number} ${row.subject ?? ''} ${row.employee_id ?? ''} ${row.employee_name_snapshot ?? ''}`.toLowerCase()
  return haystack.includes(needle)
}
