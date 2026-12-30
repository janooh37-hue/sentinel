import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation, MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { BooksPage } from './BooksPage'
import { RecordDeleteProvider } from './RecordDeleteProvider'

vi.mock('@/lib/api', () => ({
  api: {
    getBookFacets: vi.fn().mockResolvedValue({ total: 1, services: [] }),
    listBooks: vi.fn().mockResolvedValue({ items: [{ id: 42, ref_number: 'GS-0042', subject: 'abc match', approval_state: 'pending', category: { name_en: 'General', name_ar: 'عام' }, direction: 'incoming', created_at: '2026-01-01', is_draft: false }] }),
    listBookCategories: vi.fn().mockResolvedValue([]),
  },
  apiErrorMessage: (error: unknown) => String(error),
  ApiError: class ApiError extends Error {},
}))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
const viewport = vi.hoisted(() => ({ mobile: false, role: 'admin' }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { role: viewport.role, scoped_role: viewport.role === 'inmate_reporter' || viewport.role === 'fleet_reporter' ? viewport.role : null } }) }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => viewport.mobile }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }))
vi.mock('./StatusSpine', () => ({ StatusSpine: ({ active, onChange }: { active: string; onChange: (state: string) => void }) => <button aria-label="status-filter" onClick={() => onChange('approved')}>{active}</button> }))
vi.mock('./FormRail', () => ({
  FormRail: ({ mine }: { mine?: { pressed: boolean; onToggle: () => void } }) =>
    mine ? <button aria-label="mine-toggle" aria-pressed={mine.pressed} onClick={mine.onToggle} /> : null,
  MineChip: ({ pressed, count, onToggle }: { pressed: boolean; count: number | null; onToggle: () => void }) =>
    <button aria-label="mine-chip" aria-pressed={pressed} onClick={onToggle}>{count}</button>,
}))
vi.mock('./RecordsList', () => ({ RecordsList: () => null }))
vi.mock('./RecordPane', () => ({ RecordPane: ({ book }: { book: { id: number } | null }) => <div data-testid="record-pane">{book?.id ?? 'none'}</div> }))
vi.mock('@/pages/scanBack/ScanBackEntry', () => ({ ScanBackEntry: () => null }))
vi.mock('@/components/refresh/RefreshButton', () => ({ RefreshButton: () => null }))
vi.mock('@/components/refresh/PullToRefresh', () => ({ PullToRefresh: ({ children }: { children: React.ReactNode }) => <>{children}</> }))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return <><output data-testid="url">{location.pathname}{location.search}</output><button onClick={() => navigate(-1)}>back</button><button onClick={() => navigate('/away')}>go-away</button></>
}

function setup(entry = '/books?status=pending&q=abc&open=42') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/elsewhere', entry]} initialIndex={1}><LocationProbe /><RecordDeleteProvider><Routes><Route path="/books" element={<BooksPage />} /><Route path="/away" element={<div data-testid="away" />} /></Routes></RecordDeleteProvider></MemoryRouter></QueryClientProvider>)
}

beforeEach(() => {
  viewport.mobile = false
  viewport.role = 'admin'
  vi.mocked(api.listBooks).mockReset()
  vi.mocked(api.listBooks).mockResolvedValue({
    items: [{ id: 42, ref_number: 'GS-0042', subject: 'abc match', approval_state: 'pending', category: { name_en: 'General', name_ar: 'عام' }, direction: 'incoming', created_at: '2026-01-01', is_draft: false }],
    total: 1,
    limit: 500,
    offset: 0,
  } as never)
  vi.mocked(api.getBookFacets).mockClear()
})

