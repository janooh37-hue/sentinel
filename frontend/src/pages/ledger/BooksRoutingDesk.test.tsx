import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import ar from '@/locales/ar.json'
import type { BookFolderRead, BookRead } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import { useIsMobile } from '@/lib/useIsMobile'

const session = vi.hoisted(() => ({ caps: [] as string[], scopedRole: null as string | null }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 1, role: 'employee', scoped_role: session.scopedRole } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (capability: string) => session.caps.includes(capability) }) }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: vi.fn(() => false) }))
vi.mock('@/pages/books/RecordPaperViewer', () => ({
  default: ({ papers }: { papers: { url: string }[] }) => <div role="document" data-url={papers[0]?.url} />,
}))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return { ...actual, api: { ...actual.api, markBookInboxDone: vi.fn(), undoBookInboxDone: vi.fn() } }
})

import { api, ApiError } from '@/lib/api'
import { postApi } from './post/postApi'
import { BooksRoutingDesk } from './BooksRoutingDesk'

const BOOK: BookRead = {
  id: 7, ref_number: 'GS-7', subject: 'Staff instruction', category_id: null,
  direction: 'incoming', stamp_style: null, created_at: '2026-10-12T09:00:00Z',
  deleted_at: null, priority: null, approval_state: 'none', access_scope: 'full',
  confidentiality: 'general', can_write: false, can_author: false, can_send: false,
  can_change_confidentiality: false, can_sign: false, can_review: false, is_draft: false,
  can_forward_to_branch: false, can_rebuild_vehicle_letter: false,
  doc_manager_has_signature: false, is_word_book: false,
  included_papers_revision: 0, included_papers_fixed_page_count: 0,
  included_papers_total_page_count: 0, current_template_id: null, service_id: 'General Book',
  my_inbox: { id: 9, purpose: 'action', sent_by_user_id: 2, sent_by_name: 'Khalid', sent_at: '2026-10-12T09:00:00Z', read_at: null },
}

const FOLDER: BookFolderRead = {
  id: 3, name: 'Personnel', team: false, count: 2, can_manage: true, retains_audience: false,
  created_by_name: 'Khalid', created_by_name_ar: 'خالد',
  everyone: false, shared_users: [], shared_departments: [],
}

function RouterControls(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return <>
    <output aria-label="URL">{location.search}</output>
    <output aria-label="Path">{location.pathname}</output>
    <output aria-label="Router state">{JSON.stringify(location.state)}</output>
    <button onClick={() => navigate(-1)}>Browser Back</button>
  </>
}

