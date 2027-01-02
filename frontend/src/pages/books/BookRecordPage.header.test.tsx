/**
 * Record page header: who created the record (every form type), the submitter
 * only when it differs, the two-row desktop shape, the phone status line and
 * the tab title.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ApiModule from '@/lib/api'
import type * as AuthContextModule from '@/lib/authContext'
import { api } from '@/lib/api'
import { BookRecordPage } from './BookRecordPage'
import { RecordDeleteProvider } from './RecordDeleteProvider'

const mockHas = vi.fn<(cap: string) => boolean>(() => false)
const viewport = vi.hoisted(() => ({ mobile: false }))
const authUser = vi.hoisted(() => ({ scoped_role: null as string | null }))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof ApiModule>()
  return {
    ...real,
    api: {
      ...real.api,
      getBook: vi.fn(),
      getBookThread: vi.fn().mockResolvedValue([]),
      addBookAttachment: vi.fn(),
      getBookVersionFields: vi.fn().mockResolvedValue({ fields: {} }),
      getEmployee: vi.fn().mockResolvedValue({ name_en: 'SAEED', name_ar: 'سعيد' }),
      listBookAnnotations: vi.fn().mockResolvedValue([]),
      listBookClassifications: vi.fn().mockResolvedValue({ items: [] }),
      markBookSeen: vi.fn().mockResolvedValue(undefined),
      getDecisionNotices: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      listAwaitingBooks: vi.fn().mockResolvedValue([]),
    },
  }
})
vi.mock('@/lib/authContext', async (orig) => ({
  ...(await orig<typeof AuthContextModule>()),
  useAuth: () => ({ status: 'authed', user: { id: 7, scoped_role: authUser.scoped_role } }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: new Set<string>(),
    isLoading: false,
    has: (cap: string) => mockHas(cap),
  }),
}))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => viewport.mobile }))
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

function fixture(overrides: Record<string, unknown> = {}): unknown {
  return {
    id: 48,
    ref_number: 'GS-0048',
    subject: 'Leave request — SAEED',
    approval_state: 'returned',
    access_scope: 'full',
    can_write: true,
    signing_path: null,
    is_word_book: false,
    is_draft: false,
    voided_at: null,
    edit_session: null,
    created_by_user_id: 7,
    created_by_name: 'Aisha Operator',
    created_by_g: 'G-1234',
    submitted_by_user_id: 7,
    submitted_by_name: 'Aisha Operator',
    created_at: '2026-08-01T09:00:00Z',
    approval_steps: [],
    sms: [],
    imported_doc: null,
    versions: [
      {
        id: 5,
        version_no: 1,
        status: 'returned',
        document_id: 900,
        template_id: 'Leave Form',
        has_fields: true,
        pdf_url: '/api/v1/documents/900/download?format=pdf',
        signed_pdf_url: null,
        signed_source: null,
        created_at: '2026-08-01T09:00:00Z',
        created_by_name: 'Aisha Operator',
        approval_steps: [
          {
            id: 1,
            state: 'returned',
            kind: 'approver',
            note: 'Fix the dates',
            assignee_user_id: 3,
            assignee_name: 'Manager Khalid',
            decided_at: '2026-08-02T09:00:00Z',
          },
        ],
      },
    ],
    ...overrides,
  }
}

function decisionNotice(overrides: Record<string, unknown> = {}): ApiModule.DecisionNotice {
  return {
    book_id: 48, version_id: 5, ref_number: 'GS-0048', subject: 'Leave request',
    verdict: 'returned', is_report: false, decided_at: '2026-08-02T09:00:00Z',
    decider_name: 'Manager Khalid', decider_name_ar: null, note: 'Fix the dates',
    ...overrides,
  }
}

/** A record whose newer revision 6 holds the outcome while revision 5 is displayed. */
function historicalFixture(): unknown {
  const base = fixture() as { versions: Record<string, unknown>[] }
  const older = base.versions[0]!
  return fixture({
    selected_version_id: 5,
    versions: [
      older,
      {
        ...older,
        id: 6,
        version_no: 2,
        approval_steps: [
          { ...(older.approval_steps as object[])[0], id: 2, decided_at: '2026-08-03T09:00:00Z' },
        ],
      },
    ],
  })
}

function renderRecord(entry = '/books/48'): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[entry]}>
        <RecordDeleteProvider>
          <Routes>
            <Route path="/books/:id" element={<BookRecordPage />} />
          </Routes>
        </RecordDeleteProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return qc
}

