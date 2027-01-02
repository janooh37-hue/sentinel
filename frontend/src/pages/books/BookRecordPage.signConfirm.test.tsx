/**
 * Unified sign-confirmation (record-page-polish plan §3). The desktop header
 * sign control is exercised directly here; the mobile inline panel and mobile
 * dock route through the exact same `requestSignConfirm`/`confirmSign` pair
 * (see BookRecordPage.tsx), so this file is the single place that verifies
 * cancel / confirm / duplicate-click / stale-record-or-version / failure-retry
 * for all three page sign controls.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import i18n from 'i18next'

import ar from '@/locales/ar.json'
import type * as ApiModule from '@/lib/api'
import type * as AuthContextModule from '@/lib/authContext'
import { api, ApiError } from '@/lib/api'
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
      getSigningClosing: vi.fn(),
      decideBook: vi.fn(),
      submitBook: vi.fn(),
      listApprovers: vi.fn().mockResolvedValue([]),
      listReviewerCandidates: vi.fn().mockResolvedValue([]),
      getBookVersionFields: vi.fn().mockResolvedValue({ fields: {} }),
      getEmployee: vi.fn().mockResolvedValue({ name_en: 'SAEED ALYAHYAEE', name_ar: 'سعيد' }),
      listBookAnnotations: vi.fn().mockResolvedValue([]),
      listBookClassifications: vi.fn().mockResolvedValue([]),
      listBookRecipients: vi.fn().mockResolvedValue([]),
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
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => false }))
const toastError = vi.fn()
vi.mock('@/lib/toast', () => ({
  toast: Object.assign(vi.fn(), {
    success: vi.fn(),
    error: (...args: unknown[]) => toastError(...args),
    dismiss: vi.fn(),
    loading: vi.fn(),
  }),
}))
vi.mock('@/pages/application/DocPdfCanvas', () => ({
  default: () => <div data-testid="doc-pdf-canvas" />,
}))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <output data-testid="location">{location.pathname + location.search}</output>
      <button onClick={() => navigate(-1)}>Back</button>
    </>
  )
}

function renderOverlayRecord(initialEntry: string): void {
  render(
    <QueryClientProvider client={makeQc()}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <RecordDeleteProvider>
          <Routes>
            <Route path="/books/:id" element={<BookRecordPage />} />
          </Routes>
        </RecordDeleteProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

/** A record pending signature, assigned to the current test user (id 7). */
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
    // The server's flags: user 7 holds the active approver step while pending.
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

