import { useState } from 'react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import type { BookRead } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import i18n from '@/lib/i18n'
import { useRecordRowMenu } from './useRecordRowMenu'
import { RecordRowMenu } from './RecordRowMenu'

const { hasCapability, scheduleDelete } = vi.hoisted(() => ({
  hasCapability: vi.fn(),
  scheduleDelete: vi.fn(),
}))

vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 7, role: 'admin' } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: hasCapability }) }))
vi.mock('./RecordDeleteProvider', () => ({
  useRecordDelete: () => ({ scheduleDelete, pendingIds: new Set<number>() }),
}))
vi.mock('@/components/books/DeriveRecordDialog', () => ({
  DeriveRecordDialog: ({ book, kind }: { book: BookRead; kind: string }) => <output>{kind}:{book.id}</output>,
}))
vi.mock('@/components/books/SendRecordDialog', () => ({ SendRecordDialog: () => null }))
vi.mock('@/components/books/ChangeConfidentialityDialog', () => ({ ChangeConfidentialityDialog: () => null }))
vi.mock('@/components/books/LinkRecordDialog', () => ({
  LinkRecordDialog: ({ book, open }: { book: BookRead; open: boolean }) => (open ? <div role="dialog" aria-label="Link a record">link:{book.id}</div> : null),
}))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getBook: vi.fn(),
      markBookInboxDone: vi.fn().mockResolvedValue({}),
      undoBookInboxDone: vi.fn().mockResolvedValue({}),
      archiveBookInbox: vi.fn().mockResolvedValue({}),
      unarchiveBookInbox: vi.fn().mockResolvedValue({}),
      getSignatureEditor: vi.fn().mockResolvedValue({ can_adjust: false, can_identify: false }),
    },
  }
})

function book(id: number, overrides: Partial<BookRead> = {}): BookRead {
  return {
    id, ref_number: `GS-000${id}`, subject: `Record ${id}`, confidentiality: 'general',
    service_id: 'General Book', approval_state: 'pending', versions: [], attachment_paths: [],
    imported_doc: null, can_send: false, can_change_confidentiality: false, my_inbox: null,
    access_scope: 'full',
    ...overrides,
  } as BookRead
}

function Harness({
  row,
  detailKey,
  onDeleted,
  onSubmit,
  isScopedRole = false,
}: {
  row: BookRead
  detailKey: readonly unknown[]
  onDeleted?: (id: number) => void
  onSubmit?: (id: number) => void
  isScopedRole?: boolean
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [reading, setReading] = useState(false)
  const actualDetail = useQuery({
    queryKey: detailKey,
    queryFn: () => api.getBook(row.id),
    enabled: reading,
  })
  const menu = useRecordRowMenu({ open: vi.fn(), isScopedRole, onDeleted, onSubmit })
  const location = useLocation()
  return <>
    <RecordRowMenu book={row} itemsFor={menu.itemsFor} open={open} onOpenChange={(next) => {
      if (next) menu.onMenuOpen(row)
      setOpen(next)
    }} />
    {menu.dialogs}
    <button onClick={() => setReading(true)}>Read record</button>
    <output data-testid="actual-detail">{actualDetail.data?.subject}</output>
    <output data-testid="location">{location.pathname}{location.search}</output>
  </>
}

function setup(
  row: BookRead,
  detailKey: readonly unknown[] = ['books', 'detail', row.id],
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } }),
  handlers?: { onDeleted?: (id: number) => void; onSubmit?: (id: number) => void; isScopedRole?: boolean },
): QueryClient {
  render(<QueryClientProvider client={client}><MemoryRouter initialEntries={['/books']}>
    <Harness
      row={row}
      detailKey={detailKey}
      onDeleted={handlers?.onDeleted}
      onSubmit={handlers?.onSubmit}
      isScopedRole={handlers?.isScopedRole}
    />
  </MemoryRouter></QueryClientProvider>)
  return client
}

async function openMenu(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /Actions for/ }))
  await screen.findByRole('menu')
}

beforeEach(() => {
  vi.clearAllMocks()
  hasCapability.mockReturnValue(true)
  vi.mocked(api.getBook).mockResolvedValue(book(2))
})

