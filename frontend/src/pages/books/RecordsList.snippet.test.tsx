/**
 * RecordsList — snippet rendering (Task 16, TDD RED → GREEN)
 *
 * Tests:
 * - Row with search_snippet renders snippet text + Arabic "تطابق في نص الكتاب" label (lng=ar).
 * - `[token]` delimiters become <mark> highlights.
 * - Row without search_snippet renders no snippet label.
 */

import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createElement, type ReactNode } from 'react'
import { MemoryRouter } from 'react-router-dom'

import { RecordsList } from './RecordsList'
import type { BookRead } from '@/lib/api'
import type { RecordNavState } from './useRecordNavContext'

const NAV: RecordNavState = { from: '/books', queue: [], scrollY: 0 }

// RecordsList reads service labels via useServiceLabel(), which queries
// ['templates'] through React Query — every render needs a provider.
function renderWithClient(ui: React.ReactElement): ReturnType<typeof render> {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    createElement(
      QueryClientProvider,
      { client: qc },
      createElement(MemoryRouter, null, ui as unknown as ReactNode),
    ),
  )
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string) => {
      const ar: Record<string, string> = {
        'books.search.bodyMatch': 'تطابق في نص الكتاب',
        'books.pane.papers': 'الأوراق',
      }
      return ar[k] ?? k
    },
    i18n: { language: 'ar' },
  }),
}))

// Minimal BookRead with search_snippet extension.
function makeBook(overrides: Partial<BookRead> & { search_snippet?: string | null }): BookRead & { search_snippet?: string | null } {
  return {
    id: 1,
    ref_number: 'GS-0001',
    category_id: 'GS',
    category: { id: 'GS', name_en: 'General', name_ar: 'عام', prefix: 'GS', requires_approval: false },
    subject: 'موضوع عام',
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
    service_id: 'General Book',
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
    can_write: true, can_author: true,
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

describe('RecordsList snippet rendering (lng=ar)', () => {
  it('renders Arabic bodyMatch label + highlighted snippet on a body-hit row', () => {
    const book = makeBook({ search_snippet: 'نص الكتاب يحتوي على [تصريح] أمني' })

    renderWithClient(
      createElement(RecordsList, {
        rows: [book as BookRead],
        selectedId: null,
        nav: () => NAV,
        onSelect: () => undefined,
        isScopedRole: false,
      }),
    )

    // Arabic label
    expect(screen.getByText('تطابق في نص الكتاب')).toBeTruthy()

    // Plain text parts of snippet
    expect(screen.getByText(/نص الكتاب يحتوي على/)).toBeTruthy()

    // Highlighted token rendered as <mark> (brackets stripped)
    const marks = document.querySelectorAll('mark')
    expect(marks.length).toBeGreaterThan(0)
    expect(marks[0].textContent).toBe('تصريح')
  })

  it('does not render bodyMatch label when search_snippet is absent', () => {
    const book = makeBook({ search_snippet: null })

    renderWithClient(
      createElement(RecordsList, {
        rows: [book as BookRead],
        selectedId: null,
        nav: () => NAV,
        onSelect: () => undefined,
        isScopedRole: false,
      }),
    )

    expect(screen.queryByText('تطابق في نص الكتاب')).toBeNull()
  })
})

describe('RecordsList person highlighter', () => {
  it('marks the employee a form is about, never other subject text', () => {
    const rows = [
      makeBook({ id: 1, subject: 'Duty Resumption Form — Saif Rashed', employee_name_snapshot: 'Saif Rashed', employee_name_ar: 'سيف راشد' }),
      makeBook({ id: 2, service_id: 'Report', subject: 'Inspection report — Warehouse 5' }),
    ]
    renderWithClient(
      createElement(RecordsList, { rows, selectedId: null, nav: () => NAV, onSelect: () => undefined, isScopedRole: false }),
    )
    expect(screen.getByText('سيف راشد').className).toContain('--name-marker')
    expect(screen.getByText('Warehouse 5').className).not.toContain('--name-marker')
  })
})
