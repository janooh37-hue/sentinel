import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import ar from '@/locales/ar.json'
import type { BookFolderRead, BookRead } from '@/lib/api'

const session = vi.hoisted(() => ({ caps: [] as string[], scopedRole: null as string | null }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ status: 'authed', user: { id: 1, role: 'employee', scoped_role: session.scopedRole } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (capability: string) => session.caps.includes(capability) }) }))
vi.mock('@/pages/books/RecordPaperViewer', () => ({
  default: ({ papers }: { papers: { url: string }[] }) => <div role="document" data-url={papers[0]?.url} />,
}))
import { api, ApiError } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import { postApi, type PostDetail, type PostRow } from './post/postApi'
import { LedgerPage } from './LedgerPage'
// Load the lazy desk up front, so the first test does not wait on its import.
import './post/PostDesk'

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
}

const FOLDER: BookFolderRead = {
  id: 3, name: 'Personnel', team: false, count: 2, can_manage: true, retains_audience: false,
  created_by_name: 'Khalid', created_by_name_ar: 'خالد',
  everyone: false, shared_users: [], shared_departments: [],
}

const DIRECTORY = { mine: ['Finance'], inbox: ['Finance'], people: [], departments: ['Finance'], department_names: { Finance: 'Finance' }, department_labels: { Finance: 'المالية' }, assignment_alerts: 0, direct_oversight: false }
const boxes: string[] = []
let mail: PostRow[] = []

/** A Record sent from its quick menu. It has no department and may predate the desk. */
function sent(extra: Partial<PostRow> = {}): PostRow {
  return {
    id: 42, ref: 'COR-2026-00042', subject: 'Staff instruction', kind: 'new', revision: 1,
    sender: { id: 1, name: 'Khalid', name_ar: 'خالد' }, recipients: [{ id: 2, name: 'Aisha', name_ar: 'عائشة' }],
    parent_id: null, parent_ref: null, updated_at: '2026-10-12T09:00:00Z', read_at: null, done_at: null,
    revoked: false, has_files: true, preview: 'Count by Thursday', department: null, departments: [],
    level: 'general', priority: 'normal', state: 'released', reviewer_id: null, previous: true,
    record: { book_id: 7, ref: 'GS-7', purpose: 'action', confidentiality: 'general', urgent: false, recipients: 2, opened: 1, done: 0 }, ...extra,
  }
}
function detail(row: PostRow): PostDetail {
  return {
    ...row, body_html: 'Count by Thursday', files: [], history: [], tracking: [], routing: null, target_recipients: [],
    links: [{ book_id: 7, version_id: 1, ref: 'GS-7', subject: 'Staff instruction', access: 'full' }],
    permissions: { mark_done: row.sender.id !== 1 }, reply: { can_reply: true, can_forward: true },
  } as unknown as PostDetail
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

function mount(url = '/ledger?tab=books'): QueryClient {
  const qc = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={qc}><MemoryRouter initialEntries={[url]}><LedgerPage /><RouterControls /></MemoryRouter></QueryClientProvider>)
  return qc
}
beforeEach(() => {
  session.caps = []
  session.scopedRole = null
  vi.spyOn(api, 'listBooks').mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
  vi.spyOn(api, 'listBookFolders').mockResolvedValue([])
  vi.spyOn(api, 'listBookRecipients').mockResolvedValue([])
  vi.spyOn(api, 'getBookThread').mockResolvedValue([])
  vi.spyOn(api, 'getBook').mockResolvedValue(BOOK)
  vi.spyOn(postApi, 'source').mockResolvedValue(undefined)
  vi.spyOn(postApi, 'sourceOf').mockResolvedValue({ post_id: null })
  boxes.length = 0
  mail = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input), 'http://desk.test')
    if (url.pathname.endsWith('/org/directory')) return Response.json(DIRECTORY)
    if (url.pathname.endsWith('/book-post')) {
      boxes.push(url.search)
      return Response.json({ items: mail, total: mail.length, unread: 0 })
    }
    if (/\/book-post\/42(\/open)?$/.test(url.pathname)) return Response.json(detail(mail[0]))
    if (url.pathname.endsWith('/tasks/42')) return Response.json({ departments: [], personal_archive_action: 'archive' })
    return Response.json([])
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear() })