function mount(url = '/ledger?tab=books&workspace=records'): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[url]}><BooksRoutingDesk /><RouterControls /></MemoryRouter></QueryClientProvider>)
  return qc
}
beforeEach(() => {
  session.caps = []
  session.scopedRole = null
  vi.mocked(useIsMobile).mockReturnValue(false)
  vi.spyOn(api, 'listBooks').mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
  vi.spyOn(api, 'listBookFolders').mockResolvedValue([])
  vi.spyOn(api, 'getInboxSummary').mockResolvedValue({ unread: 0, received: 0, sent: 0, archived: 0, by_purpose: { info: 0, action: 0, reply: 0, circulate: 0 } })
  vi.spyOn(api, 'listBookRecipients').mockResolvedValue([])
  vi.spyOn(api, 'getBookThread').mockResolvedValue([])
  vi.spyOn(postApi, 'source').mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('Books routing desk', () => {
  it.each([
    ['incoming', 'received'], ['done', 'done'], ['outgoing', 'sent'], ['archived', 'archived'],
  ])('maps the %s URL scope to inbox=%s', async (scope, inbox) => {
    mount(`/ledger?tab=books&scope=${scope}`)
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith(expect.objectContaining({ inbox })))
  })


  it('sorts by Reference on the server and flips the active direction', async () => {
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 50, offset: 0 })
    mount()
    await userEvent.click(await screen.findByRole('button', { name: 'Sort by Reference, ascending' }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ sort: 'ref' })))
    expect(screen.getByLabelText('URL')).toHaveTextContent('sort=ref')
    // Labels name what the click will do: the active ascending column now offers descending.
    await userEvent.click(screen.getByRole('button', { name: 'Sort by Reference, descending' }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ sort: '-ref' })))
    expect(screen.getByLabelText('URL')).toHaveTextContent('sort=-ref')
  })

  it('selects a folder without retaining the scope filter', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    mount('/ledger?tab=books&scope=done')
    await userEvent.click(await screen.findByRole('button', { name: /^Personnel/ }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ folder_id: 3, sort: '-date' })))
    expect(screen.getByLabelText('URL')).toHaveTextContent('folder=3')
    expect(screen.getByLabelText('URL')).not.toHaveTextContent('scope=')
    expect(vi.mocked(api.listBooks).mock.lastCall?.[0]).not.toHaveProperty('inbox')
  })

  it('shows the restricted folder audience above its books on mobile', async () => {
    vi.mocked(useIsMobile).mockReturnValue(true)
    vi.mocked(api.listBookFolders).mockResolvedValue([{
      ...FOLDER, team: true, shared_departments: ['Operations'],
      shared_users: [{ id: 2, name: 'Aisha', name_ar: 'عائشة', title: 'HR officer', title_ar: 'مسؤولة الموارد البشرية' }],
    }])
    mount('/ledger?tab=books&folder=3')
    const header = (await screen.findByRole('heading', { name: 'Personnel' })).closest('header')!
    expect(header).toHaveTextContent('Team')
    expect(header).toHaveTextContent('Books: 2')
    expect(header).toHaveTextContent(/Shared with:.*Aisha.*Operations.*department/)
    expect(header).toHaveTextContent('Each person sees only the books they are allowed to open.')
    expect(header).toHaveTextContent(/Created by.*Khalid/)
    expect(within(header).getByRole('button', { name: 'Share' })).toBeInTheDocument()
  })

  it('saves chosen people and departments and refreshes folders and books', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([{ ...FOLDER, team: true, everyone: true }])
    vi.spyOn(api, 'getBookFolderShareOptions').mockResolvedValue({
      departments: ['Operations'],
      users: [{ id: 2, name: 'Aisha', name_ar: 'عائشة', title: 'HR officer', title_ar: null, department: 'Operations' }],
    })
    vi.spyOn(api, 'updateBookFolderShares').mockResolvedValue({ ...FOLDER, team: true })
    const qc = mount('/ledger?tab=books&folder=3')
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await userEvent.click(await screen.findByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog', { name: 'Share team folder' })
    expect(dialog).toHaveAttribute('dir', 'ltr')
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Only chosen people and departments' }))
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Operations' }))
    await userEvent.type(within(dialog).getByRole('searchbox', { name: 'Search people' }), 'Aisha')
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Aisha HR officer' }))
    expect(within(dialog).getByText('People selected: 1')).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateBookFolderShares).toHaveBeenCalledWith(3, { everyone: false, user_ids: [2], departments: ['Operations'] }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books', 'folders'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books', 'routing'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('prefills restricted sharing and clears it when everyone is selected', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([{
      ...FOLDER, team: true, shared_departments: ['Operations'],
      shared_users: [{ id: 2, name: 'Aisha', name_ar: null, title: null, title_ar: null }],
    }])
    vi.spyOn(api, 'getBookFolderShareOptions').mockResolvedValue({
      departments: ['Operations'],
      users: [{ id: 2, name: 'Aisha', name_ar: null, title: null, title_ar: null, department: 'Operations' }],
    })
    vi.spyOn(api, 'updateBookFolderShares').mockResolvedValue({ ...FOLDER, team: true, everyone: true })
    mount('/ledger?tab=books&folder=3')
    await userEvent.click(await screen.findByRole('button', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByRole('checkbox', { name: 'Operations' })).toBeChecked()
    expect(within(dialog).getByRole('checkbox', { name: 'Aisha' })).toBeChecked()
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Everyone' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.updateBookFolderShares).toHaveBeenCalledWith(3, { everyone: true, user_ids: [], departments: [] }))
  })

  it('shows who filed a folder book and when, beneath its subject', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{ ...BOOK, filed_by_name: 'Aisha', filed_by_name_ar: 'عائشة', filed_at: '2026-10-15T08:30:00Z' }], total: 1, limit: 50, offset: 0 })
    mount('/ledger?tab=books&folder=3')
    const row = await screen.findByRole('button', { name: /GS-7/ })
    expect(row).toHaveTextContent('Filed by \u2068Aisha\u2069 · 15/10/2026')
    const subject = within(row).getByText('Staff instruction').parentElement!.parentElement!
    expect(subject).toHaveTextContent('Filed by \u2068Aisha\u2069')
  })

  it('shows the sender designation with the name below it', async () => {
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{ ...BOOK, my_inbox: { ...BOOK.my_inbox!, sent_by_title: 'Operations manager', sent_by_title_ar: 'مدير العمليات' } }], total: 1, limit: 50, offset: 0 })
    mount()
    const row = await screen.findByRole('button', { name: /GS-7/ })
    const cell = within(row).getByTitle('Operations manager (Khalid)')
    expect(within(cell).getByText('Operations manager')).toBeInTheDocument()
    expect(within(cell).getByText('Khalid')).toBeInTheDocument()
  })

  it('creates a personal folder inline with Enter', async () => {
    vi.spyOn(api, 'createBookFolder').mockResolvedValue({ ...FOLDER, id: 4, name: 'Planning', count: 0 })
    mount()
    await userEvent.click(screen.getByRole('button', { name: 'New personal folder' }))
    const input = screen.getByRole('textbox', { name: 'Folder name' })
    await userEvent.type(input, 'Planning{Enter}')
    await waitFor(() => expect(api.createBookFolder).toHaveBeenCalledWith({ name: 'Planning', team: false }))
  })

  it('files and unfiles an opened book without changing its inbox state', async () => {
    let filed = false
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 50, offset: 0 })
    vi.mocked(api.listBookFolders).mockImplementation(async (bookId) => [{ ...FOLDER, count: filed ? 1 : 0, has_book: bookId ? filed : null }])
    vi.spyOn(api, 'getBook').mockResolvedValue(BOOK)
    vi.spyOn(api, 'addBookToFolder').mockImplementation(async () => { filed = true })
    vi.spyOn(api, 'removeBookFromFolder').mockImplementation(async () => { filed = false })
    const qc = mount()
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    await userEvent.click(await screen.findByRole('button', { name: i18n.t('ledger.booksDesk.folders.file') }))
    const item = await screen.findByRole('menuitemcheckbox', { name: 'Personnel' })
    expect(item).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(item)
    await waitFor(() => expect(api.addBookToFolder).toHaveBeenCalledWith(7, 3))
    await waitFor(() => expect(item).toHaveAttribute('aria-checked', 'true'))
    await userEvent.click(item)
    await waitFor(() => expect(api.removeBookFromFolder).toHaveBeenCalledWith(7, 3))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books', 'folders'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books', 'routing'] })
    expect(api.markBookInboxDone).not.toHaveBeenCalled()
  })
  it('directs folder users to the existing search and rejects device files without filing', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    const file = vi.spyOn(api, 'addBookToFolder').mockResolvedValue(undefined)
    mount('/ledger?tab=books&folder=3')
    await userEvent.click(await screen.findByRole('button', { name: i18n.t('ledger.booksDesk.folders.find') }))
    expect(screen.getByRole('searchbox')).toHaveFocus()
    const folder = screen.getByRole('button', { name: /^Personnel/ })
    const dataTransfer = { types: ['Files'], files: [new File(['paper'], 'paper.pdf')] }
    expect(fireEvent.dragOver(folder, { dataTransfer })).toBe(false)
    expect(fireEvent.drop(folder, { dataTransfer })).toBe(false)
    expect(file).not.toHaveBeenCalled()
  })

  it('files a book dragged from the list onto a rail folder, leaving its inbox state alone', async () => {
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 50, offset: 0 })
    vi.mocked(api.listBookFolders).mockResolvedValue([{ ...FOLDER, count: 0 }])
    vi.spyOn(api, 'addBookToFolder').mockResolvedValue(undefined)
    const qc = mount()
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    const data = new Map<string, string>()
    const dataTransfer = {
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      get types() { return [...data.keys()] },
      setDragImage: vi.fn(),
      effectAllowed: 'all',
      dropEffect: 'none',
    }
    fireEvent.dragStart(await screen.findByRole('button', { name: /GS-7/ }), { dataTransfer })
    const folder = (await screen.findByRole('button', { name: /^Personnel/ })).closest('[data-folder-id] > div')!
    fireEvent.dragOver(folder, { dataTransfer })
    fireEvent.drop(folder, { dataTransfer })
    await waitFor(() => expect(api.addBookToFolder).toHaveBeenCalledWith(7, 3))
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books', 'folders'] }))
    expect(api.markBookInboxDone).not.toHaveBeenCalled()
  })
  it('switches scope without mixing recipient inbox with record direction', async () => {
    mount()
    await waitFor(() => expect(api.listBooks).toHaveBeenCalledWith(expect.objectContaining({ inbox: 'received' })))
    await userEvent.click(screen.getByRole('button', { name: 'Outgoing' }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ inbox: 'sent' })))
    await userEvent.click(screen.getByRole('button', { name: 'Archived' }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ inbox: 'archived' })))
  })

  it('retries a failed Record open in place and refreshes its read date only after acknowledgement', async () => {
    const opened = { ...BOOK, my_inbox: { ...BOOK.my_inbox!, read_at: '2026-10-15T09:00:00Z' } }
    vi.spyOn(api, 'getBook').mockResolvedValueOnce(BOOK).mockResolvedValue(opened)
    vi.mocked(postApi.source).mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Offline'))
    const qc = mount('/ledger?tab=books&workspace=records&book=7')
    qc.setQueryData(['book-post', 'list', 1], [])
    qc.setQueryData(['notifications', 'counts'], { unread: 1 })
    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByText('Not opened yet')).toBeVisible()
    expect(postApi.source).toHaveBeenCalledExactlyOnceWith(7)
    expect(qc.getQueryState(['notifications', 'counts'])?.isInvalidated).toBe(false)
    await userEvent.click(retry)
    await waitFor(() => expect(screen.queryByText('Not opened yet')).not.toBeInTheDocument())
    expect(screen.getByRole('heading', { name: BOOK.subject! })).toBeVisible()
    expect(postApi.source).toHaveBeenCalledTimes(2)
    expect(postApi.source).toHaveBeenLastCalledWith(7)
    expect(qc.getQueryState(['book-post', 'list', 1])?.isInvalidated).toBe(true)
    expect(qc.getQueryState(['notifications', 'counts'])?.isInvalidated).toBe(true)
    expect(retry).not.toBeInTheDocument()
  })

  it('opens and marks read without refetching the list, showing list metadata before detail arrives', async () => {
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 50, offset: 0 })
    // The app's ES2023 lib does not expose Promise.withResolvers.
    let resolveBook!: (book: BookRead) => void
    vi.spyOn(api, 'getBook').mockImplementation(() => new Promise((resolve) => { resolveBook = resolve }))
    const qc = mount()
    const invalidate = vi.spyOn(qc, 'invalidateQueries')
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    expect(screen.getByRole('heading', { name: BOOK.subject! })).toBeInTheDocument()
    await waitFor(() => expect(api.getBook).toHaveBeenCalledWith(7, undefined, { markRead: false }))
    resolveBook({ ...BOOK, versions: [{ id: 1, version_no: 1, document_id: 73, status: 'none', trigger: 'create', has_fields: false, created_at: BOOK.created_at, manager_sig_embedded: false }], my_inbox: { ...BOOK.my_inbox!, read_at: '2026-10-15T09:00:00Z' } })
    expect(await screen.findByRole('document')).toHaveAttribute('data-url', expect.stringContaining('/documents/73/download'))
    expect(screen.getByRole('link', { name: 'Open in Records' })).toHaveAttribute('href', '/books/7')
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books', 'inbox-summary'] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['notifications', 'counts'] })
    expect(api.listBooks).toHaveBeenCalledTimes(1)
    expect(qc.getQueryData<{ items: BookRead[] }>(['books', 'routing', 'incoming', '', '-date', 0, null])?.items[0].my_inbox?.read_at).toBeTruthy()
  })

  it.each(['toolbar', 'browser'])('opens a book over the list and %s Back restores scope, search, scroll and focus', async (back) => {
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 50, offset: 0 })
    vi.spyOn(api, 'getBook').mockResolvedValue(BOOK)
    mount('/ledger?tab=books&scope=incoming')
    await userEvent.type(screen.getByRole('searchbox'), 'Staff')
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Staff' })))
    const row = await screen.findByRole('button', { name: /GS-7/ })
    const scroller = row.closest('ul')!.parentElement!
    fireEvent.scroll(scroller, { target: { scrollTop: 180 } })
    await userEvent.click(row)
    expect(screen.getByLabelText('URL').textContent).toContain('book=7')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    // Expand only widens the document; it is not a history step.
    await userEvent.click(await screen.findByRole('button', { name: 'Expand' }))
    expect(screen.getByLabelText('URL').textContent).toContain('view=reader')
    expect(screen.queryByRole('complementary', { name: 'Details' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: back === 'toolbar' ? 'Back to books' : 'Browser Back' }))
    expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&scope=incoming')
    expect(screen.getByRole('searchbox')).toHaveValue('Staff')
    const restored = screen.getByRole('button', { name: /GS-7/ })
    expect(restored).toHaveAttribute('aria-current', 'true')
    expect(restored).toHaveFocus()
    expect(scroller.scrollTop).toBe(180)
  })

  it.each([false, true])('returns to Incoming without opening the next record after completion (expanded=%s)', async (expanded) => {
    const nextBook = { ...BOOK, id: 8, ref_number: 'GS-8', subject: 'Next instruction' }
    vi.mocked(api.listBooks).mockResolvedValueOnce({ items: [BOOK, nextBook], total: 2, limit: 50, offset: 0 })
    // Keep the invalidation fetch pending to prove the queue updates locally.
    vi.mocked(api.listBooks).mockImplementation(() => new Promise(() => {}))
    vi.spyOn(api, 'getBook').mockImplementation(async (id) => id === BOOK.id ? BOOK : nextBook)
    vi.mocked(api.markBookInboxDone).mockResolvedValue({ ...BOOK.my_inbox!, done_at: '2026-10-15T10:00:00Z', read_at: '2026-10-15T09:00:00Z' })
    mount()
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    if (expanded) await userEvent.click(await screen.findByRole('button', { name: 'Expand' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as done' }))
    await waitFor(() => expect(api.markBookInboxDone).toHaveBeenCalledWith(7))
    expect(await screen.findByRole('button', { name: /GS-8/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /GS-7/ })).not.toBeInTheDocument()
    expect(api.getBook).not.toHaveBeenCalledWith(8, undefined, expect.anything())
  })

  it('refreshes a cached destination scope after marking read on the next queue book', async () => {
    const nextBook = { ...BOOK, id: 8, ref_number: 'GS-8', subject: 'Next instruction', my_inbox: { ...BOOK.my_inbox!, read_at: '2026-10-15T09:00:00Z' } }
    let done = false
    vi.mocked(api.listBooks).mockImplementation(async ({ inbox } = {}) => {
      const items = inbox === 'done' ? (done ? [BOOK] : []) : done ? [nextBook] : [BOOK, nextBook]
      return { items, total: items.length, limit: 50, offset: 0 }
    })
    vi.spyOn(api, 'getBook').mockImplementation(async (id) => id === BOOK.id ? BOOK : nextBook)
    vi.mocked(api.markBookInboxDone).mockImplementation(async () => {
      done = true
      return { ...BOOK.my_inbox!, done_at: '2026-10-15T10:00:00Z' }
    })
    mount('/ledger?tab=books&scope=done')
    await screen.findByText('No books marked done')
    await userEvent.click(screen.getByRole('button', { name: 'Incoming' }))
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Mark as done' }))
    await userEvent.click(await screen.findByRole('button', { name: /GS-8/ }))
    await screen.findByRole('heading', { name: 'Next instruction' })
    await userEvent.click(screen.getByRole('button', { name: 'Back to books' }))
    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(await screen.findByRole('button', { name: /GS-7/ })).toBeInTheDocument()
  })

  it('undoes done in Done and returns the book to Incoming', async () => {
    let done = true
    vi.mocked(api.listBooks).mockImplementation(async ({ inbox } = {}) => {
      const items = inbox === 'done' ? (done ? [{ ...BOOK, my_inbox: { ...BOOK.my_inbox!, done_at: '2026-10-15T10:00:00Z' } }] : []) : done ? [] : [BOOK]
      return { items, total: items.length, limit: 50, offset: 0 }
    })
    vi.spyOn(api, 'getBook').mockImplementation(async () => ({ ...BOOK, my_inbox: { ...BOOK.my_inbox!, done_at: done ? '2026-10-15T10:00:00Z' : null } }))
    vi.mocked(api.undoBookInboxDone).mockImplementation(async () => { done = false; return BOOK.my_inbox! })
    mount('/ledger?tab=books&scope=done')
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    await userEvent.click(await screen.findByRole('button', { name: 'Undo done' }))
    await waitFor(() => expect(api.undoBookInboxDone).toHaveBeenCalledWith(7))
    // The last book left the scope, so the view falls back to the list and focus to the scope tab.
    await waitFor(() => expect(screen.getByLabelText('URL').textContent).not.toContain('book='))
    expect(screen.queryByRole('button', { name: /GS-7/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: 'Incoming' }))
    expect(await screen.findByRole('button', { name: /GS-7/ })).toBeInTheDocument()
  })

  it('labels each purpose separately from the confidentiality mark', async () => {
    const purposes = ['info', 'action', 'reply', 'circulate'] as const
    vi.mocked(api.listBooks).mockResolvedValue({
      items: purposes.map((purpose, index) => ({ ...BOOK, id: index + 1, ref_number: `GS-${index + 1}`, confidentiality: 'secret', my_inbox: { ...BOOK.my_inbox!, purpose } })),
      total: 4, limit: 50, offset: 0,
    })
    mount()
    for (const [index, label] of ['For information', 'For action', 'For reply', 'For circulation'].entries()) {
      const row = await screen.findByRole('button', { name: new RegExp(`GS-${index + 1}`) })
      const mark = within(row).getByText(label)
      expect(mark.closest('[data-testid="confidentiality-mark"]')).toBeNull()
      expect(within(row).getByTestId('confidentiality-mark')).toHaveTextContent('Secret')
    }
  })

  it('searches locally first, then tags hits across all Records when requested', async () => {
    const done = { ...BOOK, id: 8, ref_number: 'GS-8', my_inbox: { ...BOOK.my_inbox!, read_at: '2026-10-13T09:00:00Z', done_at: '2026-10-14T09:00:00Z' } }
    const sent = { ...BOOK, id: 9, ref_number: 'GS-9', my_inbox: null }
    vi.mocked(api.listBooks).mockImplementation(async ({ inbox } = {}) => {
      const items = inbox === 'any' ? [done, sent] : [BOOK]
      return { items, total: items.length, limit: 50, offset: 0 }
    })
    mount()
    const box = await screen.findByRole('searchbox', { name: 'Search books' })
    await userEvent.type(box, 'Staff')
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ inbox: 'received', q: 'Staff' })))
    await userEvent.click(screen.getByRole('checkbox', { name: i18n.t('ledger.desk.broader') }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ inbox: 'any', q: 'Staff', sort: '-date' })))
    expect(await screen.findByText('2 results across all books')).toHaveAttribute('role', 'status')
    // Place tag plus my own state: both read "Done".
    expect(within(screen.getByRole('button', { name: /GS-8/ })).getAllByText('Done')).toHaveLength(2)
    expect(within(screen.getByRole('button', { name: /GS-9/ })).getByText('Outgoing')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Incoming' })).not.toHaveAttribute('aria-current')
    box.focus()
    await userEvent.keyboard('{Escape}')
    expect(box).toHaveValue('')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Incoming' })).toHaveAttribute('aria-current', 'page'))
    expect(await screen.findByRole('button', { name: /GS-7/ })).toBeInTheDocument()
  })

  it('shows an outgoing book with its recipients, my note and their read/done progress', async () => {
    const recipient = (id: number, name: string, extra: object = {}) => ({
      id, user_id: id, user_name: name, sent_by_user_id: 1, purpose: 'action' as const, note: 'Count by Thursday',
      created_at: '2026-10-12T09:00:00Z', can_recall: true, ...extra,
    })
    vi.mocked(api.listBooks).mockResolvedValue({
      // I also received this book (my_inbox set): the Outgoing tab still shows my send.
      items: [{ ...BOOK, priority: 'High', signer_name: 'Juma Saadi', recipients: [
        recipient(2, 'Khalid', { read_at: '2026-10-12T10:00:00Z', done_at: '2026-10-12T11:00:00Z' }),
        recipient(3, 'Salim', { read_at: '2026-10-12T10:00:00Z' }),
        recipient(4, 'Aisha'),
        { ...recipient(5, 'Forwarded'), sent_by_user_id: 2 },
      ] }],
      total: 1, limit: 50, offset: 0,
    })
    mount('/ledger?tab=books&scope=outgoing')
    const row = await screen.findByRole('button', { name: /GS-7/ })
    expect(row).toHaveTextContent('Khalid +2')
    expect(row).not.toHaveTextContent('Forwarded')
    expect(row).toHaveTextContent('Count by Thursday')
    expect(row).toHaveTextContent('Juma Saadi')
    expect(row).toHaveTextContent('Urgent')
    expect(within(row).getByText('Opened by 2 of 3')).toBeInTheDocument()
    expect(within(row).getByText('Done by 1 of 3')).toBeInTheDocument()
  })
})

