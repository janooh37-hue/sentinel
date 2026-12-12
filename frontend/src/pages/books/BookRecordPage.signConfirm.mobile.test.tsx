/**
 * Unified sign-confirmation (record-page-polish plan §3) — mobile surfaces.
 * The desktop header control's full cancel/confirm/stale/failure-retry matrix
 * lives in BookRecordPage.signConfirm.test.tsx; this file confirms the mobile
 * inline panel and the mobile dock route through the exact same
 * `requestSignConfirm`/`confirmSign` pair rather than mutating directly.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, it, expect, vi, beforeEach } from 'vitest'

import type * as ApiModule from '@/lib/api'
import type * as AuthContextModule from '@/lib/authContext'
import { api } from '@/lib/api'
import { BookRecordPage } from './BookRecordPage'
import { RecordDeleteProvider } from './RecordDeleteProvider'

const mockHas = vi.fn<(cap: string) => boolean>(() => false)

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof ApiModule>()
  return {
    ...real,
    api: {
      ...real.api,
      listAwaitingBooks: vi.fn().mockResolvedValue([]),
      getBook: vi.fn(),
      getBookThread: vi.fn().mockResolvedValue([]),
      signBook: vi.fn(),
      decideBook: vi.fn(),
      getBookVersionFields: vi.fn().mockResolvedValue({ fields: {} }),
      getEmployee: vi.fn().mockResolvedValue({ name_en: 'SAEED ALYAHYAEE', name_ar: 'سعيد' }),
      listBookAnnotations: vi.fn().mockResolvedValue([]),
      listBookClassifications: vi.fn().mockResolvedValue([]),
      markBookSeen: vi.fn().mockResolvedValue(undefined),
      listApprovalLog: vi.fn().mockResolvedValue({ items: [], total: 0 }),
    },
  }
})
vi.mock('@/lib/authContext', async (orig) => ({
  ...(await orig<typeof AuthContextModule>()),
  useAuth: () => ({ user: { id: 7 } }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: new Set<string>(),
    isLoading: false,
    has: (cap: string) => mockHas(cap),
  }),
}))
// The one deliberate difference from the desktop test file: mobile viewport,
// which switches the decide surface from the header bar to the inline panel
// + fixed dock.
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => true }))
vi.mock('@/lib/toast', () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
    dismiss: vi.fn(),
    loading: vi.fn(),
  }),
}))
vi.mock('@/pages/application/DocPdfCanvas', () => ({
  default: () => <div data-testid="doc-pdf-canvas" />,
}))

function pendingFixture(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: 48,
    ref_number: 'GS-0048',
    subject: 'Test book subject',
    employee_id: 'G-1234',
    classification_code: null,
    original_creator_user_id: 99,
    approval_state: 'pending',
    signing_path: null,
    is_word_book: false,
    submitted_by_name: 'Operator',
    submitted_by_g: null,
    created_at: '2026-08-01T09:00:00Z',
    access_scope: 'full',
    can_write: true,
    can_sign: (overrides.approval_state ?? 'pending') === 'pending',
    can_review: false,
    approval_steps: [
      { id: 1, step_order: 1, stage_label: 'Manager', assignee_user_id: 7, state: 'pending', note: null, decided_at: null, kind: 'approver' },
    ],
    sms: [],
    imported_doc: null,
    versions: [
      {
        id: 5,
        version_no: 1,
        status: 'pending',
        document_id: 900,
        template_id: 'General Book',
        has_fields: true,
        pdf_url: '/api/v1/documents/900/download?format=pdf',
        signed_pdf_url: null,
        signed_source: null,
        created_at: '2026-08-01T09:00:00Z',
        created_by_name: 'Operator',
        approval_steps: [
          { id: 1, step_order: 1, stage_label: 'Manager', assignee_user_id: 7, state: 'pending', note: null, decided_at: null, kind: 'approver' },
        ],
      },
    ],
    ...overrides,
  }
}

function renderRecord(qc: QueryClient): void {
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/books/48']}>
        <RecordDeleteProvider>
          <Routes>
            <Route path="/books/:id" element={<BookRecordPage />} />
          </Routes>
        </RecordDeleteProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function makeQc(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

describe('BookRecordPage — unified sign confirmation (mobile)', () => {
  beforeEach(() => {
    mockHas.mockImplementation((cap) => cap === 'books.approve')
    vi.mocked(api.getBook).mockReset()
    vi.mocked(api.signBook).mockReset()
  })

  it.each(['inline', 'dock'])('the mobile %s sign control opens confirmation and signs once with branch notes', async (surface) => {
    const branch = { id: 1, step_order: 0, stage_label: 'branch_manager', assignee_user_id: 7, state: 'pending', note: null, kind: 'approver' }
    const project = { id: 2, step_order: 1, stage_label: 'project_manager', assignee_user_id: 8, state: 'pending', note: null, kind: 'approver' }
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      versions: [{ id: 5, version_no: 1, status: 'pending', template_id: 'Administrative Leave Form', document_id: 900, created_at: '2026-08-01T09:00:00Z', approval_steps: [branch, project] }],
    }) as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(makeQc())
    const triggers = await screen.findAllByRole('button', { name: 'Sign & approve' })
    expect(triggers.length).toBeGreaterThanOrEqual(2)
    await userEvent.click(surface === 'inline' ? triggers[0] : triggers[triggers.length - 1])
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Sign & approve this record?')).toBeVisible()
    expect(api.signBook).not.toHaveBeenCalled()
    await userEvent.type(within(dialog).getByRole('textbox', { name: /Branch Manager notes/ }), 'Branch consent')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign & approve' }))
    await waitFor(() => expect(api.signBook).toHaveBeenCalledExactlyOnceWith(48, 5, 'Branch consent'))
  })

  it('closes the inline Return form and drops its reason when another signable revision lands', async () => {
    const qc = makeQc()
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(qc)
    await userEvent.click((await screen.findAllByRole('button', { name: 'Return for changes' }))[0]!)
    await userEvent.type(await screen.findByRole('textbox', { name: /Reason/ }), 'Missing dates')

    const v2 = { id: 6, version_no: 2, status: 'pending', template_id: 'General Book', document_id: 901, created_at: '2026-08-02T09:00:00Z', approval_steps: [{ id: 2, step_order: 1, stage_label: 'Manager', assignee_user_id: 7, state: 'pending', note: null, kind: 'approver' }] }
    qc.setQueryData(['books', 'detail', 48, null], pendingFixture({ versions: [v2] }))

    await waitFor(() => expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument())
    expect(api.decideBook).not.toHaveBeenCalled()
  })

  it('offers neither the inline nor the dock sign control when the server grants no decision', async () => {
    // v1 is the last revision this reader can see and its step still looks
    // pending; a newer revision it cannot read supersedes it.
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      access_scope: 'assigned_revision',
      can_write: false,
      can_sign: false,
      selected_version_id: 5,
    }) as never)
    renderRecord(makeQc())
    expect(await screen.findByText('Test book subject')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign & approve' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
  })
})
