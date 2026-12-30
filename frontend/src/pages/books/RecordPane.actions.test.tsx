/**
 * RecordPane footer: at most two labelled workflow buttons (from
 * `recordNextStep`), "Open record" as a real link — drafts included — and the
 * More menu with the guarded, deferred Delete.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from 'i18next'
import { api, type BookRead } from '@/lib/api'

import { RecordPane } from './RecordPane'

const scheduleDelete = vi.hoisted(() => vi.fn())
const getBook = vi.hoisted(() => vi.fn())
const markBookInboxDone = vi.hoisted(() => vi.fn())
const gates = vi.hoisted(() => ({ caps: new Set<string>(), role: 'admin' }))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: { ...actual.api, getBook, markBookInboxDone, signBook: vi.fn(), listTemplates: vi.fn().mockResolvedValue({ items: [] }) } }
})
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => gates.caps.has(cap) || gates.caps.has('*') }),
}))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 7, role: gates.role, scoped_role: gates.role === 'inmate_reporter' || gates.role === 'fleet_reporter' ? gates.role : null } }) }))
vi.mock('./RecordDeleteProvider', () => ({
  useRecordDelete: () => ({ scheduleDelete, pendingIds: new Set<number>() }),
}))
vi.mock('./RecordPaperViewer', () => ({
  default: ({ onAddToPdf, onUpload }: { onAddToPdf?: () => void; onUpload?: () => void }) => (
    <div data-testid="viewer">
      {onAddToPdf && <button type="button" onClick={onAddToPdf}>viewer: add pages to PDF</button>}
      {onUpload && <button type="button" onClick={onUpload}>viewer: file a returned scan</button>}
    </div>
  ),
}))

function makeBook(over: Record<string, unknown> = {}): BookRead {
  return {
    id: 1,
    ref_number: 'GS-0001',
    subject: 'Leave request',
    created_at: '2026-07-17T10:00:00',
    service_id: 'General Book',
    approval_state: 'none',
    classification_code: null,
    voided_at: null,
    is_draft: false,
    is_word_book: false,
    edit_session: null,
    signing_path: null,
    access_scope: 'full',
    can_write: true,
    created_by_name: 'Sara',
    created_by_g: null,
    approval_steps: [],
    attachment_paths: [],
    imported_doc: null,
    versions: [
      { id: 11, version_no: 1, document_id: 5, status: 'draft', signed_pdf_url: null, approval_steps: [] },
    ],
    ...over,
  } as unknown as BookRead
}

const onDeleted = vi.fn()

function LocationProbe(): React.JSX.Element {
  return <output data-testid="location">{useLocation().pathname}</output>
}

function renderPane(book: BookRead, size: 'normal' | 'collapsed' = 'normal'): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/books']}>
        <LocationProbe />
        <RecordPane
          book={book}
          mode="inline"
          size={size}
          onSizeChange={vi.fn()}
          nav={() => ({ from: '/books', queue: [book.id], scrollY: 0 })}
          onContinueDraft={vi.fn()}
          onSubmit={vi.fn()}
          onSelectBook={vi.fn()}
          onAddToEmail={vi.fn()}
          onDeleted={onDeleted}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('RecordPane footer', () => {
  beforeEach(() => {
    scheduleDelete.mockClear()
    onDeleted.mockClear()
    gates.caps = new Set(['*'])
    gates.role = 'admin'
    getBook.mockReset()
    getBook.mockRejectedValue(new Error('no detail'))
  })

  it.each(['ledger.send', 'ledger.view'])('does not offer Add to email in More without %s', async (missing) => {
    gates.caps = new Set([
      'books.view', 'books.ledger', 'books.edit', 'books.submit', 'books.approve', 'books.delete',
      'books.override_state', 'documents.scan', 'documents.generate',
      ...(missing === 'ledger.send' ? ['ledger.view'] : ['ledger.send']),
    ])
    getBook.mockResolvedValue(makeBook({ approval_state: 'none' }))
    renderPane(makeBook({ approval_state: 'none' }))
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    expect(screen.queryByRole('menuitem', { name: /Add to email/ })).not.toBeInTheDocument()
  })

  it('adds supporting pages from the preview bar; Word and the separate returned scan stay in More', async () => {
    getBook.mockResolvedValue(makeBook({
      approval_state: 'pending', original_creator_user_id: 7,
      versions: [{ id: 11, version_no: 1, document_id: 5, docx_url: '/5.docx', pdf_url: '/5.pdf', approval_steps: [] }],
    }))
    renderPane(makeBook({ approval_state: 'pending' }))
    const viewer = await screen.findByTestId('viewer')
    const add = await within(viewer).findByRole('button', { name: 'viewer: add pages to PDF' })
    // One door per job: nothing outside the viewer repeats it, and scan filing is not beside it.
    expect(screen.queryByRole('button', { name: 'Add pages to PDF' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit in Word' })).toBeNull()
    expect(within(viewer).queryByRole('button', { name: 'viewer: file a returned scan' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /More/ }))
    expect(await screen.findByRole('menuitem', { name: /File a returned scan/ })).toBeVisible()
    expect(screen.getByRole('menuitem', { name: /Edit in Word/ })).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: /Add pages to PDF/ })).toBeNull()
    await userEvent.keyboard('{Escape}')
    await userEvent.click(add)
    expect(await screen.findByRole('dialog', { name: /Included papers/ })).toBeVisible()
  })

  it.each([true, false])('offers no supporting pages to an author who attaches files only while writing (books.author: %s)', async (author) => {
    gates.role = 'correspondent'
    gates.caps = new Set(['documents.generate', 'books.submit', 'books.ledger', ...(author ? ['books.author'] : [])])
    getBook.mockResolvedValue(makeBook({
      approval_state: 'approved', original_creator_user_id: 7, can_author: author,
      versions: [{ id: 11, version_no: 1, document_id: 5, docx_url: '/5.docx', pdf_url: '/5.pdf', approval_steps: [] }],
    }))
    renderPane(makeBook({ approval_state: 'approved' }))
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    if (author) expect(await screen.findByRole('menuitem', { name: /Edit in Word/ })).toBeVisible()
    else expect(await screen.findByRole('menu')).toBeVisible()
    expect(screen.queryByRole('menuitem', { name: /Add pages to PDF/ })).toBeNull()
    expect(within(screen.getByTestId('viewer')).queryByRole('button', { name: 'viewer: add pages to PDF' })).toBeNull()
  })

  it('offers no supporting pages from the preview to a reader who does not own the record', async () => {
    getBook.mockResolvedValue(makeBook({
      approval_state: 'pending', original_creator_user_id: 99,
      versions: [{ id: 11, version_no: 1, document_id: 5, docx_url: '/5.docx', pdf_url: '/5.pdf', approval_steps: [] }],
    }))
    renderPane(makeBook({ approval_state: 'pending' }))
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    expect(await screen.findByRole('menuitem', { name: /Edit in Word/ })).toBeVisible()
    expect(within(screen.getByTestId('viewer')).queryByRole('button', { name: 'viewer: add pages to PDF' })).toBeNull()
  })

  it('shows the primary and one secondary as labelled buttons, and Open record as a link — for a draft too', async () => {
    renderPane(makeBook())
    expect(await screen.findByRole('button', { name: 'Send for approval' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continue editing' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open full record' })).toHaveAttribute('href', '/books/1')
  })

  it('offers Rebuild beside Send on the fleet author’s unsubmitted vehicle letter', async () => {
    gates.role = 'fleet_reporter'
    gates.caps = new Set(['books.view', 'books.submit', 'documents.generate', 'vehicles.edit'])
    renderPane(makeBook({
      service_id: 'Vehicle Fines', can_rebuild_vehicle_letter: true, original_creator_user_id: 7,
    }))
    expect(await screen.findByRole('button', { name: 'Rebuild letter' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send for approval' })).toBeInTheDocument()
    expect(screen.getByText('Correct the fine or accident in the fleet hub first, then rebuild.')).toBeInTheDocument()
  })

  it('shows who created the record, with the G-number from the detail (list rows carry none)', async () => {
    getBook.mockResolvedValue(makeBook({ created_by_g: 'G1234' }))
    renderPane(makeBook())
    const meta = (await screen.findByText(/Created by/)).closest('p')!
    expect(within(meta).getByText('Sara').tagName).toBe('BDI')
    expect(await within(meta).findByText('G1234')).toBeInTheDocument()
  })

  it('renders the returner note through Quote, not a bare <q>', async () => {
    const steps = [
      { id: 1, kind: 'approver', state: 'returned', assignee_name: 'Ahmed', decided_at: '2026-10-02T09:00:00', note: 'fix the dates' },
    ]
    renderPane(
      makeBook({
        approval_state: 'returned',
        approval_steps: steps,
        versions: [{ id: 11, version_no: 1, document_id: 5, status: 'returned', signed_pdf_url: null, approval_steps: steps }],
      }),
    )
    const note = await screen.findByText('fix the dates')
    expect(note.tagName).toBe('BDI')
    expect(note.parentElement).toHaveTextContent('“fix the dates”')
    expect(note.closest('q')).toBeNull()
  })

  it('deletes a draft from More after a confirm, deferred through scheduleDelete', async () => {
    renderPane(makeBook())
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: /^Delete draft/ }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('GS-0001')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete draft' }))

    expect(scheduleDelete).toHaveBeenCalledWith([{ id: 1, ref: 'GS-0001' }])
    expect(onDeleted).toHaveBeenCalledWith(1)
  })

  it('does not duplicate Send for approval in More when it is already a workflow button', async () => {
    renderPane(makeBook())
    expect(await screen.findByRole('button', { name: 'Send for approval' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /More/ }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).queryByRole('menuitem', { name: 'Send for approval' })).toBeNull()
  })

  it('hides Send for approval on a voided record', async () => {
    renderPane(makeBook({ approval_state: 'none', voided_at: '2026-07-18T00:00:00Z' }))
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).queryByRole('menuitem', { name: 'Send for approval' })).toBeNull()
  })

  it('resets an open Link dialog when switching to another record', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const props = {
      mode: 'inline' as const,
      size: 'normal' as const,
      onSizeChange: vi.fn(),
      nav: () => ({ from: '/books', queue: [1, 2], scrollY: 0 }),
      onContinueDraft: vi.fn(),
      onSubmit: vi.fn(),
      onSelectBook: vi.fn(),
      onAddToEmail: vi.fn(),
      onDeleted,
    }
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RecordPane {...props} book={makeBook({ id: 1, ref_number: 'GS-0001' })} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Link a record' }))
    expect(await screen.findByRole('dialog', { name: 'Link a record' })).toBeVisible()

    rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RecordPane {...props} book={makeBook({ id: 2, ref_number: 'GS-0002' })} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('dialog', { name: 'Link a record' })).toBeNull()
  })

  it('hides Link in More without books.edit even when the record allows writes', async () => {
    gates.caps.clear()
    gates.caps.add('books.create')
    gates.caps.add('books.view')
    gates.caps.add('books.service.General Book')
    gates.caps.add('books.category.15/1')
    gates.caps.add('books.writecategory.15/1')
    gates.role = 'operator'
    renderPane(makeBook())
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    const menu = await screen.findByRole('menu')
    expect(within(menu).queryByRole('menuitem', { name: 'Link a record' })).toBeNull()
    expect(within(menu).getByRole('menuitem', { name: 'Reply' })).toBeVisible()
    expect(within(menu).getByRole('menuitem', { name: 'Create from' })).toBeVisible()
  })

  it('keeps Delete visible but disabled, with the reason, once the record is signed', async () => {
    renderPane(
      makeBook({
        approval_state: 'approved',
        versions: [
          { id: 11, version_no: 1, document_id: 5, status: 'approved', signed_pdf_url: '/api/v1/books/1/signed', signed_source: 'in_app', approval_steps: [] },
        ],
      }),
    )
    await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    const item = await screen.findByRole('menuitem', { name: /Delete record/ })
    expect(item).toHaveAttribute('aria-disabled', 'true')
    expect(item).toHaveTextContent(
      i18n.t('books.reason.inFlight', { action: i18n.t('books.stateOverride.trigger') }),
    )

    await userEvent.click(item)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(scheduleDelete).not.toHaveBeenCalled()
  })

  const signedRow = (assignee_name: string | null): BookRead =>
    makeBook({
      approval_state: 'approved',
      versions: [
        {
          id: 11,
          version_no: 1,
          document_id: 5,
          status: 'approved',
          signed_pdf_url: '/api/v1/books/1/signed',
          signed_source: 'in_app',
          approval_steps: [
            { id: 1, kind: 'approver', state: 'approved', assignee_name, decided_at: '2026-10-02T09:00:00' },
          ],
        },
      ],
      approval_steps: [
        { id: 1, kind: 'approver', state: 'approved', assignee_name, decided_at: '2026-10-02T09:00:00' },
      ],
    })

  describe('decision entry', () => {
    const pendingMine = (over: Record<string, unknown> = {}): BookRead => makeBook({
      approval_state: 'pending',
      versions: [{
        id: 11, version_no: 1, document_id: 5, status: 'pending', signed_pdf_url: null,
        approval_steps: [{ id: 1, step_order: 0, kind: 'approver', assignee_user_id: 7, state: 'pending' }],
      }],
      ...over,
    })

    it('hides Sign & approve on a pending-looking step the server does not let this user sign', async () => {
      renderPane(pendingMine({ access_scope: 'assigned_revision', can_write: false, can_sign: false, can_review: false, selected_version_id: 11 }))
      await screen.findByRole('link', { name: 'Open full record' })
      expect(screen.queryByRole('button', { name: 'Sign & approve' })).not.toBeInTheDocument()
    })

    it('opens the record from Sign & approve instead of signing in the pane', async () => {
      renderPane(pendingMine({ can_sign: true }))
      await userEvent.click(await screen.findByRole('button', { name: 'Sign & approve' }))
      expect(screen.getByTestId('location')).toHaveTextContent(/^\/books\/1$/)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(api.signBook).not.toHaveBeenCalled()
    })

    it('lets the detail record withdraw the list row’s signing flag', async () => {
      let resolveDetail: (book: BookRead) => void = () => {}
      getBook.mockReturnValue(new Promise<BookRead>((resolve) => { resolveDetail = resolve }))
      renderPane(pendingMine({ can_sign: true }))
      expect(await screen.findByRole('button', { name: 'Sign & approve' })).toBeInTheDocument()
      resolveDetail(pendingMine({ can_sign: false }))
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign & approve' })).not.toBeInTheDocument())
    })
  })

  it('never renders a dangling "by ·" when the row carries no approver name', async () => {
    renderPane(signedRow(null))
    expect(await screen.findByText(/Signed ·/)).toBeInTheDocument()
    expect(screen.queryByText(/Signed by/)).not.toBeInTheDocument()
  })

  it('uses the detail record for the signer name when the list row lacks it', async () => {
    getBook.mockResolvedValue(signedRow('Ahmed'))
    renderPane(signedRow(null))
    expect(await screen.findByText(/Signed by/)).toHaveTextContent('Ahmed')
  })

  describe('Delete gates', () => {
    async function openMore(): Promise<void> {
      await userEvent.click(await screen.findByRole('button', { name: /More/ }))
    }

    it('hides Delete without books.delete', async () => {
      gates.caps = new Set(['books.read'])
      renderPane(makeBook())
      await openMore()
      expect(screen.queryByRole('menuitem', { name: /Delete/ })).not.toBeInTheDocument()
    })

    it('hides Delete for an inmate reporter', async () => {
      gates.role = 'inmate_reporter'
      renderPane(makeBook())
      await screen.findByRole('link', { name: 'Open full record' })
      const more = screen.queryByRole('button', { name: /More/ })
      if (more) await userEvent.click(more)
      expect(screen.queryByRole('menuitem', { name: /Delete/ })).not.toBeInTheDocument()
    })

    it('hides Delete when access_scope is not full', async () => {
      renderPane(makeBook({ access_scope: 'limited' }))
      await openMore()
      expect(screen.queryByRole('menuitem', { name: /Delete/ })).not.toBeInTheDocument()
    })

    it('blocks Delete with the Word-session reason during a live edit session', async () => {
      renderPane(makeBook({ is_word_book: true, edit_session: { state: 'active' } }))
      await openMore()
      const item = await screen.findByRole('menuitem', { name: /Delete/ })
      expect(item).toHaveAttribute('aria-disabled', 'true')
      expect(item).toHaveTextContent(i18n.t('books.reason.wordSession'))
      await userEvent.click(item)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(scheduleDelete).not.toHaveBeenCalled()
    })
  })

  describe('recipient tools', () => {
    const received = (): BookRead => makeBook({
      can_write: false,
      my_inbox: {
        id: 1, purpose: 'action', sent_by_user_id: 3, sent_by_name: 'Khalid', sent_at: '2026-10-12T09:00:00Z',
        note: 'please handle', read_at: null, done_at: null, archived_at: null,
      },
    })

    it('lives in More, not in the preview body', async () => {
      renderPane(received())
      await screen.findByRole('link', { name: 'Open full record' })
      expect(screen.queryByRole('button', { name: 'Mark as done' })).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: /More/ }))
      const menu = await screen.findByRole('menu')
      expect(menu).toHaveTextContent(/Sent to you by .Khalid.For action/)
      expect(menu).toHaveTextContent('please handle')
      expect(within(menu).getByRole('menuitem', { name: 'Archive' })).toBeVisible()
    })

    it('stays on the collapsed rail and acts on the record', async () => {
      markBookInboxDone.mockResolvedValue({})
      renderPane(received(), 'collapsed')
      const rail = screen.getByRole('group', { name: /Sent to you by .Khalid./ })
      await userEvent.click(within(rail).getByRole('button', { name: 'Mark as done' }))
      expect(markBookInboxDone).toHaveBeenCalledWith(1)
    })
  })
})