describe('Books URL state', () => {
  it.each([
    ['received', 'incoming'],
    ['sent', 'outgoing'],
    ['archived', 'archived'],
  ])('replaces legacy inbox=%s with the Ledger Books scope before fetching records', async (inbox, scope) => {
    setup(`/books?inbox=${inbox}`)
    await waitFor(() => expect(screen.getByTestId('url')).toHaveTextContent(`/ledger?tab=books&scope=${scope}`))
    expect(api.listBooks).not.toHaveBeenCalled()
    expect(api.getBookFacets).not.toHaveBeenCalled()
    await userEvent.click(screen.getByText('back'))
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/elsewhere$/)
  })

  it('drops an unknown inbox value while preserving Records filters and replacing history', async () => {
    setup('/books?inbox=unknown&mine=1')
    await waitFor(() => expect(screen.getByTestId('url')).toHaveTextContent(/^\/books\?mine=1$/))
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, created_by_me: true }))
    expect(api.listBooks).not.toHaveBeenCalledWith(expect.objectContaining({ inbox: expect.anything() }))
    await userEvent.click(screen.getByText('back'))
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/elsewhere$/)
  })

  it('restores filter, search, selection from URL and replaces filter changes', async () => {
    setup()
    await waitFor(() => expect(screen.getByTestId('record-pane')).toHaveTextContent('42'))
    expect(screen.getByLabelText('status-filter')).toHaveTextContent('pending')
    expect(screen.getByTestId('records-search')).toHaveValue('abc')
    await userEvent.click(screen.getByLabelText('status-filter'))
    expect(new URLSearchParams(screen.getByTestId('url').textContent?.split('?')[1]).get('status')).toBe('approved')
    await userEvent.click(screen.getByText('back'))
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/elsewhere$/)
  })

  it('mine=1 reaches the list, the facets and the search with created_by_me', async () => {
    setup('/books?mine=1&q=abc')
    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({ q: 'abc', limit: 500, created_by_me: true }),
    )
    expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, created_by_me: true })
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
    expect(api.getBookFacets).not.toHaveBeenCalledWith({})
  })

  it.each(['pending', 'draft'])(
    'forwards the dashboard %s state and inclusive dates to list and search',
    async (status) => {
      setup(`/books?mine=1&status=${status}&from=2026-10-01&to=2026-10-31&q=abc`)
      const filters = {
        created_by_me: true,
        approval_state: status === 'draft' ? 'none' : status,
        from_date: '2026-10-01',
        to_date: '2026-10-31',
      }
      await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, ...filters }))
      await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'abc', limit: 500, ...filters }))
      expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
    },
  )

  it('forwards own drafts before the server page limit on mobile', async () => {
    viewport.mobile = true
    setup('/books?mine=1&drafts=1')
    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, created_by_me: true, drafts: true }),
    )
  })

  it('loads matching dashboard records beyond the first 500 rows', async () => {
    const row = { id: 42, ref_number: 'GS-0042', approval_state: 'approved', created_at: '2026-10-01', is_draft: false }
    vi.mocked(api.listBooks).mockImplementation((async (params?: { drafts?: boolean; offset?: number }) => {
      if (params?.drafts) return { items: [], total: 0, limit: 500, offset: 0 }
      if (params?.offset === 500) {
        return { items: [{ ...row, id: 501 }], total: 501, limit: 500, offset: 500 }
      }
      return {
        items: Array.from({ length: 500 }, (_, id) => ({ ...row, id: id + 1 })),
        total: 501, limit: 500, offset: 0,
      }
    }) as never)
    setup('/books?mine=1&status=approved&from=2026-10-01&to=2026-10-31&open=501')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({
      limit: 500, offset: 500, created_by_me: true, approval_state: 'approved',
      from_date: '2026-10-01', to_date: '2026-10-31',
    }))
    await waitFor(() => expect(screen.getByTestId('record-pane')).toHaveTextContent('501'))
  })

  it('sends every filter to the server without mine too', async () => {
    setup('/books?status=pending&from=2026-10-01&to=2026-10-31&q=abc')
    const filters = {
      approval_state: 'pending',
      from_date: '2026-10-01',
      to_date: '2026-10-31',
    }
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, ...filters }))
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'abc', limit: 500, ...filters }))
    expect(api.listBooks).not.toHaveBeenCalledWith(expect.objectContaining({ created_by_me: true }))
  })

  it('sends drafts to the server without mine', async () => {
    setup('/books?drafts=1&status=pending')
    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, drafts: true }),
    )
    expect(api.listBooks).not.toHaveBeenCalledWith(expect.objectContaining({ approval_state: 'pending' }))
  })

  it('without mine, list and search stay unscoped and the badge query still runs', async () => {
    setup('/books?q=abc')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'abc', limit: 500 }))
    expect(api.listBooks).toHaveBeenCalledWith({ limit: 500 })
    expect(api.listBooks).not.toHaveBeenCalledWith(expect.objectContaining({ created_by_me: true }))
    // Page facets (unscoped) and the always-on badge query (created_by_me).
    await waitFor(() => expect(api.getBookFacets).toHaveBeenCalledWith({}))
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
  })

  it('shares one badge request with the page facets while mine is on', async () => {
    setup('/books?mine=1')
    await waitFor(() => expect(api.getBookFacets).toHaveBeenCalled())
    expect(vi.mocked(api.getBookFacets).mock.calls).toEqual([[{ created_by_me: true }]])
  })

  it('the Created-by-me toggle writes mine=1, refetches the list and the facets, and toggles back', async () => {
    setup('/books')
    const search = (): URLSearchParams =>
      new URLSearchParams(screen.getByTestId('url').textContent?.split('?')[1])
    const toggle = await screen.findByLabelText('mine-toggle')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500 }))
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(search().get('mine')).toBeNull()

    await userEvent.click(toggle)
    expect(search().get('mine')).toBe('1')
    await waitFor(() =>
      expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, created_by_me: true }),
    )
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
    expect(screen.getByLabelText('mine-toggle')).toHaveAttribute('aria-pressed', 'true')

    vi.mocked(api.listBooks).mockClear()
    await userEvent.click(screen.getByLabelText('mine-toggle'))
    expect(search().get('mine')).toBeNull()
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500 }))
  })

  it.each([false, true])('honors fleet mine=1 and offers its toggle (mobile=%s)', async (mobile) => {
    viewport.role = 'fleet_reporter'
    viewport.mobile = mobile
    setup('/books?mine=1&q=abc')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500, created_by_me: true }))
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'abc', limit: 500, created_by_me: true }))
    if (mobile) {
      expect(await screen.findByText('abc match')).toBeVisible()
    }
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
    expect(api.getBookFacets).not.toHaveBeenCalledWith({})
    const toggle = await screen.findByLabelText('mine-chip')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle).toHaveTextContent('1')
    await userEvent.click(toggle)
    expect(new URLSearchParams(screen.getByTestId('url').textContent?.split('?')[1]).get('mine')).toBeNull()
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500 }))
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ q: 'abc', limit: 500 }))
  })

  it('loads the fleet own-papers badge while viewing all visible records', async () => {
    viewport.role = 'fleet_reporter'
    setup('/books')
    await waitFor(() => expect(api.getBookFacets).toHaveBeenCalledWith({}))
    expect(api.getBookFacets).toHaveBeenCalledWith({ created_by_me: true })
    await waitFor(() => expect(screen.getByLabelText('mine-chip')).toHaveTextContent('1'))
    expect(screen.getByLabelText('mine-chip')).toHaveAttribute('aria-pressed', 'false')
  })

  it.each([false, true])('keeps inmate mine=1 unchanged: no badge query or scoped list (mobile=%s)', async (mobile) => {
    viewport.role = 'inmate_reporter'
    viewport.mobile = mobile
    setup('/books?mine=1')
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith({ limit: 500 }))
    await waitFor(() => expect(api.getBookFacets).toHaveBeenCalledWith({}))
    expect(api.getBookFacets).not.toHaveBeenCalledWith({ created_by_me: true })
    expect(api.listBooks).not.toHaveBeenCalledWith(expect.objectContaining({ created_by_me: true }))
    expect(screen.queryByLabelText('mine-chip')).not.toBeInTheDocument()
    expect(screen.queryByTestId('mine-filter')).not.toBeInTheDocument()
  })

  it('phone filters survive a remount', async () => {
    viewport.mobile = true
    setup('/books')
    await userEvent.click(await screen.findByRole('button', { name: 'books.direction.incoming' }))
    fireEvent.change(screen.getByTestId('date-from'), { target: { value: '2026-01-05' } })
    const search = () => new URLSearchParams(screen.getByTestId('url').textContent?.split('?')[1])
    expect(search().get('direction')).toBe('incoming')
    expect(search().get('from')).toBe('2026-01-05')
    // Unmount the page (route change), then come back to the same entry.
    await userEvent.click(screen.getByText('go-away'))
    await waitFor(() => expect(screen.getByTestId('away')).toBeInTheDocument())
    await userEvent.click(screen.getByText('back'))
    expect(await screen.findByRole('button', { name: 'books.direction.incoming' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByTestId('date-from')).toHaveValue('2026-01-05')
  })
})