describe('BookRecordPage — unified sign confirmation', () => {
  beforeEach(() => {
    mockHas.mockImplementation((cap) => cap === 'books.approve')
    vi.mocked(api.getBook).mockReset()
    vi.mocked(api.signBook).mockReset()
    toastError.mockReset()
  })

  it('names the record, then Cancel restores trigger focus without signing', async () => {
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(makeQc())

    const trigger = await screen.findByRole('button', { name: 'Sign' })
    await userEvent.click(trigger)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Sign this record?')).toBeVisible()
    expect(within(dialog).getByText(/GS-0048/)).toBeVisible()
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByText('Sign this record?')).not.toBeInTheDocument())
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(api.signBook).not.toHaveBeenCalled()
  })

  it('Confirm makes exactly one sign request for the captured record/version', async () => {
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture({ approval_state: 'approved' }) as never)
    renderRecord(makeQc())

    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    await screen.findByText('Sign this record?')
    // Two "Sign" buttons now exist (the header trigger + the dialog's
    // confirm action) — the dialog's is the last one appended to the DOM.
    const confirmBtns = screen.getAllByRole('button', { name: 'Sign' })
    await userEvent.click(confirmBtns[confirmBtns.length - 1])

    await waitFor(() => expect(api.signBook).toHaveBeenCalledTimes(1))
    expect(api.signBook).toHaveBeenCalledWith(48, 5)
  })

  it('waits for the name a Word-written paper will print before it can be signed', async () => {
    const word = pendingFixture() as { versions: object[] }
    word.versions = [{ ...word.versions[0], has_fields: false }]
    vi.mocked(api.getBook).mockResolvedValue(word as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture({ approval_state: 'approved' }) as never)
    let answer!: (closing: Awaited<ReturnType<typeof api.getSigningClosing>>) => void
    vi.mocked(api.getSigningClosing).mockReturnValue(new Promise((resolve) => { answer = resolve }))
    renderRecord(makeQc())

    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    const dialog = await screen.findByRole('dialog')
    const confirm = within(dialog).getByRole('button', { name: 'Sign' })
    expect(confirm).toBeDisabled()

    answer({ action: 'replace', written_name: 'Absent Manager', name: 'Acting Signer', title: 'Branch Manager', requires_confirmation: false, closing_lines: [], closing_digest: null })
    expect(await within(dialog).findByText('Acting Signer')).toBeVisible()
    await waitFor(() => expect(confirm).toBeEnabled())
    await userEvent.click(confirm)
    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(48, 5))
  })

  it('requires a fresh check of unfamiliar lines each time the dialog opens', async () => {
    const word = pendingFixture() as { versions: object[] }
    word.versions = [{ ...word.versions[0], has_fields: false }]
    vi.mocked(api.getBook).mockResolvedValue(word as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture({ approval_state: 'approved' }) as never)
    const digest = 'a'.repeat(64)
    vi.mocked(api.getSigningClosing).mockResolvedValue({
      action: 'keep', written_name: '', name: '', title: '', requires_confirmation: true,
      closing_lines: ['Nasser', '', 'مدير إدارة العمليات'], closing_digest: digest,
    })
    renderRecord(makeQc())
    for (const cancel of [true, false]) {
      await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
      const dialog = within(await screen.findByRole('dialog'))
      const check = await dialog.findByRole('checkbox')
      const sign = dialog.getByRole('button', { name: 'Sign' })
      expect(check).not.toBeChecked()
      expect(sign).toBeDisabled()
      expect(dialog.getByText(/مدير إدارة العمليات/).textContent).toBe('Nasser\n\nمدير إدارة العمليات')
      await userEvent.click(check)
      expect(sign).toBeEnabled()
      await userEvent.click(cancel ? dialog.getByRole('button', { name: 'Cancel' }) : sign)
    }
    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(48, 5, undefined, undefined, digest))
    expect(api.signBook).toHaveBeenCalledTimes(1)
  })

  it('collects optional branch notes with a limit and sends them atomically with signing', async () => {
    const branch = { id: 1, step_order: 0, stage_label: 'branch_manager', assignee_user_id: 7, state: 'pending', note: null, kind: 'approver' }
    const project = { id: 2, step_order: 1, stage_label: 'project_manager', assignee_user_id: 8, state: 'pending', note: null, kind: 'approver' }
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      versions: [{ id: 5, version_no: 1, status: 'pending', template_id: 'Administrative Leave Form', document_id: 900, created_at: '2026-08-01T09:00:00Z', approval_steps: [branch, project] }],
    }) as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(makeQc())
    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    const dialog = await screen.findByRole('dialog')
    const notes = within(dialog).getByRole('textbox', { name: /Branch Manager notes/ })
    expect(notes).toHaveAttribute('maxlength', '1000')
    expect(notes).toHaveAttribute('dir', 'auto')
    await userEvent.type(notes, 'Approved for travel')
    expect(within(dialog).getByText('Characters: 19 / 1000')).toBeVisible()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(48, 5, 'Approved for travel'))
  })

  it('shows completed branch notes read-only while the project manager signs without notes', async () => {
    const branch = { id: 1, step_order: 0, stage_label: 'branch_manager', assignee_user_id: 8, state: 'approved', note: 'Branch approved', kind: 'approver' }
    const project = { id: 2, step_order: 1, stage_label: 'project_manager', assignee_user_id: 7, state: 'pending', note: null, kind: 'approver' }
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      versions: [{ id: 5, version_no: 1, status: 'pending', template_id: 'Administrative Leave Form', document_id: 900, created_at: '2026-08-01T09:00:00Z', approval_steps: [branch, project] }],
    }) as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(makeQc())
    expect(await screen.findByText('Branch approved')).toBeVisible()
    expect(screen.getByText('Branch approved')).toHaveAttribute('dir', 'auto')
    expect(screen.getAllByText('Project Manager').some((element) => element.tagName === 'BDI')).toBe(true)
    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(48, 5))
  })

  it.each([null, 'future_stage'])('labels unknown approval stage %s as the signing manager', async (stage_label) => {
    const branch = { id: 1, step_order: 0, stage_label: 'branch_manager', assignee_user_id: 8, state: 'approved', note: null, kind: 'approver' }
    const unknown = { id: 2, step_order: 1, stage_label, assignee_user_id: 7, state: 'pending', note: null, kind: 'approver' }
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      versions: [{ id: 5, version_no: 1, status: 'pending', template_id: 'Administrative Leave Form', document_id: 900, created_at: '2026-08-01T09:00:00Z', approval_steps: [branch, unknown] }],
    }) as never)
    renderRecord(makeQc())
    const stages = await screen.findByRole('list', { name: 'Approval stages' })
    expect(within(stages).getByText('Signing manager')).toBeVisible()
    expect(within(stages).queryByText('Project Manager')).not.toBeInTheDocument()
  })

  it('a stale version (someone else advanced the record) cannot be confirmed', async () => {
    const qc = makeQc()
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(qc)

    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    await screen.findByText('Sign this record?')

    // A background refetch (queue neighbor, another reviewer's action, poll)
    // lands a newer revision while the confirmation is still open.
    qc.setQueryData(
      ['books', 'detail', 48, null],
      pendingFixture({
        versions: [
          {
            id: 6,
            version_no: 2,
            status: 'pending',
            document_id: 901,
            template_id: 'General Book',
            has_fields: true,
            pdf_url: '/api/v1/documents/901/download?format=pdf',
            signed_pdf_url: null,
            signed_source: null,
            created_at: '2026-08-02T09:00:00Z',
            created_by_name: 'Operator',
            approval_steps: [
              { id: 2, step_order: 1, stage_label: 'Manager', assignee_user_id: 7, state: 'pending', note: null, decided_at: null, kind: 'approver' },
            ],
          },
        ],
      }),
    )

    // The confirmation closes on its own the instant the captured version
    // stops being current — it never lingers waiting for a click that would
    // now target the wrong version.
    await waitFor(() => expect(screen.queryByText('Sign this record?')).not.toBeInTheDocument())
    expect(api.signBook).not.toHaveBeenCalled()
  })

  it('losing decide eligibility (record already decided elsewhere) closes the confirmation', async () => {
    const qc = makeQc()
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(qc)

    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    await screen.findByText('Sign this record?')

    qc.setQueryData(['books', 'detail', 48, null], pendingFixture({ approval_state: 'approved' }))

    await waitFor(() => expect(screen.queryByText('Sign this record?')).not.toBeInTheDocument())
    expect(api.signBook).not.toHaveBeenCalled()
  })

  it('a failed sign can be retried through a fresh confirmation', async () => {
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    vi.mocked(api.signBook)
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce(pendingFixture({ approval_state: 'approved' }) as never)
    renderRecord(makeQc())

    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    await screen.findByText('Sign this record?')
    let confirmBtns = screen.getAllByRole('button', { name: 'Sign' })
    await userEvent.click(confirmBtns[confirmBtns.length - 1])

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Sign this record?')).not.toBeInTheDocument()

    // Retry: a fresh confirmation request, fresh confirm click.
    await userEvent.click(screen.getByRole('button', { name: 'Sign' }))
    await screen.findByText('Sign this record?')
    confirmBtns = screen.getAllByRole('button', { name: 'Sign' })
    await userEvent.click(confirmBtns[confirmBtns.length - 1])

    await waitFor(() => expect(api.signBook).toHaveBeenCalledTimes(2))
  })
})

