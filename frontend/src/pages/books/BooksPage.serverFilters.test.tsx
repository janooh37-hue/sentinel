import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import type { BookListResponse, BookRead } from '@/lib/api'
import { BooksPage } from './BooksPage'
import { RecordDeleteProvider, useRecordDelete } from './RecordDeleteProvider'

vi.mock('@/lib/api', () => ({
  api: {
    getBookFacets: vi.fn(),
    listBooks: vi.fn(),
    listBookCategories: vi.fn().mockResolvedValue([]),
    listTemplates: vi.fn().mockResolvedValue({ items: [] }),
  },
  apiErrorMessage: (error: unknown) => String(error),
  ApiError: class ApiError extends Error {
    status: number
    code: string
    constructor(status: number, code: string, message: string) {
      super(message)
      this.status = status
      this.code = code
    }
  },
}))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
const viewport = vi.hoisted(() => ({ mobile: false }))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ user: { id: 1, role: 'admin', scoped_role: null } }),
}))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => viewport.mobile }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key
      if ('shown' in opts) return `${key}:${opts.shown}/${opts.total}`
      if ('count' in opts) return `${key}:${opts.count}`
      if ('ref' in opts) return `${key}:${opts.ref}`
      return key
    },
    i18n: { language: 'en' },
  }),
}))
vi.mock('./StatusSpine', () => ({ StatusSpine: () => null }))
vi.mock('./FormRail', () => ({ FormRail: () => null, MineChip: () => null }))
vi.mock('./RecordsList', () => ({
  RecordsList: ({
    rows,
    empty,
    footer,
  }: {
    rows: BookRead[]
    empty?: React.ReactNode
    footer?: React.ReactNode
  }) => (
    <div data-testid="records-list">
      {rows.length === 0 && empty}
      {rows.map((row) => (
        <div key={row.id} data-book-id={row.id}>
          {row.ref_number}
        </div>
      ))}
      {footer}
    </div>
  ),
}))
vi.mock('./RecordPane', () => ({
  RecordPane: ({ book }: { book: BookRead | null }) => (
    <div data-testid="record-pane">{book?.id ?? 'none'}</div>
  ),
}))
vi.mock('@/pages/scanBack/ScanBackEntry', () => ({ ScanBackEntry: () => null }))
vi.mock('@/components/refresh/RefreshButton', () => ({ RefreshButton: () => null }))
vi.mock('@/components/refresh/PullToRefresh', () => ({
  PullToRefresh: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))

function makeBook(id: number, overrides: Partial<BookRead> = {}): BookRead {
  return {
    id,
    ref_number: `GS-${String(id).padStart(4, '0')}`,
    category_id: 'INV',
    category: null,
    subject: `Subject ${id}`,
    direction: 'outgoing',
    stamp_style: null,
    doc_id: null,
    imported_doc: null,
    created_at: '2026-12-01T10:00:00',
    deleted_at: null,
    priority: 'Normal',
    approval_state: 'pending',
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

const OLD_RECORD = makeBook(900, {
  ref_number: 'OLD-900',
  subject: 'Old archive needle',
  approval_state: 'approved',
  category_id: 'HR',
  classification_code: '3/1',
  service_id: 'General Book',
  created_at: '2025-06-15T10:00:00',
})

const NEWEST = Array.from({ length: 500 }, (_, index) => makeBook(index + 1))

function page(rows: BookRead[], offset: number, limit: number, total: number): BookListResponse {
  return {
    items: rows.slice(offset, offset + limit),
    total,
    limit,
    offset,
  }
}

type ListBooksParams = NonNullable<Parameters<typeof api.listBooks>[0]>

function applyServerFilters(
  rows: BookRead[],
  params: ListBooksParams = {},
): BookListResponse {
  const limit = params.limit ?? 500
  const offset = params.offset ?? 0
  let matched = [...rows]
  if (params.drafts) matched = matched.filter((row) => row.is_draft && !row.voided_at)
  if (params.approval_state) {
    matched = matched.filter((row) => row.approval_state === params.approval_state)
  }
  if (params.service_id) matched = matched.filter((row) => row.service_id === params.service_id)
  if (params.direction) matched = matched.filter((row) => row.direction === params.direction)
  if (params.category_id) {
    const ids = Array.isArray(params.category_id) ? params.category_id : [params.category_id]
    matched = matched.filter(
      (row) =>
        (row.category_id != null && ids.includes(row.category_id)) ||
        (row.service_id === 'General Book' &&
          row.classification_code != null &&
          ids.includes(row.classification_code)),
    )
  }
  if (params.from_date) matched = matched.filter((row) => row.created_at.slice(0, 10) >= params.from_date!)
  if (params.to_date) matched = matched.filter((row) => row.created_at.slice(0, 10) <= params.to_date!)
  if (params.q) {
    const q = params.q.toLowerCase()
    matched = matched.filter((row) =>
      `${row.ref_number} ${row.subject ?? ''} ${row.employee_id ?? ''} ${row.employee_name_snapshot ?? ''}`
        .toLowerCase()
        .includes(q),
    )
  }
  matched.sort((a, b) => b.created_at.localeCompare(a.created_at))
  return page(matched, offset, limit, matched.length)
}

/** Stands for the shell's approval badge: it reads the data of a loaded query. */
const approvalSummary = vi.fn(async () => ({ actionable_count: 4 }))
function ShellBadge(): React.JSX.Element {
  const query = useQuery({ queryKey: ['books', 'approval-summary', 1], queryFn: approvalSummary })
  return <span>badge {query.isSuccess ? query.data.actionable_count : 'none'}</span>
}

function DeleteFirst(): React.JSX.Element {
  const { scheduleDelete } = useRecordDelete()
  return <button type="button" onClick={() => scheduleDelete([{ id: 1, ref: 'GS-0001' }])}>delete first</button>
}

function renderPage(entry = '/books'): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <RecordDeleteProvider>
          <DeleteFirst />
          <ShellBadge />
          <Routes>
            <Route path="/books" element={<BooksPage />} />
            <Route path="/books/:id" element={<div data-testid="record-page" />} />
          </Routes>
        </RecordDeleteProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

function mockList(rows: BookRead[]): void {
  vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) =>
    applyServerFilters(rows, params),
  )
  vi.mocked(api.getBookFacets).mockResolvedValue({
    total: rows.length,
    states: {},
    services: [],
  } as never)
}

beforeEach(() => {
  viewport.mobile = false
  approvalSummary.mockClear()
  vi.mocked(api.listBooks).mockReset()
  vi.mocked(api.getBookFacets).mockReset()
})

describe('Books server-side filters', () => {
  it('finds an old record outside the newest 500 by status', async () => {
    mockList([OLD_RECORD, ...NEWEST])
    renderPage('/books?status=approved')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'approved', limit: 500 })
  })

  it('finds an old General Book classification through multi-category selection', async () => {
    mockList([OLD_RECORD, ...NEWEST])
    renderPage('/books?categories=GS,3/1')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(api.listBooks).toHaveBeenCalledWith({
      category_id: ['GS', '3/1'],
      limit: 500,
    })
  })

  it('finds an old record by an inclusive date range', async () => {
    mockList([OLD_RECORD, ...NEWEST])
    renderPage('/books?from=2025-06-01&to=2025-06-30')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(api.listBooks).toHaveBeenCalledWith({
      from_date: '2025-06-01',
      to_date: '2025-06-30',
      limit: 500,
    })
  })

  it('finds an old record by phone search after the debounce', async () => {
    viewport.mobile = true
    mockList([OLD_RECORD, ...NEWEST])
    renderPage('/books')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500 }))
    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'needle' } })
    await waitFor(
      () => expect(api.listBooks).toHaveBeenCalledWith({ q: 'needle', limit: 500 }),
      { timeout: 1500 },
    )
    expect(await screen.findByText('OLD-900')).toBeVisible()
  })

  it('shows the cap notice and Load more appends the next page without duplicates', async () => {
    const rows = [OLD_RECORD, ...NEWEST]
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if ((params.offset ?? 0) === 500) {
        // Offset paging can repeat the boundary row when a row is inserted meanwhile.
        return { items: [OLD_RECORD, NEWEST[0]], total: 501, limit: 500, offset: 500 }
      }
      return applyServerFilters(rows, { ...params, offset: 0 })
    })
    vi.mocked(api.getBookFacets).mockResolvedValue({
      total: rows.length,
      states: {},
      services: [],
    } as never)
    renderPage('/books')

    expect(await screen.findByText('books.list.showingNewest:500/501')).toBeVisible()
    expect(screen.queryByText('OLD-900')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'books.list.loadMore' }))

    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, offset: 500 }),
    )
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(screen.getAllByText('GS-0001')).toHaveLength(1)
    await waitFor(() =>
      expect(screen.queryByTestId('books-list-footer')).not.toBeInTheDocument(),
    )
  })

  it('keeps previous rows visible with a loading affordance while a new filter loads', async () => {
    viewport.mobile = true
    let resolveNext!: (value: BookListResponse) => void
    let calls = 0
    vi.mocked(api.listBooks).mockImplementation((async (params: ListBooksParams = {}) => {
      calls += 1
      if (calls === 1) return applyServerFilters([NEWEST[0]], params)
      if (params.approval_state === 'approved') {
        return await new Promise<BookListResponse>((resolve) => {
          resolveNext = resolve
        })
      }
      return applyServerFilters([NEWEST[0]], params)
    }) as never)
    vi.mocked(api.getBookFacets).mockResolvedValue({
      total: 1,
      states: {},
      services: [],
    } as never)
    renderPage('/books')
    expect(await screen.findByText('GS-0001')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'books.approval.stateApproved' }))
    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({ approval_state: 'approved', limit: 500 }),
    )
    expect(screen.getByText('GS-0001')).toBeVisible()
    expect(screen.getAllByText('common.loading').length).toBeGreaterThan(0)
    resolveNext({ items: [makeBook(901, { ref_number: 'NEW-901' })], total: 1, limit: 500, offset: 0 })
    expect(await screen.findByText('NEW-901')).toBeVisible()
  })

  it('keeps the loaded rows and offers another try when the next page fails', async () => {
    const rows = [OLD_RECORD, ...NEWEST]
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if (params.offset) throw new Error('offline')
      return applyServerFilters(rows, params)
    })
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 1, states: {}, services: [] } as never)
    renderPage('/books')
    await userEvent.click(await screen.findByRole('button', { name: 'books.list.loadMore' }))
    expect(await screen.findByText('common.loadError')).toBeVisible()
    expect(screen.getByText('GS-0001')).toBeVisible()
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeEnabled()
  })

  it.each([false, true])('says no match only once the search has answered (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    let answer!: (value: BookListResponse) => void
    vi.mocked(api.listBooks).mockImplementation((params: ListBooksParams = {}) =>
      params.q
        ? new Promise<BookListResponse>((resolve) => { answer = resolve })
        : Promise.resolve(applyServerFilters([NEWEST[0]], params)))
    renderPage('/books?q=needle')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'needle', limit: 500 }))
    await waitFor(() => expect(screen.queryByText('GS-0001')).not.toBeInTheDocument())
    expect(screen.queryByText('books.list.noMatch')).not.toBeInTheDocument()
    answer(applyServerFilters([OLD_RECORD], {}))
    expect(await screen.findByText('OLD-900')).toBeVisible()
  })

  it('shows an error with a retry when the search fails, not a partial answer', async () => {
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if (params.q) throw new Error('offline')
      return applyServerFilters([NEWEST[0]], params)
    })
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 1, states: {}, services: [] } as never)
    renderPage('/books?q=GS')
    expect(await screen.findByText('common.loadError')).toBeVisible()
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeVisible()
  })

  it.each([false, true])('clears everything read before when Load more is refused (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 501, states: {}, services: [] } as never)
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if (params.offset) throw new ApiError(403, 'FORBIDDEN', 'No')
      return applyServerFilters([OLD_RECORD, ...NEWEST], params)
    })
    const client = renderPage('/books')
    await screen.findByRole('button', { name: 'books.list.loadMore' })
    client.setQueryData(['books', 'detail', 7, null], { subject: 'read before' })
    let late!: (value: unknown) => void
    void client
      .fetchQuery({ queryKey: ['books', 'detail', 8, null], queryFn: () => new Promise((resolve) => { late = resolve }) })
      .catch(() => {})
    await userEvent.click(screen.getByRole('button', { name: 'books.list.loadMore' }))
    expect(await screen.findByText('common.loadError')).toBeVisible()
    expect(screen.queryByText('GS-0001')).not.toBeInTheDocument()
    await waitFor(() => {
      const kept = client.getQueryCache().findAll({ queryKey: ['books'] })
      expect(kept.filter((query) => query.state.data !== undefined).map((query) => query.queryKey[1])).toEqual(['approval-summary'])
    })
    // The shell is still standing and has asked again.
    expect(screen.getByText('badge 4')).toBeVisible()
    expect(approvalSummary).toHaveBeenCalledTimes(2)
    late({ subject: 'answered late' })
    await Promise.resolve()
    expect(client.getQueryData(['books', 'detail', 7, null])).toBeUndefined()
    expect(client.getQueryData(['books', 'detail', 8, null])).toBeUndefined()
  })

  it.each([false, true])('keeps a repeated search on screen, marked, when it fails (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 1, states: {}, services: [] } as never)
    mockList([OLD_RECORD])
    const client = renderPage('/books?q=needle')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    vi.mocked(api.listBooks).mockRejectedValue(new ApiError(503, 'DOWN', 'Down'))
    void client.refetchQueries({ queryKey: ['books', 'search'] })
    expect(await screen.findByText(/books\.list\.refreshFailed/)).toBeVisible()
    expect(screen.getByText('OLD-900')).toBeVisible()

    mockList([makeBook(902, { ref_number: 'NEW-902', subject: 'needle' })])
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(await screen.findByText('NEW-902')).toBeVisible()
    expect(screen.queryByText(/books\.list\.refreshFailed/)).not.toBeInTheDocument()
  })

  it.each([false, true])('shows the refusal, not endless loading, when it cancels a search (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 1, states: {}, services: [] } as never)
    vi.mocked(api.listBooks).mockImplementation((params: ListBooksParams = {}) =>
      params.q ? new Promise(() => {}) : Promise.reject(new ApiError(403, 'FORBIDDEN', 'No')))
    renderPage('/books?status=approved&q=needle')
    expect(await screen.findByText('common.loadError')).toBeVisible()
    expect(screen.getByRole('button', { name: 'common.retry' })).toBeVisible()
  })

  it('does not offer more of the unsearched list while a search is on its way', async () => {
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 501, states: {}, services: [] } as never)
    vi.mocked(api.listBooks).mockImplementation((params: ListBooksParams = {}) =>
      params.q ? new Promise(() => {}) : Promise.resolve(applyServerFilters([OLD_RECORD, ...NEWEST], params)))
    renderPage('/books?q=GS-0001')
    expect(await screen.findByText('GS-0001')).toBeVisible()
    expect(screen.queryByTestId('books-list-footer')).not.toBeInTheDocument()
  })

  it('does not count a record waiting out its Undo', async () => {
    mockList([OLD_RECORD, ...NEWEST])
    renderPage('/books')
    expect(await screen.findByText('books.list.showingNewest:500/501')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'delete first' }))
    expect(await screen.findByText('books.list.showingNewest:499/500')).toBeVisible()
    expect(screen.queryByText('GS-0001')).not.toBeInTheDocument()
  })

  it.each(['drafts', 'q'] as const)('recovers with Retry once access is back, when %s was refused', async (which) => {
    let refuse = true
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 1, states: {}, services: [] } as never)
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if (refuse && params[which]) throw new ApiError(403, 'FORBIDDEN', 'No')
      return applyServerFilters(params.drafts ? [] : [OLD_RECORD], {})
    })
    renderPage('/books?status=approved&q=needle')
    expect(await screen.findByText('common.loadError')).toBeVisible()
    refuse = false
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(screen.queryByText('common.loadError')).not.toBeInTheDocument()
  })

  it('clears the records when only the counts are refused, and recovers with Retry', async () => {
    mockList([OLD_RECORD])
    const client = renderPage('/books')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    vi.mocked(api.getBookFacets).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
    void client.refetchQueries({ queryKey: ['books', 'facets'] })
    await waitFor(() => expect(screen.queryByText('OLD-900')).not.toBeInTheDocument())
    expect(client.getQueryCache().findAll({ queryKey: ['books', 'all'] }).map((query) => query.state.data)).toEqual([undefined])

    mockList([OLD_RECORD])
    for (const retry of screen.getAllByRole('button', { name: 'common.retry' }).slice(-1)) fireEvent.click(retry)
    expect(await screen.findByText('OLD-900')).toBeVisible()
  })

  it('says when drafts could not load and offers another try', async () => {
    const draft = makeBook(777, { ref_number: 'DRAFT-777', is_draft: true, approval_state: 'none' })
    let down = true
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 2, states: {}, services: [] } as never)
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if (params.drafts && down) throw new ApiError(503, 'DOWN', 'Down')
      return applyServerFilters([draft, OLD_RECORD], params)
    })
    renderPage('/books?status=approved')
    expect(await screen.findByText(/books\.list\.draftsFailed/)).toBeVisible()
    expect(screen.getByText('OLD-900')).toBeVisible()
    down = false
    fireEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(screen.queryByText(/books\.list\.draftsFailed/)).not.toBeInTheDocument())
  })

  it('searches every record for a single letter too', async () => {
    mockList([OLD_RECORD, ...NEWEST])
    renderPage('/books?q=O')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(api.listBooks).toHaveBeenCalledWith({ q: 'O', limit: 500 })
  })

  it.each([false, true])('does not reuse the empty answer of the search before (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    let answer!: (value: BookListResponse) => void
    vi.mocked(api.listBooks).mockImplementation((params: ListBooksParams = {}) => {
      if (params.q === 'needle') return new Promise<BookListResponse>((resolve) => { answer = resolve })
      return Promise.resolve(applyServerFilters(params.q ? [] : [NEWEST[0]], params))
    })
    renderPage('/books?q=zzzz')
    expect(await screen.findAllByText('books.list.noMatch')).not.toHaveLength(0)
    const box = mobile ? screen.getByTestId('search-input') : screen.getByPlaceholderText('books.pane.searchPlaceholder')
    fireEvent.change(box, { target: { value: 'needle' } })
    expect(screen.queryByText('books.list.noMatch')).not.toBeInTheDocument()
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'needle', limit: 500 }))
    expect(screen.queryByText('books.list.noMatch')).not.toBeInTheDocument()
    answer(applyServerFilters([OLD_RECORD], {}))
    expect(await screen.findByText('OLD-900')).toBeVisible()
  })

  it.each([false, true])('shows the matches even when the unsearched list fails (phone: %s)', async (mobile) => {
    viewport.mobile = mobile
    vi.mocked(api.getBookFacets).mockResolvedValue({ total: 1, states: {}, services: [] } as never)
    vi.mocked(api.listBooks).mockImplementation(async (params: ListBooksParams = {}) => {
      if (!params.q) throw new Error('offline')
      return applyServerFilters([OLD_RECORD], {})
    })
    renderPage('/books?q=needle')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(screen.queryByText('common.loadError')).not.toBeInTheDocument()
  })

  it('omits the notice when everything is already loaded', async () => {
    mockList([OLD_RECORD])
    renderPage('/books')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect(screen.queryByTestId('books-list-footer')).not.toBeInTheDocument()
  })

  it('keeps drafts mode: status ignored, service still applied', async () => {
    const draft = makeBook(777, {
      ref_number: 'DRAFT-777',
      subject: 'Draft report',
      is_draft: true,
      approval_state: 'none',
      service_id: 'Report',
    })
    mockList([draft, OLD_RECORD, ...NEWEST])
    renderPage('/books?drafts=1&status=approved&service=Report')
    expect(await screen.findByText('DRAFT-777')).toBeVisible()
    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({
        drafts: true,
        service_id: 'Report',
        limit: 500,
      }),
    )
    expect(api.listBooks).not.toHaveBeenCalledWith(
      expect.objectContaining({ approval_state: 'approved' }),
    )
  })

  it('keeps the drafts group card when an unrelated filter hides drafts', async () => {
    const draft = makeBook(777, {
      ref_number: 'DRAFT-777',
      subject: 'Draft report',
      is_draft: true,
      approval_state: 'none',
    })
    mockList([draft, OLD_RECORD, ...NEWEST])
    renderPage('/books?status=approved')
    expect(await screen.findByText('OLD-900')).toBeVisible()
    expect((await screen.findAllByText(/books\.filters\.drafts/)).length).toBeGreaterThan(1)
    expect(api.listBooks).toHaveBeenCalledWith({ drafts: true, limit: 500 })
  })
})
