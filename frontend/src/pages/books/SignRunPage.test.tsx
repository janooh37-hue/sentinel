import { useEffect, useEffectEvent, useSyncExternalStore } from 'react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type ApprovalLogItem, type BookRead, type BookVersionRead } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import i18n from '@/lib/i18n'
import { KeyboardShortcutsProvider } from '@/lib/keyboardShortcuts'
import { toast } from '@/lib/toast'
import { installMockIntersectionObserver, setNearPages, setVisiblePages } from '@/test/mockIntersectionObserver'
import { fetchPendingSignatureRun } from '@/lib/approvals'
import { SignRunPage } from './SignRunPage'

const account = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const as = (id: number) => ({ status: 'authed', user: { id, scoped_role: null } })
  return {
    value: as(7),
    subscribe: (tell: () => void) => { listeners.add(tell); return () => { listeners.delete(tell) } },
    switchTo(id: number) { this.value = as(id); listeners.forEach((tell) => tell()) },
  }
})

vi.mock('@/lib/authContext', () => ({
  useAuth: () => useSyncExternalStore(account.subscribe, () => account.value),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
const viewer = vi.hoisted(() => ({ fails: false, slow: false, failPaint: undefined as undefined | (() => void) }))
vi.mock('@/pages/books/RecordPaperViewer', () => ({
  default: function Viewer({ papers, onPaperShown, onOpenFull }: { papers: { url: string }[]; onPaperShown?: (url: string, shown: boolean) => void; onOpenFull: () => void }) {
    const url = papers[0]!.url
    const tell = useEffectEvent((shown: boolean) => onPaperShown?.(url, shown))
    useEffect(() => {
      viewer.failPaint = () => tell(false)
      if (!viewer.slow) tell(!viewer.fails)
    }, [url])
    return <button data-testid="record-paper-viewer" data-url={url} onClick={onOpenFull}>Full preview</button>
  },
}))
vi.mock('@/lib/pdfDocCache', () => ({
  leasePdfUrl: async () => ({
    doc: {
      numPages: 4,
      getPage: async () => ({
        getViewport: () => ({ width: 100, height: 200 }),
        render: () => ({ promise: Promise.resolve() }),
        cleanup: vi.fn(),
      }),
    },
    release: vi.fn(),
  }),
}))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      myCapabilities: vi.fn(),
      listApprovalLog: vi.fn(),
      getBook: vi.fn(),
      getBookVersionFields: vi.fn(),
      signBook: vi.fn(),
      getSigningClosing: vi.fn(),
      decideBook: vi.fn(),
      forwardToBranch: vi.fn(),
      listBranchCandidates: vi.fn(),
    },
  }
})

function row(overrides: Partial<ApprovalLogItem>): ApprovalLogItem {
  return {
    book_id: 1,
    ref_number: 'HR-0001',
    subject: 'First paper',
    category_name_ar: null,
    category_name_en: null,
    status: 'pending',
    record_status: 'pending',
    priority: 'Normal',
    submitted_by_user_id: 9,
    submitted_by_name: 'Submitter',
    doc_manager_user_id: null,
    doc_manager_name: null,
    approver_name: null,
    reviewer_names: [],
    submitted_at: '2026-08-01T09:00:00+00:00',
    decided_at: null,
    outcome_unseen: false,
    verdict: null,
    document_id: 111,
    version_id: 11,
    version_no: 1,
    assignment_version_no: 1,
    assigned_signer_user_id: 7,
    access_scope: 'full',
    ...overrides,
  }
}

const items = [
  row({ book_id: 1, ref_number: 'HR-0001', subject: 'First paper', version_id: 11, document_id: 111 }),
  row({ book_id: 2, ref_number: 'HR-0002', subject: 'Second paper', version_id: 12, document_id: 112 }),
]

function version(id: number, versionNo: number, overrides: Partial<BookVersionRead> = {}): BookVersionRead {
  return {
    id,
    version_no: versionNo,
    trigger: 'document_generated',
    status: 'pending',
    template_id: 'General Book',
    document_id: 100 + id,
    has_fields: true,
    created_at: '2026-11-01T09:00:00',
    submitted_at: '2026-11-01T09:00:00',
    manager_sig_embedded: false,
    approval_steps: [{
      id: id * 10,
      step_order: 0,
      stage_label: 'Approve',
      assignee_user_id: 7,
      state: 'pending',
      note: null,
      decided_at: null,
      kind: 'approver',
    }],
    retained_decisions: [],
    ...overrides,
  } as BookVersionRead
}

function bookFor(item: ApprovalLogItem, overrides: Partial<BookRead> = {}): BookRead {
  const id = item.version_id ?? 1
  const docId = item.document_id ?? 100 + id
  const current = version(id, item.version_no ?? 1, { document_id: docId })
  return {
    id: item.book_id,
    ref_number: item.ref_number,
    category_id: 'GS',
    subject: item.subject,
    direction: 'outgoing',
    stamp_style: null,
    created_at: '2026-11-01T09:00:00',
    deleted_at: null,
    priority: 'Normal',
    approval_state: 'pending',
    access_scope: 'full',
    confidentiality: 'general',
    can_write: false,
    can_send: false,
    can_change_confidentiality: false,
    can_sign: true,
    can_review: false,
    is_draft: false,
    is_word_book: false,
    doc_manager_has_signature: true,
    included_papers_revision: 0,
    included_papers_fixed_page_count: 1,
    included_papers_total_page_count: 1,
    current_template_id: 'General Book',
    service_id: 'General Book',
    selected_version_id: id,
    can_forward_to_branch: false,
    can_rebuild_vehicle_letter: false,
    versions: [current],
    ...overrides,
  } as BookRead
}