describe('Books Ledger desk', () => {
  it.each([
    ['scope=incoming', 'box=inbox'], ['scope=done&sort=ref', 'box=done'], ['scope=outgoing', 'box=sent'],
    ['scope=archived', 'box=archived'], ['workspace=records', 'box=inbox'], ['scope=incoming&folder=3', 'folder=3'],
  ])('opens the former Records link %s in the one desk', async (link, place) => {
    mount(`/ledger?tab=books&${link}`)
    await waitFor(() => expect(screen.getByLabelText('URL').textContent).toBe(`?tab=books&${place}`))
    expect(await screen.findByRole('navigation', { name: 'Inbox' })).toBeInTheDocument()
    expect(screen.queryByText(/Previous correspondence|Record folders/)).not.toBeInTheDocument()
  })

  it('lists a Record sent from its menu with its reference, purpose and progress', async () => {
    mail = [sent()]
    mount('/ledger?tab=books&box=sent')
    const row = await screen.findByRole('button', { name: /Staff instruction/ })
    expect(boxes.at(-1)).toContain('scope=sent')
    expect(row).toHaveTextContent('Aisha')
    expect(row).toHaveTextContent('GS-7')
    expect(row).not.toHaveTextContent('COR-2026-00042')
    expect(within(row).getByText('For action')).toBeInTheDocument()
    expect(within(row).getByText('Opened by 1 of 2')).toBeInTheDocument()
    expect(within(row).getByText('Done by 0 of 2')).toBeInTheDocument()
  })

  it.each([['received', 2, 1], ['sent', 1, 0]])('shows the paper of a %s Record and records only a recipient opening', async (_case, sender, openings) => {
    vi.mocked(api.getBook).mockResolvedValue({ ...BOOK, can_send: true, versions: [{ id: 1, version_no: 1, document_id: 73, status: 'none', trigger: 'create', has_fields: false, created_at: BOOK.created_at, manager_sig_embedded: false }] })
    mail = [sent({ sender: { id: sender, name: 'Khalid', name_ar: null } })]
    const qc = mount('/ledger?tab=books&box=inbox')
    await userEvent.click(await screen.findByRole('button', { name: /Staff instruction/ }))
    expect(await screen.findByRole('document')).toHaveAttribute('data-url', expect.stringContaining('/documents/73/download'))
    await qc.invalidateQueries({ queryKey: ['books'] })
    expect(postApi.source).toHaveBeenCalledTimes(openings)
    expect(screen.getByRole('link', { name: 'Open in Records' })).toHaveAttribute('href', '/books/7')
    // The Record is on the page, so it is not also offered as a linked Record.
    expect(screen.queryByText('Linked Records')).not.toBeInTheDocument()
    // Forwarding is the same quick send as in Records, not a new message.
    vi.spyOn(api, 'listRecipientCandidates').mockResolvedValue([])
    await userEvent.click(screen.getByRole('button', { name: 'Forward' }))
    expect(await screen.findByRole('dialog', { name: i18n.t('books.send.title') })).toBeInTheDocument()
    expect(screen.getByLabelText('URL')).toHaveTextContent('post=42')
  })

  it('keeps the paper hidden until its opening is recorded', async () => {
    mail = [sent({ sender: { id: 2, name: 'Khalid', name_ar: null } })]
    vi.mocked(postApi.source).mockRejectedValueOnce(new Error('Offline'))
    mount('/ledger?tab=books&box=inbox&post=42')
    await waitFor(() => expect(postApi.source).toHaveBeenCalledTimes(1))
    const retry = await screen.findByRole('button', { name: /try again|retry/i })
    expect(api.getBook).not.toHaveBeenCalled()
    await userEvent.click(retry)
    expect(await screen.findByRole('link', { name: 'Open in Records' })).toBeInTheDocument()
    expect(postApi.source).toHaveBeenCalledTimes(2)
  })

  it('opens a filed Record as the correspondence that sent it', async () => {
    mail = [sent()]
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 40, offset: 0 })
    vi.mocked(postApi.sourceOf).mockResolvedValue({ post_id: 42 })
    mount('/ledger?tab=books&folder=3')
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    await waitFor(() => expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3&post=42'))
    await userEvent.click(await screen.findByRole('button', { name: 'Back to list' }))
    expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3')
    await waitFor(() => expect(screen.getByRole('button', { name: /GS-7/ })).toHaveFocus())
  })

  it('returns to the folder in one step after reading several filed Records', async () => {
    mail = [sent()]
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK, { ...BOOK, id: 8, ref_number: 'GS-8' }], total: 2, limit: 40, offset: 0 })
    vi.mocked(postApi.sourceOf).mockImplementation(async (id) => ({ post_id: id === 7 ? 42 : null }))
    mount('/ledger?tab=books&folder=3')
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    await waitFor(() => expect(screen.getByLabelText('URL')).toHaveTextContent('post=42'))
    expect(screen.getByRole('button', { name: /GS-7/ })).toHaveAttribute('aria-current', 'true')
    await userEvent.click(screen.getByRole('button', { name: /GS-8/ }))
    await waitFor(() => expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3&book=8'))
    await userEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3')
  })

  it('does not show the paper when its correspondence cannot be looked up', async () => {
    mail = [sent()]
    vi.mocked(postApi.sourceOf).mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ post_id: 42 })
    mount('/ledger?tab=books&box=inbox&book=7')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(api.getBook).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('ledger.booksDesk.retry') }))
    await waitFor(() => expect(screen.getByLabelText('URL')).toHaveTextContent('post=42'))
  })

  it.each([
    ['a send of it arrives', () => vi.mocked(postApi.sourceOf).mockResolvedValue({ post_id: 42 })],
    ['a refresh fails', () => vi.mocked(postApi.sourceOf).mockRejectedValue(new Error('Offline'))],
  ])('keeps a note being written about an open Record when %s', async (_case, change) => {
    mail = [sent()]
    vi.mocked(api.getBook).mockResolvedValue({ ...BOOK, can_send: true })
    vi.spyOn(api, 'listRecipientCandidates').mockResolvedValue([])
    const qc = mount('/ledger?tab=books&box=inbox&book=7')
    await userEvent.click(await screen.findByRole('button', { name: 'Send' }))
    const note = within(await screen.findByRole('dialog', { name: i18n.t('books.send.title') })).getByRole('textbox', { name: /note/i })
    await userEvent.type(note, 'Count again')
    change()
    await qc.invalidateQueries({ queryKey: ['book-post'] })
    window.dispatchEvent(new Event('visibilitychange'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(note).toBeInTheDocument()
    expect(note).toHaveValue('Count again')
    expect(screen.getByLabelText('URL')).toHaveTextContent('book=7')
  })

  it.each([['its correspondence', 'post=42'], ['its dossier', 'book=7']])('removes a deleted Record from %s but keeps it through an outage', async (_place, open) => {
    mail = [sent()]
    const qc = mount(`/ledger?tab=books&box=sent&${open}`)
    const link = { name: 'Open in Records' }
    expect(await screen.findByRole('link', link)).toBeInTheDocument()
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
    await qc.invalidateQueries({ queryKey: ['books', 'detail'] })
    expect(screen.getByRole('link', link)).toBeInTheDocument()
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(404, 'BOOK_NOT_FOUND', 'Not found'))
    await qc.invalidateQueries({ queryKey: ['books', 'detail'] })
    await waitFor(() => expect(screen.queryByRole('link', link)).not.toBeInTheDocument())
    expect(qc.getQueryData(['books', 'detail', 7, null])).toBeUndefined()
  })

  it('files a routed Record send in Record and department folders', async () => {
    mail = [sent({ department: 'Finance', previous: false })]
    mount('/ledger?tab=books&box=sent&post=42')
    expect(await screen.findByRole('button', { name: 'File in folders' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'File in department folders' })).toBeInTheDocument()
  })

  it('dates a filing by the day in Dubai', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{ ...BOOK, filed_by_name: 'Khalid', filed_at: '2026-10-15T21:00:00Z' }], total: 1, limit: 40, offset: 0 })
    mount('/ledger?tab=books&folder=3')
    expect(await screen.findByRole('button', { name: /GS-7/ })).toHaveTextContent('16/10/2026')
  })

  it('marks an urgent Record in its folder', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{ ...BOOK, priority: 'High' }], total: 1, limit: 40, offset: 0 })
    mount('/ledger?tab=books&folder=3')
    expect(await screen.findByRole('button', { name: /GS-7/ })).toHaveTextContent(i18n.t('ledger.desk.high'))
  })

  it('refreshes the Record after it is marked done here', async () => {
    mail = [sent({ sender: { id: 2, name: 'Khalid', name_ar: null } })]
    const qc = mount('/ledger?tab=books&box=inbox&post=42')
    await screen.findByRole('link', { name: 'Open in Records' })
    const reads = vi.mocked(api.getBook).mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: /mark (as )?done/i }))
    await waitFor(() => expect(vi.mocked(api.getBook).mock.calls.length).toBeGreaterThan(reads))
    qc.clear()
  })

  it('keeps a link to the Record of a recalled send', async () => {
    mail = [sent({ revoked: true })]
    mount('/ledger?tab=books&box=sent&post=42')
    expect(await screen.findByText('Linked Records')).toBeInTheDocument()
  })

  it('marks an urgent or secret Record in its row', async () => {
    mail = [sent({ record: { ...sent().record!, urgent: true, confidentiality: 'secret' } })]
    mount('/ledger?tab=books&box=sent')
    const row = await screen.findByRole('button', { name: /Staff instruction/ })
    expect(row).toHaveTextContent(i18n.t('ledger.desk.high'))
    expect(within(row).getByTestId('confidentiality-mark')).toBeInTheDocument()
  })

  it('opens a Record that was never sent beside its folder', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [BOOK], total: 1, limit: 40, offset: 0 })
    mount('/ledger?tab=books&folder=3')
    await userEvent.click(await screen.findByRole('button', { name: /GS-7/ }))
    expect(await screen.findByRole('article', { name: 'Staff instruction' })).toBeInTheDocument()
    expect(postApi.source).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('ledger.post.writeWithBook') }))
    expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3&post=book%3A7')
    await userEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3')
  })

  it('keeps folders closed until opened, then remembers it for this person', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    mount()
    const toggle = await screen.findByRole('button', { name: 'Settings' })
    await waitFor(() => expect(api.listBookFolders).toHaveBeenCalled())
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', { name: /^Personnel/ })).not.toBeInTheDocument()
    await userEvent.click(toggle)
    expect(await screen.findByRole('button', { name: /^Personnel/ })).toBeVisible()
    cleanup()
    mount()
    expect(await screen.findByRole('button', { name: /^Personnel/ })).toBeVisible()
  })

  it('keeps folders open in the wide rail after they are opened in the drawer', async () => {
    mount()
    await userEvent.click((await screen.findAllByRole('button', { name: /^Inbox/ })).find(item => item.getAttribute('aria-haspopup') === 'dialog')!)
    const drawer = await screen.findByRole('dialog')
    await userEvent.click(within(drawer).getByRole('button', { name: 'Settings' }))
    await userEvent.click(within(drawer).getByRole('button', { name: 'Close' }))
    expect(await screen.findByRole('button', { name: 'Settings' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('shows a filing rule notice while folders are closed', async () => {
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => String(input).includes('/folders/record/rules')
      ? Response.json([{ id: 1, name: 'Permits', folder_id: 3, enabled: false, conditions: [], notice_unread: true, invalidated_at: '2026-10-12T09:00:00Z' }]) : answer(input, init))
    mount()
    expect(await screen.findByRole('button', { name: /^Settings ?1 unread filing rule notice$/ })).toHaveAttribute('aria-expanded', 'false')
  })

  it.each([
    [['Finance'], ['Finance'], false],
    [['Finance'], ['Finance', 'Operations'], true],
    [['Finance', 'HR'], ['Finance'], true],
  ])('keeps the department switch in sight when one department can hide another (writes for %j, shares %j)', async (mine, inbox, visible) => {
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => String(input).includes('/org/directory')
      ? Response.json({ ...DIRECTORY, mine, inbox }) : answer(input, init))
    mount()
    await screen.findAllByRole('button', { name: 'New message' })
    expect(screen.queryAllByRole('combobox', { name: 'Department' })).toHaveLength(visible ? 1 : 0)
    if (!visible) await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    expect(screen.getByRole('combobox', { name: 'Department' })).toBeVisible()
  })

  it('selects a Record folder in place of the box', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    mount('/ledger?tab=books&box=done')
    await userEvent.click(await screen.findByRole('button', { name: 'Settings' }))
    await userEvent.click(await screen.findByRole('button', { name: /^Personnel/ }))
    await waitFor(() => expect(api.listBooks).toHaveBeenLastCalledWith(expect.objectContaining({ folder_id: 3 })))
    expect(screen.getByLabelText('URL').textContent).toBe('?tab=books&folder=3')
    expect(screen.getByRole('button', { name: 'Completed' })).not.toHaveAttribute('aria-current')
  })

  it('files a sent Record by dragging its correspondence onto a Record folder', async () => {
    mail = [sent()]
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.spyOn(api, 'addBookToFolder').mockResolvedValue(undefined)
    mount('/ledger?tab=books&box=sent')
    const data = new Map<string, string>()
    const dataTransfer = {
      setData: (type: string, value: string) => data.set(type, value), getData: (type: string) => data.get(type) ?? '',
      get types() { return [...data.keys()] }, effectAllowed: 'all', dropEffect: 'none',
    }
    fireEvent.dragStart(await screen.findByRole('button', { name: /Staff instruction/ }), { dataTransfer })
    const folder = (await screen.findByRole('button', { name: /^Personnel/ })).closest('[data-folder-id] > div')!
    fireEvent.dragOver(folder, { dataTransfer })
    fireEvent.drop(folder, { dataTransfer })
    await waitFor(() => expect(api.addBookToFolder).toHaveBeenCalledWith(7, 3))
  })

  it('shows the restricted folder audience above its books', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([{
      ...FOLDER, team: true, shared_departments: ['Operations'],
      shared_users: [{ id: 2, name: 'Aisha', name_ar: 'عائشة', title: 'HR officer', title_ar: 'مسؤولة الموارد البشرية' }],
    }])
    mount('/ledger?tab=books&folder=3')
    const header = await screen.findByRole('region', { name: 'Personnel' })
    expect(header).toHaveTextContent('Team')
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

  it('shows who filed a folder book and when', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    vi.mocked(api.listBooks).mockResolvedValue({ items: [{ ...BOOK, filed_by_name: 'Aisha', filed_by_name_ar: 'عائشة', filed_at: '2026-10-15T08:30:00Z' }], total: 1, limit: 50, offset: 0 })
    mount('/ledger?tab=books&folder=3')
    const row = await screen.findByRole('button', { name: /GS-7/ })
    expect(row).toHaveTextContent('Filed by \u2068Aisha\u2069 · 15/10/2026')
  })

  it('creates a personal folder inline with Enter', async () => {
    vi.spyOn(api, 'createBookFolder').mockResolvedValue({ ...FOLDER, id: 4, name: 'Planning', count: 0 })
    mount()
    await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
    await userEvent.click(screen.getByRole('button', { name: 'New personal folder' }))
    const input = screen.getByRole('textbox', { name: 'Folder name' })
    await userEvent.type(input, 'Planning{Enter}')
    await waitFor(() => expect(api.createBookFolder).toHaveBeenCalledWith({ name: 'Planning', team: false }))
  })

  it('rejects device files dropped on a folder without filing', async () => {
    vi.mocked(api.listBookFolders).mockResolvedValue([FOLDER])
    const file = vi.spyOn(api, 'addBookToFolder').mockResolvedValue(undefined)
    mount('/ledger?tab=books&folder=3')
    const folder = await screen.findByRole('button', { name: 'Personnel 2' })
    const dataTransfer = { types: ['Files'], files: [new File(['paper'], 'paper.pdf')] }
    expect(fireEvent.dragOver(folder, { dataTransfer })).toBe(false)
    expect(fireEvent.drop(folder, { dataTransfer })).toBe(false)
    expect(file).not.toHaveBeenCalled()
  })
})