describe('useRecordRowMenu email action', () => {
  it.each(['ledger.send', 'ledger.view'])('is absent without %s', async (missing) => {
    hasCapability.mockImplementation((cap: string) => cap !== missing)
    setup(book(1, { versions: [{ id: 10, version_no: 1, status: 'none', document_id: 5, signed_pdf_url: null, approval_steps: [] }] } as never))
    await openMenu()
    expect(screen.queryByRole('menuitem', { name: /Email via Outlook/ })).not.toBeInTheDocument()
  })
})

describe('Record row actions', () => {
  it('does not reuse fresh preview or record detail data for a menu peek', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    const cached = book(2, { subject: 'Already read', can_send: true })
    client.setQueryData(['books', 'detail', 2], cached)
    client.setQueryData(['books', 'detail', 2, null], cached)
    const peek = book(2, { subject: 'Unread peek', can_change_confidentiality: true })
    vi.mocked(api.getBook).mockResolvedValue(peek)
    setup(book(2), ['books', 'detail', 2], client)

    await openMenu()

    await screen.findByRole('menuitem', { name: /Change level/ })
    expect(api.getBook).toHaveBeenCalledExactlyOnceWith(2, undefined, { markRead: false })
    expect(screen.queryByRole('menuitem', { name: /Send to/ })).toBeNull()
    expect(client.getQueryData(['books', 'detail-peek', 2])).toEqual(peek)
    expect(client.getQueryData(['books', 'detail', 2])).toEqual(cached)
    expect(client.getQueryData(['books', 'detail', 2, null])).toEqual(cached)
  })

  it.each([
    { surface: 'preview', detailKey: ['books', 'detail', 2] },
    { surface: 'record', detailKey: ['books', 'detail', 2, null] },
  ])('cannot seed the $surface detail cache or bypass its read request', async ({ detailKey }) => {
    const peek = book(2, { subject: 'Unread peek' })
    const read = book(2, { subject: 'Actually read' })
    vi.mocked(api.getBook).mockResolvedValueOnce(peek).mockResolvedValueOnce(read)
    const client = setup(book(2), detailKey)

    await openMenu()
    await waitFor(() => expect(client.getQueryData(['books', 'detail-peek', 2])).toEqual(peek))
    expect(client.getQueryData(['books', 'detail', 2])).toBeUndefined()
    expect(client.getQueryData(['books', 'detail', 2, null])).toBeUndefined()
    expect(api.getBook).toHaveBeenCalledExactlyOnceWith(2, undefined, { markRead: false })

    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('button', { name: 'Read record' }))

    await waitFor(() => expect(screen.getByTestId('actual-detail')).toHaveTextContent('Actually read'))
    expect(api.getBook).toHaveBeenNthCalledWith(2, 2)
    expect(client.getQueryData(detailKey)).toEqual(read)
    expect(client.getQueryData(['books', 'detail-peek', 2])).toEqual(peek)
  })

  it('does not offer Link when the record is writable but books.edit is absent', async () => {
    hasCapability.mockImplementation((capability: string) => capability !== 'books.edit')
    const writable = book(2, { can_write: true })
    vi.mocked(api.getBook).mockResolvedValue(writable)
    const client = setup(writable)

    await openMenu()
    await waitFor(() => expect(client.getQueryData(['books', 'detail-peek', 2])).toEqual(writable))

    expect(screen.queryByRole('menuitem', { name: 'Link a record' })).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Link a record' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Reply' })).toBeInTheDocument()
  })

  it('fetches a read-free peek only on menu entry, then offers its relevant tools and reply descriptors', async () => {
    vi.mocked(api.getBook).mockResolvedValue(book(2, { can_send: true, can_change_confidentiality: true }))
    const client = setup(book(2))
    expect(api.getBook).not.toHaveBeenCalled()
    await openMenu()
    await screen.findByRole('menuitem', { name: /Send to/ })
    expect(api.getBook).toHaveBeenCalledWith(2, undefined, { markRead: false })
    expect(client.getQueryData(['books', 'detail-peek', 2])).toEqual(book(2, { can_send: true, can_change_confidentiality: true }))
    expect(client.getQueryData(['books', 'detail', 2])).toBeUndefined()
    expect(screen.getByRole('menuitem', { name: /Change level/ })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Download PDF' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Print' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Mark as done' })).toBeNull()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Reply' }))
    expect(screen.getByText('reply:2')).toBeInTheDocument()
  })

  it('runs recipient descriptors against the menu record rather than the preview selection', async () => {
    vi.mocked(api.getBook).mockResolvedValue(book(7, { my_inbox: {
      id: 1, purpose: 'action', sent_by_user_id: 3, sent_by_name: 'Sara', sent_at: '2026-01-01',
      note: null, read_at: null, done_at: null, archived_at: null,
    } }))
    setup(book(7))
    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Mark as done' }))
    await waitFor(() => expect(api.markBookInboxDone).toHaveBeenCalledWith(7))
  })

  it('prints the available PDF using record print mode even when the default paper is an image', async () => {
    vi.mocked(api.getBook).mockResolvedValue(book(2, { attachment_paths: ['first.png', 'second.pdf'] }))
    const opened = { opener: window }
    const open = vi.spyOn(window, 'open').mockReturnValue(opened as Window)
    setup(book(2))
    await openMenu()
    expect(await screen.findByRole('menuitem', { name: 'Download PDF' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Print' }))
    expect(open).toHaveBeenCalledWith('/books/2?print=1&paper=scan-1', '_blank')
    expect(opened.opener).toBeNull()
    open.mockRestore()
  })

  it('shows Author profile only once the peek detail carries created_by_g, never from the bare row', async () => {
    let resolvePeek!: (value: BookRead) => void
    const pendingPeek = new Promise<BookRead>((resolve) => { resolvePeek = resolve })
    vi.mocked(api.getBook).mockReturnValueOnce(pendingPeek)
    setup(book(2, { created_by_name: 'Fatima', created_by_g: 'G-9999' }))

    await openMenu()
    expect(screen.queryByRole('menuitem', { name: /Author profile/ })).toBeNull()

    resolvePeek(book(2, { created_by_name: 'Fatima', created_by_g: 'G-20115' }))
    const authorItem = await screen.findByRole('menuitem', { name: /Author profile/ })
    expect(authorItem).toHaveTextContent('G-20115')
    await userEvent.click(authorItem)
    expect(screen.getByTestId('location')).toHaveTextContent('/employees/G-20115')
  })

  it('hides Employee profile and Author profile without employees.view', async () => {
    hasCapability.mockImplementation((cap: string) => cap !== 'employees.view')
    const full = book(2, {
      employee_id: 'G-10482',
      employee_name_snapshot: 'Ahmed',
      created_by_name: 'Fatima',
      created_by_g: 'G-20115',
    })
    vi.mocked(api.getBook).mockResolvedValue(full)
    setup(full)

    await openMenu()
    await screen.findByRole('menuitem', { name: 'Open full record' })
    expect(screen.queryByRole('menuitem', { name: /Employee profile/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /Author profile/ })).toBeNull()
  })

  it('disables row Delete with the in-flight reason on a signed record', async () => {
    const signed = book(2, { approval_state: 'approved', can_write: true })
    vi.mocked(api.getBook).mockResolvedValue(signed)
    setup(signed)

    await openMenu()
    const del = await screen.findByRole('menuitem', { name: /^Delete record/ })
    expect(del).toHaveAttribute('aria-disabled', 'true')
    expect(del).toHaveTextContent(
      i18n.t('books.reason.inFlight', { action: i18n.t('books.stateOverride.trigger') }),
    )
    await userEvent.click(del)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(scheduleDelete).not.toHaveBeenCalled()
  })

  it('confirms row Delete on a draft, schedules delete and notifies onDeleted', async () => {
    const draft = book(2, { approval_state: 'none', can_write: true })
    vi.mocked(api.getBook).mockResolvedValue(draft)
    const onDeleted = vi.fn()
    setup(draft, undefined, undefined, { onDeleted })

    await openMenu()
    await userEvent.click(await screen.findByRole('menuitem', { name: /^Delete draft/ }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('GS-0002')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete draft' }))

    expect(scheduleDelete).toHaveBeenCalledWith([{ id: 2, ref: 'GS-0002' }])
    expect(onDeleted).toHaveBeenCalledWith(2)
  })

  it('shows Mark as read only for an unread inbox record and calls getBook with markRead: true while peek stays markRead: false', async () => {
    const unread = book(7, {
      my_inbox: {
        id: 1, purpose: 'info', sent_by_user_id: 3, sent_by_name: 'Sara', sent_at: '2026-01-01',
        note: null, read_at: null, done_at: null, archived_at: null,
      },
    })
    vi.mocked(api.getBook)
      .mockResolvedValueOnce(unread)
      .mockResolvedValueOnce({ ...unread, my_inbox: { ...unread.my_inbox!, read_at: '2026-01-02' } })
    setup(unread)

    await openMenu()
    const markRead = await screen.findByRole('menuitem', { name: 'Mark as read' })
    expect(api.getBook).toHaveBeenNthCalledWith(1, 7, undefined, { markRead: false })
    await userEvent.click(markRead)
    await waitFor(() => expect(api.getBook).toHaveBeenNthCalledWith(2, 7, undefined, { markRead: true }))
  })

  it('hides Mark as read when the inbox record is already read', async () => {
    const read = book(7, {
      my_inbox: {
        id: 1, purpose: 'info', sent_by_user_id: 3, sent_by_name: 'Sara', sent_at: '2026-01-01',
        note: null, read_at: '2026-01-02', done_at: null, archived_at: null,
      },
    })
    vi.mocked(api.getBook).mockResolvedValue(read)
    setup(read)

    await openMenu()
    await screen.findByRole('menuitem', { name: 'Mark as done' })
    expect(screen.queryByRole('menuitem', { name: 'Mark as read' })).toBeNull()
  })

  it('offers Link a record for an editor with full access and keeps the dialog open after the menu closes', async () => {
    const editable = book(2, { can_write: true, access_scope: 'full' })
    vi.mocked(api.getBook).mockResolvedValue(editable)
    setup(editable)

    await openMenu()
    const linkItem = await screen.findByRole('menuitem', { name: 'Link a record' })
    await userEvent.click(linkItem)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(await screen.findByRole('dialog', { name: 'Link a record' })).toHaveTextContent('link:2')
  })

  it('hides Send for approval on a voided record', async () => {
    const voided = book(2, {
      approval_state: 'none',
      can_write: true,
      voided_at: '2026-01-05T00:00:00Z',
      versions: [
        {
          id: 1,
          version_no: 1,
          trigger: 'initial',
          status: 'draft',
          document_id: 5,
          has_fields: false,
          created_at: '2026-01-01T00:00:00Z',
          manager_sig_embedded: false,
          approval_steps: [],
        },
      ],
    })
    vi.mocked(api.getBook).mockResolvedValue(voided)
    setup(voided, undefined, undefined, { onSubmit: vi.fn() })

    await openMenu()
    await screen.findByRole('menuitem', { name: 'Open full record' })
    expect(screen.queryByRole('menuitem', { name: /Send for approval/ })).toBeNull()
  })

  it('renders the inbox block before the Open group', async () => {
    const received = book(7, {
      my_inbox: {
        id: 1, purpose: 'action', sent_by_user_id: 3, sent_by_name: 'Sara', sent_at: '2026-01-01',
        note: null, read_at: null, done_at: null, archived_at: null,
      },
    })
    vi.mocked(api.getBook).mockResolvedValue(received)
    setup(received)

    await openMenu()
    const menu = await screen.findByRole('menu')
    const markRead = await within(menu).findByRole('menuitem', { name: 'Mark as read' })
    const openGroupLabel = within(menu).getByText('Open')
    const openRecord = within(menu).getByRole('menuitem', { name: 'Open full record' })
    expect(Boolean(markRead.compareDocumentPosition(openGroupLabel) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
    expect(Boolean(markRead.compareDocumentPosition(openRecord) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  })

  it('hides View linked records for a scoped role', async () => {
    const full = book(2, { access_scope: 'full' })
    vi.mocked(api.getBook).mockResolvedValue(full)
    setup(full, undefined, undefined, { isScopedRole: true })

    await openMenu()
    await screen.findByRole('menuitem', { name: 'Open full record' })
    expect(screen.queryByRole('menuitem', { name: /View linked records/ })).toBeNull()
  })
})