describe('BookRecordPage — decision authority comes from the server flags', () => {
  const branch = { id: 1, step_order: 0, stage_label: 'branch_manager', assignee_user_id: 8, assignee_name: 'Ali', state: 'approved', note: null, kind: 'approver' }
  const project = { id: 2, step_order: 1, stage_label: 'project_manager', assignee_user_id: 7, assignee_name: 'Me', state: 'pending', note: null, kind: 'approver' }
  const reviewer = { id: 3, step_order: 2, stage_label: null, assignee_user_id: 7, assignee_name: 'Me', state: 'pending', note: null, kind: 'reviewer' }
  const v1 = (steps: unknown[]): unknown[] => [{ id: 5, version_no: 1, status: 'pending', template_id: 'Administrative Leave Form', document_id: 900, created_at: '2026-08-01T09:00:00Z', approval_steps: steps }]

  beforeEach(() => {
    mockHas.mockImplementation((cap) => cap === 'books.approve')
    vi.mocked(api.getBook).mockReset()
    vi.mocked(api.signBook).mockReset()
  })

  it('offers no decision on the last visible revision when the server grants none', async () => {
    // A completed grant reassigned on v1, then superseded by a v2 this reader
    // cannot see: v1 is the last visible revision and its steps still look
    // pending, but the server answers can_sign=false and can_review=false.
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      access_scope: 'assigned_revision',
      can_write: false,
      can_sign: false,
      can_review: false,
      selected_version_id: 5,
      versions: v1([branch, project, reviewer]),
    }) as never)
    renderRecord(makeQc())

    const stages = await screen.findByRole('list', { name: 'Approval stages' })
    expect(within(stages).getByText('Project Manager')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Sign' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve as reviewed' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Request changes' })).not.toBeInTheDocument()
  })

  it('closes an open confirmation when the same revision loses its signing flag', async () => {
    const qc = makeQc()
    const assigned = { access_scope: 'assigned_revision', can_write: false, selected_version_id: 5 }
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture(assigned) as never)
    renderRecord(qc)

    await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
    await screen.findByText('Sign this record?')

    // A newer revision the reader cannot see now supersedes v1.
    qc.setQueryData(['books', 'detail', 48, null], pendingFixture({ ...assigned, can_sign: false }))

    await waitFor(() => expect(screen.queryByText('Sign this record?')).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Sign' })).not.toBeInTheDocument()
    expect(api.signBook).not.toHaveBeenCalled()
  })

  it('lets a Report manager review through the signing flag, not as an advisory reviewer', async () => {
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture({
      service_id: 'Report',
      ref_number: 'REPORT-0048',
      your_step_kind: 'reviewer',
      versions: v1([{ ...project, stage_label: null }]),
    }) as never)
    vi.mocked(api.signBook).mockResolvedValue(pendingFixture({ approval_state: 'approved' }) as never)
    renderRecord(makeQc())

    await userEvent.click(await screen.findByRole('button', { name: 'Mark as reviewed' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Mark this report as reviewed?')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Sign' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Approve as reviewed' })).not.toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Mark as reviewed' }))
    await waitFor(() => expect(api.signBook).toHaveBeenCalledExactlyOnceWith(48, 5))
  })

  it.each(['returned', 'approved'])('keeps late advisory review on a %s record without edit or approval rights', async (state) => {
    mockHas.mockImplementation((cap) => cap === 'books.view')
    const book = (can_review: boolean): unknown => pendingFixture({
      approval_state: state,
      can_write: false,
      can_review,
      versions: [{ ...(v1([branch, { ...project, state }, reviewer])[0] as object), status: state }],
    })
    vi.mocked(api.getBook).mockResolvedValue(book(true) as never)
    const first = makeQc()
    renderRecord(first)
    expect(await screen.findByRole('button', { name: 'Approve as reviewed' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Request changes' })).toBeVisible()

    first.setQueryData(['books', 'detail', 48, null], book(false))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve as reviewed' })).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Request changes' })).not.toBeInTheDocument()
  })
})