describe('New book from the desk', () => {
  const NEW_BOOK_CAPS = ['books.ledger', 'documents.generate', 'books.service.General Book', 'books.create', 'books.edit']

  // Creating a paper is enough to finish it, so books.edit is not needed.
  it.each(NEW_BOOK_CAPS.filter((capability) => capability !== 'books.edit'))('is not offered without %s', async (missing) => {
    session.caps = NEW_BOOK_CAPS.filter((capability) => capability !== missing)
    mount()
    await screen.findAllByRole('button', { name: 'New message' })
    expect(screen.queryByRole('button', { name: 'Create new' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'New book' })).not.toBeInTheDocument()
  })

  it('is the button itself when nothing else may be created', async () => {
    session.caps = NEW_BOOK_CAPS
    const answer = vi.mocked(globalThis.fetch).getMockImplementation()!
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => String(input).includes('/org/directory')
      ? Response.json({ ...DIRECTORY, mine: [] }) : answer(input, init))
    mount('/ledger?tab=books&folder=3')
    await userEvent.click((await screen.findAllByRole('link', { name: 'New book' }))[0])
    expect(screen.getByLabelText('Path')).toHaveTextContent('/services/general_book')
  })

  it.each([
    ['New book', '/services/general_book'],
    ['New report', '/services/report'],
  ])('%s opens its service, keeping the folder out of the URL', async (name, path) => {
    session.caps = [...NEW_BOOK_CAPS, 'books.service.Report']
    mount('/ledger?tab=books&folder=3')
    await userEvent.click((await screen.findAllByRole('button', { name: 'Create new' }))[0])
    await userEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${name}`) }))
    expect(screen.getByLabelText('Path')).toHaveTextContent(path)
    expect(screen.getByLabelText('URL')).toBeEmptyDOMElement()
    expect(JSON.parse(screen.getByLabelText('Router state').textContent ?? '')).toEqual({
      booksLedgerReturn: { box: 'inbox', folder: 3 },
    })
  })
})

describe('Books Ledger desk (Arabic)', () => {
  beforeAll(async () => {
    i18n.addResourceBundle('ar', 'translation', ar, true, true)
    await i18n.changeLanguage('ar')
  })
  afterAll(async () => {
    await i18n.changeLanguage('en')
  })

  /** Visible text plus every accessible name, title and placeholder, with Latin references removed. */
  function rendered(root: HTMLElement): string {
    const attributes = Array.from(root.querySelectorAll('[aria-label], [title], [placeholder]'))
      .flatMap((node) => ['aria-label', 'title', 'placeholder'].map((name) => node.getAttribute(name) ?? ''))
    return [root.textContent, ...attributes].join(' ').replace(/GS-\d+|COR-[\d-]+/g, '')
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
    const header = await screen.findByRole('region', { name: 'شؤون الموظفين' })
    expect(header).toHaveTextContent(/تمت المشاركة مع:.*عائشة.*قسم.*العمليات/)
    expect(await screen.findByRole('button', { name: /GS-7/ })).toHaveTextContent('أضافه \u2068عائشة\u2069 · 15/10/2026')
    await userEvent.click(screen.getByRole('button', { name: 'مشاركة' }))
    const dialog = await screen.findByRole('dialog', { name: 'مشاركة مجلد الفريق' })
    expect(dialog).toHaveAttribute('dir', 'rtl')
    expect(await within(dialog).findByRole('checkbox', { name: 'عائشة مسؤولة الموارد البشرية' })).toBeChecked()
    expect(rendered(dialog)).not.toMatch(/[A-Za-z]/)
  })

  it('renders the list and an opened Record send without any English', async () => {
    mail = [sent({ subject: 'تعليمات الموظفين' })]
    vi.mocked(api.getBook).mockResolvedValue({ ...BOOK, subject: 'تعليمات الموظفين' })
    mount('/ledger?tab=books&box=sent')
    const desk = await screen.findByRole('region', { name: ar.ledger.post.title })
    await userEvent.click(await within(desk).findByRole('button', { name: /تعليمات الموظفين/ }))
    await screen.findByRole('link', { name: 'فتح في المستندات' })
    expect(rendered(desk).replaceAll('Count by Thursday', '')).not.toMatch(/[A-Za-z]/)
  })
})