describe('New book from the Books desk', () => {
  const NEW_BOOK_CAPS = ['books.ledger', 'documents.generate', 'books.service.General Book', 'books.create', 'books.edit']

  it.each(NEW_BOOK_CAPS)('is not offered without %s', async (missing) => {
    session.caps = NEW_BOOK_CAPS.filter((capability) => capability !== missing)
    mount()
    await screen.findByRole('searchbox', { name: 'Search books' })
    expect(screen.queryByRole('link', { name: 'New book' })).not.toBeInTheDocument()
  })

  it('is not offered to a scoped role', async () => {
    session.caps = NEW_BOOK_CAPS
    session.scopedRole = 'fleet_reporter'
    mount()
    await screen.findByRole('searchbox', { name: 'Search books' })
    expect(screen.queryByRole('link', { name: 'New book' })).not.toBeInTheDocument()
  })

  it.each([['desktop', false], ['phone', true]] as const)('opens the General Book service on %s, keeping the folder and sort out of the URL', async (_surface, mobile) => {
    session.caps = NEW_BOOK_CAPS
    vi.mocked(useIsMobile).mockReturnValue(mobile)
    mount('/ledger?tab=books&folder=3&sort=ref')
    await userEvent.click(await screen.findByRole('link', { name: 'New book' }))
    expect(screen.getByLabelText('Path')).toHaveTextContent('/services/general_book')
    expect(screen.getByLabelText('URL')).toBeEmptyDOMElement()
    expect(JSON.parse(screen.getByLabelText('Router state').textContent ?? '')).toEqual({
      booksLedgerReturn: { scope: 'incoming', folder: 3, sort: 'ref' },
    })
  })
})