function useItems(list: ApprovalLogItem[], overrides: Record<number, Partial<BookRead>> = {}): void {
  vi.mocked(api.listApprovalLog).mockImplementation(async ({ offset = 0, limit = 100 }) => ({
    items: list.slice(offset, offset + limit),
    total: list.length,
    limit,
    offset,
  }))
  const books = new Map<number, BookRead>()
  for (const item of list) books.set(item.book_id, bookFor(item, overrides[item.book_id] ?? {}))
  vi.mocked(api.getBook).mockImplementation(async (bookId) => {
    const book = books.get(bookId)
    if (!book) throw new Error(`missing book ${bookId}`)
    return book
  })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function LocationProbe(): React.JSX.Element {
  const loc = useLocation()
  return (
    <>
      <span data-testid="location">{loc.pathname}{loc.search}</span>
      <span data-testid="location-state">{JSON.stringify(loc.state ?? null)}</span>
    </>
  )
}

function renderRun(initialEntry = '/books/approvals/run', state?: unknown) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  // A data router, as in the app: leaving with typed text is held by it.
  const router = createMemoryRouter([{
    element: <><Outlet /><LocationProbe /></>,
    children: [
      { path: '/books/approvals/run', element: <SignRunPage /> },
      { path: '/books/approvals', element: <div data-testid="worklist-page" /> },
    ],
  }], { initialEntries: ['/books/approvals', { pathname: initialEntry, state }], initialIndex: 1 })
  const tree = () => (
    <QueryClientProvider client={qc}>
      <I18nextProvider i18n={i18n}>
        <KeyboardShortcutsProvider>
          <RouterProvider router={router} />
        </KeyboardShortcutsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  )
  const view = render(tree())
  return Object.assign(qc, { router, unmountRun: view.unmount })
}

async function openSignConfirm(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByRole('button', { name: /^Sign$/ }))
  return screen.findByRole('dialog')
}

beforeEach(async () => {
  vi.clearAllMocks()
  account.switchTo(7)
  viewer.fails = false
  viewer.slow = false
  vi.mocked(api.myCapabilities).mockResolvedValue(['books.approve'])
  await i18n.changeLanguage('en')
  vi.mocked(api.listApprovalLog).mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 })
  vi.mocked(api.getBook).mockResolvedValue({} as BookRead)
  vi.mocked(api.getBookVersionFields).mockResolvedValue({ fields: {}, employees: [] })
  vi.mocked(api.signBook).mockResolvedValue({ ref_number: 'HR-0001' } as BookRead)
  vi.mocked(api.decideBook).mockResolvedValue({ ref_number: 'HR-0001' } as BookRead)
  vi.mocked(api.forwardToBranch).mockResolvedValue({ ref_number: 'HR-0001' } as BookRead)
  vi.mocked(api.listBranchCandidates).mockResolvedValue([
    { id: 9, name: 'Branch manager', name_ar: 'مدير الفرع', is_default: false, is_branch_manager: true },
  ])
})

afterEach(async () => {
  await i18n.changeLanguage('en')
})