describe('BookRecordPage — a Return/Reject reason stays bound to its revision', () => {
  const v2 = {
    id: 6, version_no: 2, status: 'pending', document_id: 901, template_id: 'General Book', has_fields: true,
    pdf_url: '/api/v1/documents/901/download?format=pdf', signed_pdf_url: null, signed_source: null,
    created_at: '2026-08-02T09:00:00Z', created_by_name: 'Operator',
    approval_steps: [{ id: 2, step_order: 1, stage_label: 'Manager', assignee_user_id: 7, state: 'pending', note: null, decided_at: null, kind: 'approver' }],
  }

  function renderAt(qc: QueryClient, entry: string, decisionLink?: string): void {
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[entry]}>
          <LocationProbe />
          {decisionLink && (
            <>
              <Link to="/books/49">Next book</Link>
              <Link to={decisionLink}>Open shared Reject link</Link>
            </>
          )}
          <RecordDeleteProvider>
            <Routes>
              <Route path="/books/:id" element={<BookRecordPage />} />
            </Routes>
          </RecordDeleteProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }

  async function typeReturnReason(qc: QueryClient, decisionLink?: string): Promise<void> {
    renderAt(qc, '/books/48', decisionLink)
    await userEvent.click(await screen.findByRole('button', { name: 'Return for changes' }))
    await userEvent.type(await screen.findByRole('textbox', { name: /Reason/ }), 'Missing dates')
  }

  beforeEach(() => {
    mockHas.mockImplementation((cap) => cap === 'books.approve')
    vi.mocked(api.getBook).mockReset()
    vi.mocked(api.decideBook).mockReset()
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
  })

  it('closes the form and drops the reason when another signable revision lands', async () => {
    const qc = makeQc()
    await typeReturnReason(qc)

    qc.setQueryData(['books', 'detail', 48, null], pendingFixture({ versions: [v2] }))

    await waitFor(() => expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/books\/48$/))
    await userEvent.click(screen.getByRole('button', { name: 'Return for changes' }))
    expect(await screen.findByRole('textbox', { name: /Reason/ })).toHaveValue('')
    expect(api.decideBook).not.toHaveBeenCalled()
  })

  it('keeps the reason through a same-revision refetch and returns that revision', async () => {
    const qc = makeQc()
    vi.mocked(api.decideBook).mockResolvedValue(pendingFixture({ approval_state: 'returned' }) as never)
    await typeReturnReason(qc)

    qc.setQueryData(['books', 'detail', 48, null], pendingFixture())
    expect(screen.getByRole('textbox', { name: /Reason/ })).toHaveValue('Missing dates')
    const confirm = screen.getAllByRole('button', { name: 'Return for changes' })
    await userEvent.click(confirm[confirm.length - 1]!)
    await waitFor(() => expect(api.decideBook).toHaveBeenCalledExactlyOnceWith(48, 5, 'return', 'Missing dates'))
  })

  it.each([
    { scenario: 'Back and navigation to a different book', bookId: 49, versionId: 6 },
    { scenario: 'switching the action on the same revision', bookId: 48, versionId: 5 },
  ])('does not carry a Return reason into Reject after $scenario', async ({ bookId, versionId }) => {
    const secondBook = pendingFixture({ id: 49, ref_number: 'GS-0049', subject: 'Second synthetic book', versions: [v2], selected_version_id: 6 })
    vi.mocked(api.getBook).mockImplementation(async (id) => (id === 49 ? secondBook : pendingFixture()) as never)
    vi.mocked(api.decideBook).mockResolvedValue(pendingFixture({ id: bookId, approval_state: 'rejected' }) as never)
    await typeReturnReason(makeQc(), `/books/${bookId}?action=decision&decision=reject`)

    if (bookId === 49) {
      await userEvent.click(screen.getByRole('button', { name: 'Back' }))
      await waitFor(() => expect(screen.queryByRole('textbox', { name: /Reason/ })).not.toBeInTheDocument())
      await userEvent.click(screen.getByRole('link', { name: 'Next book' }))
      await screen.findByText('Second synthetic book')
    }
    await userEvent.click(screen.getByRole('link', { name: 'Open shared Reject link' }))

    const reason = await screen.findByRole('textbox', { name: /Reject.*Reason/ })
    const confirm = screen.getAllByRole('button', { name: 'Reject' }).at(-1)!
    expect(reason).toHaveValue('')
    expect(confirm).toBeDisabled()
    expect(api.decideBook).not.toHaveBeenCalled()

    await userEvent.type(reason, 'Fresh Reject reason')
    await userEvent.click(confirm)
    await waitFor(() => expect(api.decideBook).toHaveBeenCalledExactlyOnceWith(bookId, versionId, 'reject', 'Fresh Reject reason'))
  })

  it('opens a Reject form from a shared URL and rejects the revision on screen', async () => {
    vi.mocked(api.decideBook).mockResolvedValue(pendingFixture({ approval_state: 'rejected' }) as never)
    renderAt(makeQc(), '/books/48?action=decision&decision=reject')

    await userEvent.type(await screen.findByRole('textbox', { name: /Reason/ }), 'Duplicate request')
    const confirm = screen.getAllByRole('button', { name: 'Reject' })
    await userEvent.click(confirm[confirm.length - 1]!)
    await waitFor(() => expect(api.decideBook).toHaveBeenCalledExactlyOnceWith(48, 5, 'reject', 'Duplicate request'))
  })
})