describe('Books routing desk (Arabic)', () => {
  beforeAll(async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
  })
  afterAll(async () => {
    await i18n.changeLanguage('en')
  })

  /** Visible text plus every accessible name, title and placeholder, with Latin refs and key caps removed. */
  function rendered(root: HTMLElement): string {
    const attributes = Array.from(root.querySelectorAll('[aria-label], [title], [placeholder]'))
      .flatMap((node) => ['aria-label', 'title', 'placeholder'].map((name) => node.getAttribute(name) ?? ''))
    const keys = Array.from(root.querySelectorAll('kbd'), (node) => node.textContent ?? '')
    return keys.reduce((text, key) => text.replace(key, ''), [root.textContent, ...attributes].join(' ')).replace(/GS-\d+/g, '')
  }

  it('uses Arabic folder details, filing metadata and a right-to-left share dialog', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([{
      ...FOLDER, name: 'شؤون الموظفين', team: true, shared_departments: ['العمليات'],
      shared_users: [{ id: 2, name: 'Aisha', name_ar: 'عائشة', title: 'HR officer', title_ar: 'مسؤولة الموارد البشرية' }],
    }])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{
      ...BOOK, subject: 'تعليمات الموظفين', filed_by_name: 'Aisha', filed_by_name_ar: 'عائشة', filed_at: '2026-10-15T08:30:00Z',
      my_inbox: { ...BOOK.my_inbox!, sent_by_name_ar: 'خالد' },
    }], total: 1, limit: 50, offset: 0 })
    vi.spyOn(api, 'getBookFolderShareOptions').mockResolvedValue({
      departments: ['العمليات'],
      users: [{ id: 2, name: 'Aisha', name_ar: 'عائشة', title: 'HR officer', title_ar: 'مسؤولة الموارد البشرية', department: 'العمليات' }],
    })
    mount('/ledger?tab=books&folder=3')
    const header = (await screen.findByRole('heading', { name: 'شؤون الموظفين' })).closest('header')!
    expect(header).toHaveTextContent(/تمت المشاركة مع:.*عائشة.*قسم.*العمليات/)
    expect(await screen.findByRole('button', { name: /GS-7/ })).toHaveTextContent('أضافه \u2068عائشة\u2069 · 15/10/2026')
    await userEvent.click(screen.getByRole('button', { name: 'مشاركة' }))
    const dialog = await screen.findByRole('dialog', { name: 'مشاركة مجلد الفريق' })
    expect(dialog).toHaveAttribute('dir', 'rtl')
    expect(await within(dialog).findByRole('checkbox', { name: 'عائشة مسؤولة الموارد البشرية' })).toBeChecked()
    expect(rendered(dialog)).not.toMatch(/[A-Za-z]/)
  })

  it('renders the list and the open book without any English', async () => {
    const arabic = { ...BOOK, subject: 'تعليمات الموظفين', confidentiality: 'secret' as const, versions: [{ id: 1, version_no: 1, document_id: 73, status: 'none', trigger: 'create', has_fields: false, created_at: BOOK.created_at, manager_sig_embedded: false }] }
    const purposes = ['info', 'action', 'reply', 'circulate'] as const
    const items = purposes.map((purpose, index) => ({
      ...arabic, id: index + 1, ref_number: `GS-${index + 1}`,
      my_inbox: { ...BOOK.my_inbox!, purpose, sent_by_name_ar: 'خالد', note: 'يرجى التنفيذ', read_at: index ? '2026-10-13T09:00:00Z' : null, done_at: index === 2 ? '2026-10-14T09:00:00Z' : null },
    }))
    vi.mocked(api.listBooks).mockResolvedValue({ items, total: 4, limit: 50, offset: 0 })
    vi.spyOn(api, 'getBook').mockImplementation(async (id) => items[id - 1])
    mount()
    const desk = screen.getByRole('region', { name: 'المراسلات' })
    await screen.findByRole('button', { name: /GS-1/ })
    for (const label of ['للاطلاع', 'للتنفيذ', 'للإفادة', 'للتعميم']) expect(within(desk).getByText(label)).toBeInTheDocument()
    expect(rendered(desk)).not.toMatch(/[A-Za-z]/)
    await userEvent.click(screen.getByRole('button', { name: /GS-2/ }))
    await screen.findByRole('button', { name: 'العودة إلى الكتب' })
    await screen.findByRole('complementary', { name: 'التفاصيل' })
    expect(rendered(desk)).not.toMatch(/[A-Za-z]/)
  })
})