describe('SignRunPage', () => {
  it('snapshots every page of pending signature items oldest first', async () => {
    const all = Array.from({ length: 101 }, (_, index) =>
      row({ book_id: index + 1, ref_number: `HR-${index + 1}`, version_id: 100 + index }),
    )
    vi.mocked(api.listApprovalLog).mockImplementation(async ({ offset = 0, limit = 100 }) => ({
      items: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    }))

    const result = await fetchPendingSignatureRun()

    expect(result.map((item) => item.book_id)).toEqual(all.map((item) => item.book_id))
    expect(api.listApprovalLog).toHaveBeenCalledTimes(2)
    expect(api.listApprovalLog).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ kind: 'approver', status: 'pending', sort: 'oldest', offset: 0, limit: 100 }),
    )
    expect(api.listApprovalLog).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ offset: 100, sort: 'oldest' }),
    )
  })

  it('shows one paper at a time and advances only after the server confirms', async () => {
    useItems(items)
    const pending = deferred<BookRead>()
    vi.mocked(api.signBook).mockReturnValue(pending.promise)
    const user = userEvent.setup()
    renderRun()

    expect(await screen.findByRole('heading', { name: 'First paper' })).toBeInTheDocument()
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
    const dialog = await openSignConfirm()
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))

    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(1, 11, undefined, 0))
    expect(screen.getByRole('heading', { name: 'First paper' })).toBeInTheDocument()
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled())
    expect(screen.getByRole('button', { name: 'Stop here' })).toBeDisabled()

    await act(async () => {
      pending.resolve({ ref_number: 'HR-0001' } as BookRead)
    })

    const second = await screen.findByRole('heading', { name: 'Second paper' })
    expect(screen.getByText('Paper 2 of 2')).toBeInTheDocument()
    await waitFor(() => expect(second).toHaveFocus())
    expect(api.getBook).toHaveBeenCalledWith(2, 12)
  })

  it('signs a Word-written paper only after showing the name it will print', async () => {
    useItems([items[0]!], { 1: { versions: [version(11, 1, { has_fields: false, document_id: 111 })] } })
    const closing = deferred<Awaited<ReturnType<typeof api.getSigningClosing>>>()
    vi.mocked(api.getSigningClosing).mockReturnValue(closing.promise)
    renderRun()

    const confirm = within(await openSignConfirm()).getByRole('button', { name: 'Sign' })
    expect(confirm).toBeDisabled()
    await act(async () => { closing.resolve({ action: 'replace', written_name: 'Absent Manager', name: 'Acting Signer', title: '', requires_confirmation: false, closing_lines: [], closing_digest: null }) })
    expect(await screen.findByText('Acting Signer')).toBeInTheDocument()
    await waitFor(() => expect(confirm).toBeEnabled())
    await userEvent.click(confirm)
    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(1, 11, undefined, 0))
  })

  it('submits only the explicitly checked closing alongside the shown package', async () => {
    useItems([items[0]!], { 1: { versions: [version(11, 1, { has_fields: false, document_id: 111 })] } })
    const digest = 'b'.repeat(64)
    vi.mocked(api.getSigningClosing).mockResolvedValue({
      action: 'keep', written_name: '', name: '', title: '', requires_confirmation: true,
      closing_lines: ['Nasser', 'Operations Manager'], closing_digest: digest,
    })
    renderRun()
    const dialog = within(await openSignConfirm())
    const sign = dialog.getByRole('button', { name: 'Sign' })
    const check = await dialog.findByRole('checkbox')
    expect(sign).toBeDisabled()
    await userEvent.click(check)
    expect(sign).toBeEnabled()
    await userEvent.click(sign)
    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(1, 11, undefined, 0, digest))
  })

  it('stays on the paper and shows the existing error when the signature fails', async () => {
    useItems(items)
    vi.mocked(api.signBook).mockRejectedValue(new ApiError(500, 'SERVER_ERROR', 'The server failed'))
    const user = userEvent.setup()
    renderRun()

    const dialog = await openSignConfirm()
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(screen.getByRole('heading', { name: 'First paper' })).toBeInTheDocument()
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
    expect(api.signBook).toHaveBeenCalledTimes(1)
  })

  it('checks the paper again when the reply to a signature is lost', async () => {
    useItems(items)
    const user = userEvent.setup()
    renderRun()
    const dialog = await openSignConfirm()
    // The server recorded the signature, but the answer never arrived.
    vi.mocked(api.signBook).mockRejectedValue(new TypeError('Failed to fetch'))
    const signed = await vi.mocked(api.getBook).getMockImplementation()!(1, 11)
    vi.mocked(api.getBook).mockResolvedValue({ ...signed, approval_state: 'approved', can_sign: false })
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))

    expect(await screen.findByText('This paper has already been decided.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next paper' })).toBeInTheDocument()
  })

  it('does not open, and so mark as read, a paper the signer has not reached', async () => {
    useItems(items)
    renderRun()
    await screen.findByRole('button', { name: 'Sign' })
    expect(vi.mocked(api.getBook).mock.calls.map(([id]) => id)).not.toContain(2)
  })

  it('hides a paper once the signer may no longer read it', async () => {
    const returned = version(10, 1, {
      retained_decisions: [{ assignee_user_id: 7, state: 'returned', note: 'Private reason', decided_at: '2026-11-01T22:30:00Z' }],
    } as Partial<BookVersionRead>)
    useItems([row({ version_no: 2 })], { 1: { versions: [returned, version(11, 2)] } })
    const qc = renderRun()
    // 22:30 UTC is already the next day in the office.
    expect(await screen.findByText(/2 Nov 2026/)).toBeInTheDocument()

    vi.mocked(api.getBook).mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'Gone'))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }).catch(() => undefined) })

    expect(await screen.findByText('You no longer have access to this paper.')).toBeInTheDocument()
    expect(screen.queryByTestId('record-paper-viewer')).not.toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('First paper')
    expect(document.body).not.toHaveTextContent('HR-0001')
    expect(document.body).not.toHaveTextContent('Private reason')
    expect(document.body).not.toHaveTextContent('Submitter')
    expect(JSON.stringify(qc.getQueryData(['approval-run', 7]))).not.toContain('First paper')

    viewer.slow = true
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    expect(await screen.findByRole('button', { name: 'Sign' })).toBeDisabled()
    expect(screen.getByTestId('record-paper-viewer')).toBeInTheDocument()
  })

  it('keeps a typed reason and the list through a failed "refresh everything"', async () => {
    useItems(items)
    const qc = renderRun()
    await userEvent.click(await screen.findByRole('button', { name: /Return for changes/ }))
    await userEvent.type(await screen.findByRole('textbox'), 'Wrong dates')
    vi.mocked(api.listApprovalLog).mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    await act(async () => { await qc.refetchQueries({ type: 'active' }).catch(() => undefined) })
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()

    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!))
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByDisplayValue('Wrong dates')).toBeInTheDocument()
  })

  it.each(['load', 'reason', 'lost reply'])('defers rather than completes a paper after a failed %s read', async (stage) => {
    useItems([items[0]!])
    const fail = new ApiError(503, 'BUSY', 'Busy')
    if (stage === 'load') vi.mocked(api.getBook).mockRejectedValue(fail)
    const qc = renderRun()
    if (stage === 'reason') {
      await userEvent.click(await screen.findByRole('button', { name: 'Return for changes' }))
      await userEvent.type(await screen.findByRole('textbox'), 'Check dates')
      vi.mocked(api.getBook).mockRejectedValueOnce(fail)
      await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    } else if (stage === 'lost reply') {
      const dialog = await openSignConfirm()
      vi.mocked(api.signBook).mockRejectedValueOnce(new TypeError('Lost reply'))
      vi.mocked(api.getBook).mockRejectedValueOnce(fail)
      await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
    }
    await userEvent.click(await screen.findByRole('button', { name: 'Next paper' }))
    if (stage === 'reason') {
      const ask = within(await screen.findByRole('dialog', { name: 'Close without saving?' }))
      await userEvent.click(ask.getAllByRole('button').find((button) => button.textContent !== 'Cancel')!)
    }
    expect(await screen.findByText('Left for later: 1')).toBeInTheDocument()
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!))
    await userEvent.click(screen.getByRole('button', { name: 'Go through them again' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled())
    expect(api.signBook).toHaveBeenCalledTimes(stage === 'lost reply' ? 1 : 0)
  })

  it.each(['Return for changes', 'Reject'])('asks before discarding a typed %s reason and keeps guarding later edits', async (name) => {
    useItems(items)
    const qc = renderRun()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name }))
    await user.type(await screen.findByRole('textbox'), 'Check dates')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    const ask = within(await screen.findByRole('dialog', { name: 'Close without saving?' }))
    await user.click(ask.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('textbox')).toHaveValue('Check dates')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close without saving' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name }))
    expect(await screen.findByRole('textbox')).toHaveValue('')
    await user.type(screen.getByRole('textbox'), 'New reason')
    await act(async () => { await qc.router.navigate(-1) })
    expect(await screen.findByRole('dialog', { name: 'Close without saving?' })).toBeInTheDocument()
    expect(api.decideBook).not.toHaveBeenCalled()
  })

  it('keeps a pending return reason intact until the server answers', async () => {
    useItems(items)
    const pending = deferred<BookRead>()
    vi.mocked(api.decideBook).mockReturnValue(pending.promise)
    renderRun()
    const name = 'Return for changes'
    await userEvent.click(await screen.findByRole('button', { name }))
    await userEvent.type(await screen.findByRole('textbox'), 'Wrong dates')
    await userEvent.click(screen.getAllByRole('button', { name }).at(-1)!)
    await waitFor(() => expect(api.decideBook).toHaveBeenCalledOnce())
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('textbox')).toBeDisabled()
    await act(async () => { pending.reject(new ApiError(503, 'BUSY', 'Busy')) })
    await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled())
    expect(screen.getByRole('textbox')).toHaveValue('Wrong dates')
  })

  it('does not open a form behind the refresh notice', async () => {
    useItems(items)
    const qc = renderRun()
    await screen.findByRole('button', { name: 'Sign' })
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }).catch(() => undefined) })
    await screen.findByRole('button', { name: 'Retry' })
    fireEvent.keyDown(document.body, { code: 'KeyS', key: 's' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled()
  })

  it('offers nothing while it checks whether a lost reply was recorded', async () => {
    useItems(items)
    const user = userEvent.setup()
    renderRun()
    const dialog = await openSignConfirm()
    vi.mocked(api.signBook).mockRejectedValue(new TypeError('Failed to fetch'))
    const checking = deferred<BookRead>()
    vi.mocked(api.getBook).mockReturnValue(checking.promise)
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled()
    await act(async () => { checking.resolve(bookFor(items[0]!)); await checking.promise })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled())
  })

  it('never sends an offline signature against a replacement package on reconnect', async () => {
    useItems(items)
    const qc = renderRun()
    const dialog = await openSignConfirm()
    const pending = deferred<BookRead>()
    vi.mocked(api.signBook).mockReturnValue(pending.promise)
    try {
      onlineManager.setOnline(false)
      await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled())
      viewer.slow = true
      const changed = bookFor(items[0]!, { included_papers_revision: 1 })
      vi.mocked(api.getBook).mockResolvedValue(changed)
      act(() => { qc.setQueryData(['books', 'detail', 1, 11], changed) })
      await waitFor(() => expect(screen.getByTestId('record-paper-viewer').dataset.url).toContain('rev=1'))
    } finally {
      act(() => onlineManager.setOnline(true))
    }
    await waitFor(() => expect(api.signBook).toHaveBeenCalledOnce())
    expect(api.signBook).toHaveBeenCalledWith(1, 11, undefined, 0)
    await act(async () => { pending.reject(new ApiError(409, 'REVISION_CHANGED', 'Changed')) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('holds the decision while verification is paused offline and counts it on reconnect', async () => {
    useItems([items[0]!])
    const qc = renderRun()
    const dialog = await openSignConfirm()
    const done = version(11, 1, { status: 'approved' })
    done.approval_steps![0]!.state = 'approved'
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, {
      approval_state: 'approved', can_sign: false, versions: [done],
    }))
    vi.mocked(api.signBook).mockImplementationOnce(async () => {
      onlineManager.setOnline(false)
      throw new TypeError('Offline')
    })
    try {
      await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
      await waitFor(() => expect(qc.getQueryState(['books', 'detail', 1, 11])?.fetchStatus).toBe('paused'))
      expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled()
    } finally {
      act(() => onlineManager.setOnline(true))
    }
    expect(await screen.findByText('Signed: 1')).toBeInTheDocument()
    expect(api.signBook).toHaveBeenCalledOnce()
  })

  it('offers retry rather than dropping a paper after a failed capability read', async () => {
    vi.mocked(api.myCapabilities).mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
    useItems(items)
    const qc = renderRun()
    const retry = await screen.findByRole('button', { name: 'Retry' })
    try {
      onlineManager.setOnline(false)
      await userEvent.click(retry)
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument())
      expect(qc.getQueryState(['my-capabilities'])?.fetchStatus).toBe('paused')
      expect(screen.queryByRole('button', { name: 'Next paper' })).not.toBeInTheDocument()
    } finally {
      act(() => onlineManager.setOnline(true))
    }
    expect(await screen.findByRole('button', { name: 'Sign' })).toBeEnabled()
  })

  it('keeps the forwarding note through a failed refresh', async () => {
    useItems(items, { 1: { can_forward_to_branch: true } })
    const user = userEvent.setup()
    const qc = renderRun()
    await user.click(await screen.findByRole('button', { name: 'Forward to branch manager' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByRole('combobox'), '9')
    await user.type(within(dialog).getByRole('textbox'), 'Please check the dates')
    const readable = vi.mocked(api.getBook).getMockImplementation()!
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }).catch(() => undefined) })
    await screen.findByRole('button', { name: 'Retry', hidden: true })
    expect(screen.getByDisplayValue('Please check the dates')).toBeInTheDocument()
    expect(screen.getByRole('combobox')).toHaveValue('9')
    vi.mocked(api.getBook).mockImplementation(readable)
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry', hidden: true })).not.toBeInTheDocument())
    expect(screen.getByDisplayValue('Please check the dates')).toBeInTheDocument()
  })

  it('asks before Stop here or Back throws away a typed reason', async () => {
    useItems(items)
    const user = userEvent.setup()
    const { router } = renderRun()
    await user.click(await screen.findByRole('button', { name: /Return for changes/ }))
    await user.type(await screen.findByRole('textbox'), 'Wrong dates')

    for (const leave of [
      () => user.click(screen.getByRole('button', { name: 'Stop here' })),
      () => act(async () => { await router.navigate(-1) }),
    ]) {
      await leave()
      const ask = await screen.findByRole('dialog')
      await user.click(within(ask).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(screen.getByDisplayValue('Wrong dates')).toBeInTheDocument()
      expect(screen.getByTestId('location')).toHaveTextContent('/books/approvals/run')
    }

    await user.click(screen.getByRole('button', { name: 'Stop here' }))
    const ask = await screen.findByRole('dialog')
    await user.click(within(ask).getAllByRole('button').find((button) => button.textContent !== 'Cancel')!)
    expect(await screen.findByTestId('worklist-page')).toBeInTheDocument()
  })

  it('stays on the paper while its signature is being sent, whatever else fails', async () => {
    useItems(items)
    const user = userEvent.setup()
    const qc = renderRun()
    const dialog = await openSignConfirm()
    const pending = deferred<BookRead>()
    vi.mocked(api.signBook).mockReturnValue(pending.promise)
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }).catch(() => undefined) })
    expect(await screen.findByRole('button', { name: 'Next paper' })).toBeDisabled()
    await act(async () => { await qc.router.navigate(-1) })
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
    await act(async () => { pending.resolve({ ref_number: 'HR-0001' } as BookRead); await pending.promise })
    expect(await screen.findByText('Paper 2 of 2')).toBeInTheDocument()
  })

  it('starts afresh when another account signs in', async () => {
    useItems([items[0]!])
    renderRun()
    const dialog = await openSignConfirm()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
    expect(await screen.findByText('Signed: 1')).toBeInTheDocument()
    // The next signer of the same version, in the same tab.
    act(() => account.switchTo(8))
    expect(await screen.findByRole('heading', { name: 'First paper' })).toBeInTheDocument()
    expect(screen.getByText('Paper 1 of 1')).toBeInTheDocument()
  })

  it('counts a signature the server recorded although its reply was lost', async () => {
    useItems(items)
    const user = userEvent.setup()
    renderRun()
    const dialog = await openSignConfirm()
    vi.mocked(api.signBook).mockRejectedValue(new TypeError('Failed to fetch'))
    const done = version(11, 1, { status: 'approved' })
    done.approval_steps![0]!.state = 'approved'
    vi.mocked(api.getBook).mockImplementation(async (id) =>
      id === 1 ? bookFor(items[0]!, { approval_state: 'approved', can_sign: false, versions: [done] }) : bookFor(items[1]!))
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))

    expect(await screen.findByText('Paper 2 of 2')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Skip' }))
    expect(await screen.findByText('Signed: 1')).toBeInTheDocument()
  })

  it('counts a saved signature after verification fails and Retry succeeds', async () => {
    useItems([items[0]!])
    renderRun()
    const dialog = await openSignConfirm()
    vi.mocked(api.signBook).mockRejectedValue(new TypeError('Lost reply'))
    const done = version(11, 1, { status: 'approved' })
    done.approval_steps![0]!.state = 'approved'
    vi.mocked(api.getBook).mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
      .mockResolvedValue(bookFor(items[0]!, { approval_state: 'approved', can_sign: false, versions: [done] }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Signed: 1')).toBeInTheDocument()
    expect(api.signBook).toHaveBeenCalledOnce()
  })

  it.each(['forward', 'sign'])('reconciles a forwarded line step after a lost %s reply without counting a signature', async (act) => {
    const line = version(11, 1)
    const step = line.approval_steps![0]!
    step.stage_label = 'line_manager'
    useItems([items[0]!], { 1: { can_forward_to_branch: true, versions: [line] } })
    renderRun()
    const forward = 'Forward to branch manager'
    const sign = 'Approve and finish'
    await userEvent.click(await screen.findByRole('button', { name: act === 'forward' ? forward : sign }))
    const dialog = await screen.findByRole('dialog')
    if (act === 'forward') await userEvent.selectOptions(within(dialog).getByRole('combobox'), '9')
    const forwarded = version(11, 1, { approval_steps: [
      { ...step, state: 'approved' },
      { ...step, id: 111, step_order: 1, stage_label: 'branch_manager', assignee_user_id: 9 },
    ] })
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, { can_sign: false, versions: [forwarded] }))
    vi.mocked(api.forwardToBranch).mockRejectedValue(new TypeError('Lost reply'))
    vi.mocked(api.signBook).mockRejectedValue(new TypeError('Lost reply'))
    await userEvent.click(within(dialog).getByRole('button', { name: act === 'forward' ? forward : sign }))
    if (act === 'forward') {
      expect(await screen.findByText('Forwarded: 1')).toBeInTheDocument()
      expect(api.forwardToBranch).toHaveBeenCalledOnce()
    } else {
      await userEvent.click(await screen.findByRole('button', { name: 'Next paper' }))
      expect(toast.success).not.toHaveBeenCalled()
    }
    expect(screen.getByText('Signed: 0')).toBeInTheDocument()
  })

  it('credits only painted pages seen in fullscreen and only for that package', async () => {
    useItems(items)
    viewer.slow = true
    installMockIntersectionObserver()
    const ctx = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D)
    try {
      const qc = renderRun()
      const sign = await screen.findByRole('button', { name: 'Sign' })
      await userEvent.click(screen.getByRole('button', { name: 'Full preview' }))
      await setNearPages([1, 2, 3, 4])
      setVisiblePages([1, 2, 4], [3])
      await waitFor(() => expect(document.querySelectorAll('[role="dialog"] canvas')).toHaveLength(4))
      expect(sign).toBeDisabled()
      setVisiblePages([3])
      await userEvent.click(screen.getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(sign).toBeEnabled())
      vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, { included_papers_revision: 1 }))
      await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
      await waitFor(() => expect(sign).toBeDisabled())
    } finally {
      ctx.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('allows Skip after the displayed PDF fails during confirmation', async () => {
    useItems(items)
    renderRun()
    await openSignConfirm()
    act(() => viewer.failPaint!())
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('blocks signing if a replacement PDF fails after the original painted', async () => {
    useItems(items)
    const qc = renderRun()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled())
    const before = screen.getByTestId('record-paper-viewer').dataset.url
    viewer.fails = true
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, { included_papers_revision: 1 }))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    await waitFor(() => expect(screen.getByTestId('record-paper-viewer').dataset.url).not.toBe(before))
    expect(screen.getByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('shows changed pages again before they can be signed', async () => {
    useItems(items)
    const user = userEvent.setup()
    const qc = renderRun()
    await openSignConfirm()
    const before = screen.getByTestId('record-paper-viewer').dataset.url
    // A page is added to the same version while the confirmation is open.
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, { included_papers_revision: 1 }))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('record-paper-viewer').dataset.url).not.toBe(before)

    const dialog = await openSignConfirm()
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    expect(api.signBook).toHaveBeenCalledExactlyOnceWith(1, 11, undefined, 1)
  })

  it('frees the run when a forwarding fails after it was withdrawn', async () => {
    useItems(items, { 1: { can_forward_to_branch: true } })
    const user = userEvent.setup()
    const qc = renderRun()
    await user.click(await screen.findByRole('button', { name: 'Forward to branch manager' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Branch Manager' }), '9')
    const pending = deferred<BookRead>()
    vi.mocked(api.forwardToBranch).mockReturnValue(pending.promise)
    await user.click(within(dialog).getByRole('button', { name: 'Forward to branch manager' }))
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, { can_forward_to_branch: false }))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await act(async () => { pending.reject(new ApiError(409, 'REVISION_CHANGED', 'Changed')); await pending.promise.catch(() => undefined) })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Stop here' })).toBeEnabled()
  })

  it('cannot sign when the assigned revision has no document to show', async () => {
    useItems([row({ document_id: null })], { 1: { versions: [version(11, 1, { document_id: null })] } })
    renderRun()
    expect(await screen.findByRole('button', { name: 'Sign' })).toBeDisabled()
    fireEvent.keyDown(document.body, { code: 'KeyS', key: 's' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled()
  })

  it('does not sign pages that never loaded', async () => {
    viewer.fails = true
    useItems(items)
    renderRun()
    const sign = await screen.findByRole('button', { name: 'Sign' })
    expect(sign).toBeDisabled()
    expect(screen.getByRole('status')).toBeInTheDocument()
    fireEvent.keyDown(document.body, { code: 'KeyS', key: 's' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Return for changes/ })).toBeEnabled()
  })

  it('hides everything when the file is refused because the record now is', async () => {
    viewer.fails = true
    useItems([items[0]!])
    const readable = vi.mocked(api.getBook).getMockImplementation()!
    vi.mocked(api.getBook).mockImplementationOnce(readable).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
    renderRun()
    expect(await screen.findByText('You no longer have access to this paper.')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('First paper')
  })

  it('waits for the pages again when a skipped paper comes back', async () => {
    useItems([items[0]!])
    const user = userEvent.setup()
    renderRun()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    viewer.slow = true
    await user.click(await screen.findByRole('button', { name: 'Go through them again' }))
    expect(await screen.findByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('keeps a branch note after a failed signature and asks before it is lost', async () => {
    const branch = version(11, 1)
    branch.approval_steps![0]!.stage_label = 'branch_manager'
    useItems(items, { 1: { versions: [branch] } })
    const user = userEvent.setup()
    renderRun()
    let dialog = await openSignConfirm()
    await user.type(within(dialog).getByRole('textbox'), 'Approved with a remark')
    vi.mocked(api.signBook).mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop here' })).toBeEnabled())

    await user.click(screen.getByRole('button', { name: 'Stop here' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByTestId('location')).toHaveTextContent('/books/approvals/run')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    dialog = await openSignConfirm()
    expect(within(dialog).getByRole('textbox')).toHaveValue('Approved with a remark')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByRole('dialog', { name: 'Close without saving?' })).toBeInTheDocument()
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
  })

  it('keeps a typed reason when the pages change', async () => {
    useItems(items)
    const user = userEvent.setup()
    const qc = renderRun()
    await user.click(await screen.findByRole('button', { name: /Return for changes/ }))
    await user.type(await screen.findByRole('textbox'), 'Wrong dates')
    const before = screen.getByTestId('record-paper-viewer').dataset.url
    vi.mocked(api.getBook).mockResolvedValue(bookFor(items[0]!, { included_papers_revision: 1 }))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }) })
    await waitFor(() => expect(screen.getByTestId('record-paper-viewer').dataset.url).not.toBe(before))
    expect(screen.getByDisplayValue('Wrong dates')).toBeInTheDocument()
  })

  it('removes the forwarding form at once when access is lost, but waits for its answer', async () => {
    useItems(items, { 1: { can_forward_to_branch: true } })
    const user = userEvent.setup()
    const qc = renderRun()
    await user.click(await screen.findByRole('button', { name: 'Forward to branch manager' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Branch Manager' }), '9')
    await user.type(within(dialog).getByRole('textbox'), 'Private note')
    const pending = deferred<BookRead>()
    vi.mocked(api.forwardToBranch).mockReturnValue(pending.promise)
    await user.click(within(dialog).getByRole('button', { name: 'Forward to branch manager' }))
    vi.mocked(api.getBook).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
    await act(async () => { await qc.refetchQueries({ queryKey: ['books', 'detail'] }).catch(() => undefined) })
    await waitFor(() => expect(screen.queryByDisplayValue('Private note')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Next paper' })).toBeDisabled()
    await act(async () => { pending.reject(new ApiError(403, 'FORBIDDEN', 'No')); await pending.promise.catch(() => undefined) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next paper' })).toBeEnabled())
  })

  it('asks before closing a forwarding with a typed note', async () => {
    useItems(items, { 1: { can_forward_to_branch: true } })
    const user = userEvent.setup()
    renderRun()
    await user.click(await screen.findByRole('button', { name: 'Forward to branch manager' }))
    await user.type(within(await screen.findByRole('dialog')).getByRole('textbox'), 'Please check')
    await user.keyboard('{Escape}')
    const ask = await screen.findByRole('dialog', { name: 'Close without saving?' })
    await user.click(within(ask).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByDisplayValue('Please check')).toBeInTheDocument()
  })

  it('sends one request when the confirmation is activated twice', async () => {
    useItems(items)
    const pending = deferred<BookRead>()
    vi.mocked(api.signBook).mockReturnValue(pending.promise)
    renderRun()

    const dialog = await openSignConfirm()
    const confirm = within(dialog).getByRole('button', { name: 'Sign' })
    act(() => {
      confirm.click()
      confirm.click()
    })

    await waitFor(() => expect(api.signBook).toHaveBeenCalledTimes(1))
  })

  it('refuses a changed revision, never calls the API, and offers Next paper', async () => {
    const live = version(12, 2, { status: 'pending' })
    useItems(items, {
      1: { selected_version_id: 11, versions: [version(11, 1, { status: 'returned' }), live] },
    })
    const user = userEvent.setup()
    renderRun()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This paper has a newer revision. Open the worklist to see the current revision.',
    )
    expect(screen.queryByRole('button', { name: /^Sign$/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next paper' }))

    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
    expect(api.signBook).not.toHaveBeenCalled()
    expect(api.decideBook).not.toHaveBeenCalled()
  })

  it('treats the server can_sign flag as authority for the shown revision', async () => {
    useItems(items, { 1: { can_sign: false } })
    const user = userEvent.setup()
    renderRun()

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This approval stage is no longer yours to sign.',
    )
    expect(screen.queryByRole('button', { name: /^Sign$/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next paper' }))
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
    expect(api.signBook).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByText('No longer waiting: 1')).toBeInTheDocument()
    expect(screen.getByText('Left for later: 1')).toBeInTheDocument()
  })

  it('skips without changing anything, ends with counts, and goes through skipped papers again', async () => {
    useItems(items)
    const user = userEvent.setup()
    renderRun()
    await screen.findByRole('heading', { name: 'First paper' })

    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
    expect(api.signBook).not.toHaveBeenCalled()
    expect(api.decideBook).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByRole('heading', { name: 'End of the list' })).toBeInTheDocument()
    expect(screen.getByText('Signed: 0')).toBeInTheDocument()
    expect(screen.getByText('Returned: 0')).toBeInTheDocument()
    expect(screen.getByText('Left for later: 2')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Go through them again' }))
    expect(await screen.findByRole('heading', { name: 'First paper' })).toBeInTheDocument()
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
  })

  it('goes back and forth without deciding, passing over papers already signed', async () => {
    useItems([...items, row({ book_id: 3, ref_number: 'HR-0003', version_id: 13, subject: 'Third paper' })])
    const user = userEvent.setup()
    renderRun()
    await screen.findByRole('heading', { name: 'First paper' })
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Skip' }))
    await screen.findByRole('heading', { name: 'Second paper' })
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    const first = await screen.findByRole('heading', { name: 'First paper' })
    await waitFor(() => expect(first).toHaveFocus())
    expect(screen.getByText('Paper 1 of 3')).toBeInTheDocument()

    fireEvent.keyDown(document.body, { key: 'j', code: 'KeyJ' })
    await screen.findByRole('heading', { name: 'Second paper' })
    const dialog = await openSignConfirm()
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await screen.findByRole('heading', { name: 'Third paper' })
    expect(api.signBook).toHaveBeenCalledTimes(1)
    expect(api.signBook).toHaveBeenCalledWith(2, 12, undefined, 0)

    // The end of the list is not a dead end either.
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    await screen.findByRole('heading', { name: 'End of the list' })
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await screen.findByRole('heading', { name: 'Third paper' })

    fireEvent.keyDown(document.body, { key: 'k', code: 'KeyK' })
    await screen.findByRole('heading', { name: 'First paper' })
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
  })

  it('jumps to any waiting paper from the list, and comes back to the ones passed over', async () => {
    const three = [...items, row({ book_id: 3, ref_number: 'HR-0003', subject: 'Third paper', version_id: 13, document_id: 113 })]
    useItems(three)
    renderRun()
    const user = userEvent.setup()
    await screen.findByRole('heading', { name: 'First paper' })
    const list = screen.getByRole('navigation', { name: 'Papers to sign' })

    await user.click(within(list).getByRole('button', { name: /Third paper/ }))
    await screen.findByRole('heading', { name: 'Third paper' })
    expect(screen.getByText('Paper 3 of 3')).toBeInTheDocument()
    await user.click(within(list).getByRole('button', { name: /First paper/ }))
    await screen.findByRole('heading', { name: 'First paper' })

    // Signing goes on to the next waiting paper, and a signed one cannot be opened again.
    const dialog = await openSignConfirm()
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await screen.findByRole('heading', { name: 'Third paper' })
    expect(within(list).getByRole('button', { name: /First paper/ })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
  })

  it('marks a high-priority paper in the list and above the paper', async () => {
    useItems([items[0]!, row({ book_id: 2, ref_number: 'HR-0002', subject: 'Second paper', version_id: 12, document_id: 112, priority: 'High' })])
    renderRun()
    const list = await screen.findByRole('navigation', { name: 'Papers to sign' })
    expect(within(list).getAllByRole('img', { name: 'High' })).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(await screen.findByText('High')).toBeInTheDocument()
  })

  it('waits for the pages again after going back', async () => {
    useItems(items)
    const user = userEvent.setup()
    renderRun()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Skip' }))
    await screen.findByRole('heading', { name: 'Second paper' })
    viewer.slow = true
    await user.click(screen.getByRole('button', { name: 'Previous' }))
    await screen.findByRole('heading', { name: 'First paper' })
    expect(await screen.findByRole('button', { name: 'Sign' })).toBeDisabled()
  })

  it('returns to the originating worklist with Stop here', async () => {
    useItems(items)
    const user = userEvent.setup()
    const from = '/books/approvals?tab=received&kind=sign&status=pending&sort=oldest&page=1'
    renderRun('/books/approvals/run', { from })
    await screen.findByRole('heading', { name: 'First paper' })

    await user.click(screen.getByRole('button', { name: 'Stop here' }))

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(from))
    expect(screen.getByTestId('worklist-page')).toBeInTheDocument()
  })

  it('leaves with Escape, but not while a signature is being sent', async () => {
    const pending = deferred<BookRead>()
    vi.mocked(api.signBook).mockReturnValue(pending.promise)
    useItems(items)
    const user = userEvent.setup()
    renderRun()
    const dialog = await openSignConfirm()
    await user.click(within(dialog).getByRole('button', { name: 'Sign' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.keyboard('{Escape}')
    expect(screen.getByTestId('location')).toHaveTextContent('/books/approvals/run')
    await act(async () => { pending.resolve({ ref_number: 'HR-0001' } as BookRead) })
    await screen.findByRole('heading', { name: 'Second paper' })
    await user.keyboard('{Escape}')
    expect(await screen.findByTestId('worklist-page')).toBeInTheDocument()
  })

  it('uses physical keys S, R and N and ignores them while typing or in a dialog', async () => {
    useItems(items)
    renderRun()
    const user = userEvent.setup()
    await screen.findByRole('button', { name: /^Sign$/ })

    fireEvent.keyDown(document.body, { key: 'ر', code: 'KeyR' })
    const reason = await screen.findByRole('textbox')
    fireEvent.keyDown(reason, { key: 's', code: 'KeyS' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    fireEvent.keyDown(document.body, { key: 'س', code: 'KeyS' })
    const dialog = await screen.findByRole('dialog')
    fireEvent.keyDown(document.body, { key: 'ن', code: 'KeyN' })
    expect(screen.getByText('Paper 1 of 2')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    fireEvent.keyDown(document.body, { key: 'ن', code: 'KeyN' })
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
    expect(api.signBook).not.toHaveBeenCalled()
  })

  it('shows a branch manager note field and sends that note', async () => {
    const branchVersion = version(11, 1, {
      approval_steps: [{
        id: 110,
        step_order: 0,
        stage_label: 'branch_manager',
        assignee_user_id: 7,
        state: 'pending',
        note: null,
        decided_at: null,
        kind: 'approver',
      }],
    })
    useItems(items, { 1: { can_forward_to_branch: true, versions: [branchVersion] } })
    const pending = deferred<BookRead>()
    vi.mocked(api.signBook).mockReturnValue(pending.promise)
    const user = userEvent.setup()
    renderRun()

    await user.click(await screen.findByRole('button', { name: 'Approve and finish' }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByRole('textbox'), 'Branch note')
    await user.click(within(dialog).getByRole('button', { name: 'Approve and finish' }))

    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(1, 11, 'Branch note', 0))
    await act(async () => {
      pending.resolve({ ref_number: 'HR-0001' } as BookRead)
    })
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
  })

  it('submits the selected branch only once on two immediate confirmations', async () => {
    useItems(items, { 1: { can_forward_to_branch: true } })
    const pending = deferred<BookRead>()
    vi.mocked(api.forwardToBranch).mockReturnValue(pending.promise)
    renderRun()
    const name = 'Forward to branch manager'
    await userEvent.click(await screen.findByRole('button', { name }))
    const dialog = within(await screen.findByRole('dialog'))
    await userEvent.selectOptions(dialog.getByRole('combobox'), '9')
    const confirm = dialog.getByRole('button', { name })
    act(() => { confirm.click(); confirm.click() })
    await waitFor(() => expect(api.forwardToBranch).toHaveBeenCalled())
    expect(api.forwardToBranch).toHaveBeenCalledExactlyOnceWith(1, 11, 9, undefined)
    await act(async () => { pending.resolve(bookFor(items[0]!)) })
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
  })

  it('advances only after forwarding to branch is accepted', async () => {
    useItems(items, { 1: { can_forward_to_branch: true } })
    const pending = deferred<BookRead>()
    vi.mocked(api.forwardToBranch).mockReturnValue(pending.promise)
    const user = userEvent.setup()
    renderRun()

    await user.click(await screen.findByRole('button', { name: 'Forward to branch manager' }))
    const dialog = await screen.findByRole('dialog')
    await user.selectOptions(within(dialog).getByRole('combobox', { name: 'Branch Manager' }), '9')
    await user.click(within(dialog).getByRole('button', { name: 'Forward to branch manager' }))

    await waitFor(() => expect(api.forwardToBranch).toHaveBeenCalledWith(1, 11, 9, undefined))
    expect(screen.getByRole('heading', { name: 'First paper', hidden: true })).toBeInTheDocument()
    // Leaving now would offer the paper again while the server still moves it.
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(within(dialog).getByRole('combobox')).toBeDisabled()
    expect(within(dialog).getByRole('textbox')).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await act(async () => {
      pending.resolve({ ref_number: 'HR-0001' } as BookRead)
    })
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
  })

  it('marks a Report as reviewed through the same server-confirmed flow', async () => {
    useItems(items, { 1: { service_id: 'Report' } })
    const user = userEvent.setup()
    renderRun()

    await user.click(await screen.findByRole('button', { name: 'Mark as reviewed' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Mark this report as reviewed?')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Mark as reviewed' }))

    await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(1, 11, undefined, 0))
    expect(await screen.findByRole('heading', { name: 'Second paper' })).toBeInTheDocument()
  })

  it('shows the return reason and date from the detail response without reading fields', async () => {
    const returned = version(10, 1, {
      status: 'returned',
      approval_steps: [],
      retained_decisions: [{
        kind: 'approver',
        state: 'returned',
        note: 'Wrong expiry date',
        decided_at: '2026-11-02T10:00:00Z',
        assignee_user_id: 7,
        assignee_name: null,
        assignee_name_ar: null,
      }],
    })
    useItems(items, {
      1: { selected_version_id: 11, versions: [returned, version(11, 2)] },
    })
    renderRun()

    expect(await screen.findByText('You returned an earlier version')).toBeInTheDocument()
    expect(screen.getByText('Wrong expiry date')).toBeInTheDocument()
    expect(screen.getByText(/2 Nov 2026/)).toBeInTheDocument()
    expect(api.getBookVersionFields).not.toHaveBeenCalled()
  })

  it('renders Arabic labels in RTL layout order', async () => {
    await i18n.changeLanguage('ar')
    useItems(items)
    renderRun()

    expect(await screen.findByRole('heading', { name: 'First paper' })).toBeInTheDocument()
    expect(screen.getByText('الكتاب 1 من 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'تخطي' })).toBeInTheDocument()
  })
})
