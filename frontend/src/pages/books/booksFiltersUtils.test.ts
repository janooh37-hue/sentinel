import { describe, it, expect } from 'vitest'

import type { BookRead } from '@/lib/api'
import {
  DEFAULT_BOOKS_FILTERS,
  hasActiveFilters,
  matchesLocalSearch,
} from './booksFiltersUtils'

function makeBook(overrides: Partial<BookRead>): BookRead {
  return {
    id: 1,
    ref_number: 'GS-0001',
    category_id: 'GS',
    category: null,
    subject: 'subject',
    direction: 'outgoing',
    stamp_style: null,
    doc_id: null,
    imported_doc: null,
    created_at: '2026-07-17T10:00:00',
    deleted_at: null,
    priority: 'Normal',
    approval_state: 'none',
    classification_code: null,
    voided_at: null,
    is_draft: false,
    edit_session: null,
    signing_path: null,
    submitted_by_user_id: null,
    submitted_by_name: null,
    submitted_by_g: null,
    doc_manager_user_id: null,
    doc_manager_name: null,
    doc_manager_has_signature: false,
    is_word_book: false,
    service_id: 'Report',
    your_step_kind: null,
    approval_steps: [],
    attachment_paths: [],
    versions: [],
    sms: [],
    employee_id: null,
    employee_name_snapshot: null,
    current_template_id: null,
    included_papers_revision: 0,
    included_papers_fixed_page_count: 0,
    included_papers_total_page_count: 0,
    access_scope: 'full',
    can_write: true,
    can_sign: false,
    can_review: false,
    confidentiality: 'general',
    can_send: false,
    can_change_confidentiality: false,
    can_forward_to_branch: false,
    can_rebuild_vehicle_letter: false,
    ...overrides,
  }
}

describe('matchesLocalSearch', () => {
  it('matches the ref, subject and linked employee for one-character search', () => {
    const book = makeBook({
      ref_number: 'HR-0042',
      subject: 'Leave Application Form — Salem',
      employee_id: 'G3082',
      employee_name_snapshot: 'Salem Kaabi',
    })
    expect(matchesLocalSearch(book, 'H')).toBe(true)
    expect(matchesLocalSearch(book, 'l')).toBe(true)
    expect(matchesLocalSearch(book, '3')).toBe(true)
    expect(matchesLocalSearch(book, 'K')).toBe(true)
    expect(matchesLocalSearch(book, 'Z')).toBe(false)
  })

  it('treats blank input as no local narrowing', () => {
    expect(matchesLocalSearch(makeBook({}), '   ')).toBe(true)
  })
})

describe('hasActiveFilters', () => {
  it('is false for the defaults', () => {
    expect(hasActiveFilters(DEFAULT_BOOKS_FILTERS)).toBe(false)
    expect(DEFAULT_BOOKS_FILTERS.mine).toBe(false)
  })

  it.each([
    ['mine', { mine: true }],
    ['categories', { categoryIds: ['GS'] }],
    ['service', { serviceId: 'Report' }],
    ['direction', { direction: 'incoming' as const }],
    ['status', { status: 'pending' as const }],
    ['from date', { fromDate: '2026-01-01' }],
    ['to date', { toDate: '2026-01-31' }],
    ['search text', { q: 'abc' }],
    ['drafts', { drafts: true }],
  ])('is true when %s is set', (_label, patch) => {
    expect(hasActiveFilters({ ...DEFAULT_BOOKS_FILTERS, ...patch })).toBe(true)
  })

  it('ignores a whitespace-only search', () => {
    expect(hasActiveFilters({ ...DEFAULT_BOOKS_FILTERS, q: '   ' })).toBe(false)
  })

  it('lets callers override q and drafts', () => {
    expect(hasActiveFilters(DEFAULT_BOOKS_FILTERS, { q: 'abc' })).toBe(true)
    expect(hasActiveFilters(DEFAULT_BOOKS_FILTERS, { drafts: true })).toBe(true)
    expect(hasActiveFilters({ ...DEFAULT_BOOKS_FILTERS, q: 'abc', drafts: true }, { q: '', drafts: false })).toBe(false)
  })
})