describe('BookRecordPage — sign confirmation, Arabic wording', () => {
  beforeAll(async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
  })
  afterAll(async () => {
    await i18n.changeLanguage('en')
  })
  beforeEach(() => {
    mockHas.mockImplementation((cap) => cap === 'books.approve')
    vi.mocked(api.getBook).mockReset()
    vi.mocked(api.signBook).mockReset()
  })

  it('names the record in Arabic and never claims the signature cannot be undone', async () => {
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    renderRecord(makeQc())

    await userEvent.click(await screen.findByRole('button', { name: 'التوقيع' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('توقيع هذا السجل؟')).toBeVisible()
    // Reference and subject are present; the copy states what signing DOES
    // (applies the signature) without an unsupported irreversibility claim.
    expect(within(dialog).getByText(/GS-0048/)).toBeVisible()
    expect(within(dialog).getByText(/Test book subject/)).toBeVisible()
    expect(screen.queryByText(/لا يمكن التراجع/)).not.toBeInTheDocument()
  })
})
describe('BookRecordPage — URL-backed actions', () => {
  beforeEach(() => {
    vi.mocked(api.getBook).mockResolvedValue(pendingFixture() as never)
    mockHas.mockImplementation((cap) => cap === 'books.submit')
  })

  it('opens submit from a shared URL and Close keeps the record route', async () => {
    renderOverlayRecord('/books/5?action=submit')

    expect(await screen.findByRole('dialog')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/books\/5$/))
  })

  it('pushes submit into history and Back closes it without leaving the record', async () => {
    renderOverlayRecord('/books/5')

    await userEvent.click(await screen.findByRole('button', { name: 'Change approver…' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/books/5?action=submit')
    // The modal hides the rest of the page; the probe stands in for browser Back.
    fireEvent.click(screen.getByText('Back', { selector: 'button' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/books\/5$/)
  })

  it('drops a directly linked override when the user cannot override state', async () => {
    renderOverlayRecord('/books/5?action=override')

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/books\/5$/))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('BookRecordPage — missing record', () => {
  it.each([[404, 'BOOK_NOT_FOUND'], [403, 'FORBIDDEN']] as const)('shows the unavailable page in place when the API answers %i', async (status, code) => {
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(status, code, 'refused'))
    renderOverlayRecord('/books/99999999')

    expect(await screen.findByRole('link', { name: i18n.t('helpPage.home') })).toHaveAttribute('href', '/')
    expect(screen.getByRole('heading', { level: 1, name: i18n.t('notFound.title') })).toBeVisible()
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/books\/99999999$/)
  })
})