describe('BookRecordPage — header', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  beforeEach(() => {
    viewport.mobile = false
    authUser.scoped_role = null
    mockHas.mockImplementation(() => false)
    vi.mocked(api.getBook).mockReset()
    vi.mocked(api.addBookAttachment).mockClear()
    vi.mocked(api.markBookSeen).mockReset().mockResolvedValue(undefined)
    vi.mocked(api.getDecisionNotices).mockReset().mockResolvedValue({ items: [], total: 0 })
  })

  it('revises a returned Report in Word instead of starting a second one', async () => {
    mockHas.mockImplementation(cap => ['books.author', 'documents.generate'].includes(cap))
    const base = fixture() as ApiModule.BookRead
    vi.mocked(api.getBook).mockResolvedValue({
      ...base, ref_number: 'REPORT-0048', service_id: 'Report', can_author: true,
      versions: base.versions!.map(v => ({ ...v, template_id: 'Report', docx_url: '/900.docx' })),
    })
    const reopen = vi.spyOn(api, 'reopenWordSession').mockRejectedValue(new Error('stop'))
    renderRecord()
    await userEvent.click(await screen.findByRole('button', { name: 'Revise & resubmit' }))
    await waitFor(() => expect(reopen).toHaveBeenCalledWith(48))
  })

  it.each([false, true])('places supporting pages and Word revision with the paper controls (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    mockHas.mockImplementation(cap => ['books.edit', 'documents.generate'].includes(cap))
    const base = fixture() as ApiModule.BookRead
    vi.mocked(api.getBook).mockResolvedValue({
      ...base, approval_state: 'pending', original_creator_user_id: 7,
      versions: base.versions!.map(v => ({ ...v, docx_url: '/900.docx', approval_steps: [] })),
    })
    renderRecord()
    expect(screen.queryByLabelText('File a returned scan')).toBeNull()
    const add = await screen.findByRole('button', { name: 'Add pages to PDF' })
    expect(add).toHaveAccessibleDescription(/part of this PDF/)
    // Desktop: in the desk toolbar, not loose above the page. Phone has no toolbar.
    const toolbar = document.querySelector('[data-desk-toolbar]')
    expect(toolbar?.contains(add)).toBe(!mobile)
    // Word needs a PC, so a phone keeps it under More instead of beside the paper.
    const word = screen.queryByRole('button', { name: 'Edit in Word' })
    if (mobile) expect(word).toBeNull()
    else {
      expect(word).toBeEnabled()
      expect(word).toHaveAccessibleDescription(/new version/)
      expect(toolbar?.contains(word)).toBe(true)
    }
    await userEvent.click(add)
    expect(await screen.findByRole('dialog', { name: /Included papers/ })).toBeVisible()
  })

  it.each([
    { mobile: false, state: 'none', signed: false },
    { mobile: true, state: 'pending', signed: true },
    { mobile: false, state: 'awaiting_scan', signed: true },
  ])('files $state scans without assuming a signature (phone: $mobile)', async ({ mobile, state, signed }) => {
    viewport.mobile = mobile
    mockHas.mockImplementation(cap => ['books.edit', 'documents.scan'].includes(cap))
    vi.mocked(api.getBook).mockResolvedValue(fixture({ approval_state: state }) as never)
    renderRecord()
    const file = new File(['scan'], 'returned.pdf', { type: 'application/pdf' })
    const awaiting = state === 'awaiting_scan'
    const input = await screen.findByLabelText(awaiting ? 'Upload signed copy' : 'File a returned scan', { selector: 'input' })
    if (!awaiting) {
      await userEvent.click(screen.getByRole('button', { name: mobile ? 'More' : 'Tools' }))
      await userEvent.click(await screen.findByText('File a returned scan'))
    }
    await userEvent.upload(input, file)
    if (!awaiting) {
      const choice = await screen.findByRole('dialog', { name: /How should this scan be filed/ })
      expect(choice).toHaveTextContent(/marks .* as approved/)
      expect(api.addBookAttachment).not.toHaveBeenCalled()
      await userEvent.click(within(choice).getByRole('button', { name: signed ? 'File signed copy' : 'Attach only' }))
    }
    await waitFor(() => expect(api.addBookAttachment).toHaveBeenCalledWith(48, file, signed))
    expect(api.addBookAttachment).toHaveBeenCalledTimes(1)
  })

  it('marks a submitter decision seen once when opening its record and refreshes the decision query', async () => {
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    vi.mocked(api.getDecisionNotices).mockResolvedValueOnce({ items: [decisionNotice()], total: 1 })
    const qc = renderRecord()
    await screen.findByTestId('record-meta')
    await waitFor(() => {
      expect(api.markBookSeen).toHaveBeenCalledExactlyOnceWith(48)
      expect(qc.getQueryData(['notifications', 'decisions', 7])).toEqual({ items: [], total: 0 })
    })
  })

  it('marks the submitter outcome seen on open when it is omitted from the newest-five list', async () => {
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    renderRecord()
    await screen.findByTestId('record-meta')
    await waitFor(() => expect(api.markBookSeen).toHaveBeenCalledExactlyOnceWith(48))
  })

  it.each([true, false])('keeps a newer outcome unread while an older revision is displayed (listed=%s)', async (listed) => {
    vi.mocked(api.getBook).mockResolvedValue(historicalFixture() as never)
    if (listed) {
      vi.mocked(api.getDecisionNotices).mockResolvedValue({
        items: [decisionNotice({ version_id: 6, decided_at: '2026-08-03T09:00:00Z' })],
        total: 1,
      })
    }
    const qc = renderRecord('/books/48?version_id=5')
    await screen.findByTestId('record-meta')
    await waitFor(() =>
      expect(qc.getQueryState(['notifications', 'decisions', 7])?.status).toBe('success'),
    )
    // Observers hear about new data on a zero-delay timer; let the page render it.
    // (`Promise.withResolvers` is the house style, but tsconfig pins lib ES2023.)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(api.markBookSeen).not.toHaveBeenCalled()
  })

  it('retries a failed acknowledgement when the decisions refresh', async () => {
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    vi.mocked(api.getDecisionNotices).mockResolvedValue({ items: [decisionNotice()], total: 1 })
    vi.mocked(api.markBookSeen).mockRejectedValueOnce(new Error('offline'))
    const qc = renderRecord()
    await screen.findByTestId('record-meta')
    await waitFor(() => expect(api.markBookSeen).toHaveBeenCalledOnce())
    await qc.refetchQueries({ queryKey: ['notifications', 'decisions'] })
    await waitFor(() => expect(api.markBookSeen).toHaveBeenCalledTimes(2))
  })

  it('does not mark an outcome seen when another user submitted the opened book', async () => {
    vi.mocked(api.getBook).mockResolvedValue(fixture({ submitted_by_user_id: 9 }) as never)
    renderRecord()
    await screen.findByTestId('record-meta')
    await waitFor(() => expect(api.getDecisionNotices).toHaveBeenCalledOnce())
    expect(api.markBookSeen).not.toHaveBeenCalled()
  })

  it.each([false, true])('hides Link from the record tools and denies its URL overlay without books.edit (mobile=%s)', async (mobile) => {
    viewport.mobile = mobile
    mockHas.mockImplementation((cap) => ['books.create', 'books.author', 'books.view', 'books.service.General Book', 'books.category.15/1', 'books.writecategory.15/1'].includes(cap))
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    renderRecord('/books/48?action=link')
    await screen.findByTestId('record-meta')
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: mobile ? 'More' : 'Tools' }))
    const menu = await screen.findByRole(mobile ? 'dialog' : 'menu')
    expect(within(menu).queryByText('Link a record')).toBeNull()
    expect(within(menu).getByText('Reply')).toBeVisible()
    expect(within(menu).getByText('Create from')).toBeVisible()
  })

  it('hides View linked records from Tools and denies its URL overlay for a scoped role', async () => {
    authUser.scoped_role = 'fleet_reporter'
    mockHas.mockImplementation((cap) => cap === 'books.view')
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    renderRecord('/books/48?action=thread')
    await screen.findByTestId('record-meta')
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Tools' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Download PDF' })).toBeVisible()
    expect(within(menu).queryByRole('menuitem', { name: /View linked records/ })).toBeNull()
  })

  it('offers one download for a signed record: Download signed, not a duplicate Download PDF', async () => {
    const signed = fixture() as { versions: Record<string, unknown>[] }
    vi.mocked(api.getBook).mockResolvedValue({
      ...signed,
      approval_state: 'approved',
      versions: [{ ...signed.versions[0], status: 'approved', approval_steps: [], signed_pdf_url: '/api/v1/books/48/versions/5/signed-document' }],
    } as never)
    renderRecord('/books/48')
    await screen.findByTestId('record-meta')
    await userEvent.click(screen.getByRole('button', { name: 'Tools' }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: /Download signed/ })).toBeVisible()
    expect(within(menu).queryByRole('menuitem', { name: 'Download PDF' })).toBeNull()
  })

  it('shows the creator with G number and date without repeating them as submitter', async () => {
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    renderRecord()

    const meta = await screen.findByTestId('record-meta')
    expect(meta).toHaveTextContent('Created by')
    expect(within(meta).getByTestId('record-creator')).toHaveTextContent('Aisha Operator')
    expect(meta).toHaveTextContent('G-1234')
    expect(meta).toHaveTextContent('2026-08-01')
    expect(meta).not.toHaveTextContent('Submitted by')
    expect(screen.queryByTestId('record-submitter')).not.toBeInTheDocument()
  })

  it('adds the submitter only when it differs from the creator', async () => {
    vi.mocked(api.getBook).mockResolvedValue(
      fixture({ submitted_by_user_id: 9, submitted_by_name: 'Omar Clerk' }) as never,
    )
    renderRecord()

    const meta = await screen.findByTestId('record-meta')
    expect(meta).toHaveTextContent('Submitted by')
    expect(within(meta).getByTestId('record-submitter')).toHaveTextContent('Omar Clerk')
  })

  it('says "Not recorded" when the creator is unknown', async () => {
    vi.mocked(api.getBook).mockResolvedValue(
      fixture({ created_by_name: null, created_by_user_id: null, created_by_g: null }) as never,
    )
    renderRecord()

    expect(await screen.findByTestId('record-creator')).toHaveTextContent('Not recorded')
  })

  it('keeps the desktop header to two rows: identity + utilities, then the next step', async () => {
    // Wide enough for the docked rail (aria-expanded reflects the docked state).
    vi.stubGlobal('innerWidth', 1440)
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    mockHas.mockImplementation((cap) => cap === 'books.edit' || cap === 'documents.generate')
    renderRecord()

    await screen.findByTestId('record-meta')
    const rows = document.querySelectorAll('[data-header-row]')
    expect(Array.from(rows, (row) => row.getAttribute('data-header-row'))).toEqual(['a', 'b'])
    const rowB = document.querySelector('[data-header-row="b"]') as HTMLElement
    expect(rowB).toHaveTextContent('Returned by')
    expect(rowB).toHaveTextContent('Fix the dates')
    expect(within(rowB).getByRole('button', { name: 'Revise & resubmit' })).toBeVisible()
    // The chips and the state pill live in Row A's identity block, not a third row.
    expect(
      within(document.querySelector('[data-header-row="a"]') as HTMLElement).getByTestId('record-state-pill'),
    ).toBeVisible()
    // Row A's utilities: rail toggle (aria-expanded) and Tools.
    const rowA = document.querySelector('[data-header-row="a"]') as HTMLElement
    expect(within(rowA).getByRole('button', { name: 'Hide progress' })).toHaveAttribute('aria-expanded', 'true')
    expect(within(rowA).getByRole('button', { name: 'Tools' })).toBeVisible()
  })

  it('on a phone, shows the status line with the quote and no Tools or workflow bar', async () => {
    viewport.mobile = true
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    renderRecord()

    const status = await screen.findByTestId('record-status-line')
    expect(status).toHaveTextContent('Returned by')
    expect(status).toHaveTextContent('Manager Khalid')
    expect(within(screen.getByTestId('record-status-line').parentElement!).getByText('Fix the dates')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Tools' })).not.toBeInTheDocument()
    expect(document.querySelector('[data-header-row]')).toBeNull()
    expect(screen.getByTestId('record-creator')).toHaveTextContent('Aisha Operator')
  })

  it('titles the tab "<ref> · <subject> — GSSG" and restores the title on unmount', async () => {
    document.title = 'GSSG Manager'
    vi.mocked(api.getBook).mockResolvedValue(fixture() as never)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { unmount } = render(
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
    await screen.findByTestId('record-meta')
    expect(document.title).toBe('GS-0048 · Leave request — SAEED — GSSG')
    unmount()
    expect(document.title).toBe('GSSG Manager')
  })
})
