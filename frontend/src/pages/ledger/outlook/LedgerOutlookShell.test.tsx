import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LedgerEntryRead, LedgerListItem } from '@/lib/api'
import { api } from '@/lib/api'
import { LedgerOutlookShell } from './LedgerOutlookShell'
import { activityEmoji } from './contextResolve'
import { toast } from '@/lib/toast'

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: {
      ...real.api,
      listLedger: vi.fn(),
      getLedgerEntry: vi.fn(),
      deleteLedgerEntry: vi.fn().mockResolvedValue(undefined),
      getSmartFolderSuggestions: vi.fn().mockResolvedValue([]),
      // Reached through the hosted handoff dialog.
      listLedgerContacts: vi.fn().mockResolvedValue([]),
      listRecipientLists: vi.fn().mockResolvedValue([]),
      lookupEmployees: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      getEmailAccount: vi.fn().mockResolvedValue({ enabled: true }),
      emailHandoff: vi.fn(),
    },
  }
})
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/lib/useIdentity', () => ({
  useIdentity: () => ({ identity: { email: 'me@gssg.ae' }, isAdmin: false }),
}))
// HugeRTE can't mount in jsdom — sentinel div (repo-wide convention).
vi.mock('@/components/ui/rich-editor', () => ({
  RichEditor: ({ name }: { name: string }) => <div data-testid={`rich-editor-${name}`} />,
}))
const { isMobile } = vi.hoisted(() => ({ isMobile: { value: false } }))
const access = vi.hoisted(() => ({ send: true, view: true, people: 0 }))
vi.mock('@/lib/authContext', async (load) => ({ ...(await load<object>()), useAuth: () => ({ status: 'authed', user: null }) }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (cap: string) => (cap === 'ledger.view' && access.view) || (cap === 'ledger.send' && access.send),
  }),
}))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => isMobile.value }))
vi.mock('@/lib/toast', () => ({
  toast: Object.assign(vi.fn(() => 'trash-toast-id'), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }),
}))
vi.mock('./useSyncStatus', () => ({ useSyncStatus: () => ({ status: null }) }))
vi.mock('./useContextSource', () => ({ useContextSource: () => ({ peopleCount: access.people, entry: null, attachments: [], bookRefs: [] }) }))
// Stubbed down to the one shell-relevant affordance: the ＋New email button.
// The stub reproduces the real rail's accessible name (`aria-label` →
// `ledger.outlook.newEmail`) so the click target is the same one users hit.
vi.mock('./FolderRail', () => ({
  FolderRail: ({ onNewEmail, onToggleAllMail }: { onNewEmail?: () => void; onToggleAllMail: (all: boolean) => void }) => (
    <>{onNewEmail && <button type="button" onClick={onNewEmail}>ledger.outlook.newEmail</button>}<button type="button" onClick={() => onToggleAllMail(true)}>All mail</button></>
  ),
}))
vi.mock('./ContextPanel', () => ({ ContextPanel: ({ onEmail }: { onEmail?: (id: string) => void }) =>
  onEmail ? <button onClick={() => onEmail('G1')}>Email employee</button> : null }))
vi.mock('./ReadingPaneSlot', () => ({ ReadingPaneSlot: ({ selectedId, scope, onReply, onReplyAll, onForward }: {
  selectedId: number | null
  scope?: string
  onReply?: (mail: LedgerEntryRead) => void
  onReplyAll?: (mail: LedgerEntryRead) => void
  onForward?: (mail: LedgerEntryRead) => void
}) => {
  const mail = entry(42) as unknown as LedgerEntryRead
  return <div data-testid="reading-pane" data-scope={scope}>
    {selectedId ?? 'none'}
    {selectedId && onReply && <button onClick={() => onReply(mail)}>Reply</button>}
    {selectedId && onReplyAll && <button onClick={() => onReplyAll(mail)}>Reply all</button>}
    {selectedId && onForward && <button onClick={() => onForward(mail)}>Forward</button>}
  </div>
} }))
vi.mock('./MessageList', () => ({ MessageList: ({ items, onSelect, onBulkTrash, onDelete }: {
  items: LedgerListItem[]
  onSelect: (id: number) => void
  onBulkTrash: (ids: number[]) => void
  onDelete: (entry: { id: number }) => void
}) => (
  <div data-testid="message-list">
    <button type="button" onClick={() => onBulkTrash(items.map((item) => item.id))}>Trash all</button>
    {items.map((item) => <span key={item.id}>
      <button type="button" onClick={() => onSelect(item.id)}>{item.id}</button>
      <button type="button" onClick={() => onDelete(item)}>Trash {item.id}</button>
    </span>)}
  </div>
) }))
vi.mock('./SuggestionBanner', () => ({ SuggestionBanner: () => null }))
vi.mock('./ReviewSuggestionsSheet', () => ({ ReviewSuggestionsSheet: () => null }))
vi.mock('./CreateSmartFolderDialog', () => ({ CreateSmartFolderDialog: () => null }))

const entry = (id: number): LedgerListItem => ({
  id,
  entry_date: '2026-08-10',
  direction: 'incoming',
  channel: 'email',
  counterparty: 'Sender',
  subject: `Entry ${id}`,
  tags: [],
  attachment_count: 0,
  related_book_id: null,
  related_employee_id: null,
  created_at: '2026-08-10T09:00:00Z',
  updated_at: '2026-08-10T09:00:00Z',
  deleted_at: null,
  read_at: null,
  flagged: false,
  snippet: '',
})

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.search}</output>
}

const matchMedia = window.matchMedia.bind(window)
afterEach(() => {
  access.send = true
  access.view = true
  access.people = 0
  vi.unstubAllGlobals()
})

function renderShell(initialEntry: string, state?: Record<string, unknown>) {
  const [pathname, search] = initialEntry.split('?')
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal('matchMedia', (query: string) => {
    const max = /max-width: (\d+)px/.exec(query)
    return { ...matchMedia(query), matches: !!max && Number(max[1]) >= (isMobile.value ? 390 : window.innerWidth) }
  })
  const router = createMemoryRouter([{
    path: '/ledger/email', element: <><LedgerOutlookShell /><LocationProbe /></>,
  }], { initialEntries: [{ pathname, search: search ? `?${search}` : '', state: state ?? null }] })
  render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>)
  return router
}

beforeEach(() => { vi.stubGlobal('innerWidth', 1440) })

describe('LedgerOutlookShell mail URLs', () => {
  beforeEach(() => {
    vi.mocked(api.listLedger).mockResolvedValue({ items: [entry(42)], total: 1, limit: 500, offset: 0 })
    vi.mocked(api.getSmartFolderSuggestions).mockResolvedValue([])
    vi.mocked(api.getLedgerEntry).mockResolvedValue(entry(42) as unknown as LedgerEntryRead)
  })

  it.each(['send', 'view'] as const)('hides every compose entry and clears denied direct links and prefills without ledger.%s', async (missing) => {
    access[missing] = false
    const router = renderShell('/ledger/email?mail=42&action=compose', { composePrefill: { subject: 'Private draft' } })
    await waitFor(() => expect(router.state.location.search).toBe('?mail=42'))
    expect(router.state.location.state).toBeNull()
    expect(screen.getByTestId('reading-pane')).toHaveTextContent('42')
    expect(screen.queryByRole('button', { name: /newEmail|Reply|Forward|Email employee/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'compose.title.new' })).not.toBeInTheDocument()
  })

  it('uses the People sheet at 800px in RTL and returns to the open mail on Escape', async () => {
    vi.stubGlobal('innerWidth', 800)
    const dir = document.documentElement.dir
    document.documentElement.dir = 'rtl'
    access.people = 1
    try {
      renderShell('/ledger/email?mail=42')
      expect(screen.queryByRole('button', { name: 'Email employee' })).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'ledger.outlook.peopleSheet' }))
      expect(screen.getByRole('dialog')).toContainElement(screen.getByRole('button', { name: 'Email employee' }))
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByTestId('reading-pane')).toHaveTextContent('42')
    } finally { document.documentElement.dir = dir }
  })

  it('opens mail from the shareable mail parameter', async () => {
    renderShell('/ledger/email?mail=42')
    await waitFor(() => expect(screen.getByTestId('reading-pane')).toHaveTextContent('42'))
    expect(screen.getByTestId('location')).toHaveTextContent('?mail=42')
  })

  it.each([false, true])('threads All-mail scope through the shared pane and hydration (mobile=%s)', async (mobile) => {
    isMobile.value = mobile
    try {
      renderShell(mobile ? '/ledger/email' : '/ledger/email?mail=42')
      if (mobile) await userEvent.click(screen.getByRole('button', { name: 'ledger.outlook.foldersTrigger' }))
      await userEvent.click(screen.getAllByRole('button', { name: 'All mail' })[0])
      if (mobile) {
        await userEvent.keyboard('{Escape}')
        await userEvent.click(await screen.findByRole('button', { name: '42' }))
      }
      await waitFor(() => expect(screen.getByTestId('reading-pane')).toHaveAttribute('data-scope', 'all'))
      await waitFor(() => expect(api.getLedgerEntry).toHaveBeenCalledWith(42, 'all'))
    } finally {
      isMobile.value = false
    }
  })

  it('mobile mail Back returns to the mailbox list URL', async () => {
    isMobile.value = true
    try {
      renderShell('/ledger/email')
      await userEvent.click(await screen.findByRole('button', { name: '42' }))
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?mail=42'))
      await userEvent.click(screen.getByRole('button', { name: 'ledger.outlook.back' }))
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(''))
      expect(screen.getByTestId('message-list')).toBeInTheDocument()
    } finally {
      isMobile.value = false
    }
  })
})

describe('LedgerOutlookShell activity deep links', () => {
  beforeEach(() => {
    vi.mocked(api.listLedger).mockReset()
    vi.mocked(api.getSmartFolderSuggestions).mockResolvedValue([])
    vi.mocked(api.getLedgerEntry).mockReset()
  })

  it('opens the exact ledger entry and keeps it in the URL', async () => {
    vi.mocked(api.listLedger).mockResolvedValue({ items: [entry(42), entry(7)], total: 2, limit: 500, offset: 0 })
    vi.mocked(api.getLedgerEntry).mockResolvedValue(entry(42) as unknown as LedgerEntryRead)
    renderShell('/ledger/email?mail=42&keep=1')
    await waitFor(() => expect(screen.getByTestId('reading-pane')).toHaveTextContent('42'))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?mail=42&keep=1'))
  })

  it('hydrates an off-list outgoing target independently of the current list', async () => {
    vi.mocked(api.listLedger).mockResolvedValue({ items: [entry(7)], total: 1, limit: 500, offset: 0 })
    vi.mocked(api.getLedgerEntry).mockResolvedValue(entry(42) as unknown as LedgerEntryRead)
    renderShell('/ledger/email?mail=42&keep=1')
    await waitFor(() => expect(screen.getByTestId('reading-pane')).toHaveTextContent('42'))
    expect(api.getLedgerEntry).toHaveBeenCalledWith(42, undefined)
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?mail=42&keep=1'))
  })

  it('renders an exact-target error and retries without dropping the mail link', async () => {
    vi.mocked(api.listLedger).mockResolvedValue({ items: [entry(7)], total: 1, limit: 500, offset: 0 })
    vi.mocked(api.getLedgerEntry)
      .mockRejectedValueOnce(new Error('not found'))
      .mockResolvedValueOnce(entry(42) as unknown as LedgerEntryRead)
    renderShell('/ledger/email?mail=42&keep=1')
    const retry = await screen.findByRole('button', { name: 'common.retry' })
    expect(screen.getByRole('alert')).toHaveTextContent('pageError.title')
    expect(screen.getByTestId('location')).toHaveTextContent('?mail=42&keep=1')
    await userEvent.click(retry)
    await waitFor(() => expect(screen.getByTestId('reading-pane')).toHaveTextContent('42'))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?mail=42&keep=1'))
  })
})

/**
 * The compose entry point now hands the mail off to the user's Outlook instead
 * of sending over SMTP, so the surface the shell opens must offer the two
 * handoff modes and a handoff submit — never the composer's "Send".
 * `t` is stubbed key-as-text above, so the names asserted here are the i18n
 * keys the dialog must use (same convention as `common.retry` above).
 */
describe('LedgerOutlookShell Outlook handoff surface', () => {
  beforeEach(() => {
    vi.mocked(api.listLedger).mockResolvedValue({ items: [], total: 0, limit: 500, offset: 0 })
    vi.mocked(api.getSmartFolderSuggestions).mockResolvedValue([])
    vi.mocked(api.getLedgerEntry).mockReset()
    // The reference-PDF prefetch is a real `fetch` against a relative URL; keep
    // it offline so the dialog exercises its skip-on-failure path.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each(['ledger.outlook.newEmail', 'Reply', 'Reply all', 'Forward'])('protects %s attachments on Back and discards only on confirmation', async (action) => {
    vi.mocked(api.getLedgerEntry).mockResolvedValue(entry(42) as unknown as LedgerEntryRead)
    const router = renderShell('/ledger/email?mail=42')
    await userEvent.click(screen.getByRole('button', { name: action }))
    await waitFor(() => expect(screen.getByRole('radio', { name: 'ledger.outlook.handoff.modeDraft' })).toBeChecked())
    const file = new File(['%PDF'], 'unsent.pdf', { type: 'application/pdf' })
    await userEvent.upload(document.querySelector<HTMLInputElement>('input[type=file]')!, file)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    await act(async () => { await router.navigate(-1) })
    await userEvent.click(await screen.findByRole('button', { name: 'ledger.draftCompose.keepEditing' }))
    expect(screen.getByText('unsent.pdf')).toBeVisible()
    if (action === 'Forward') expect(screen.getByDisplayValue('FW: Entry 42')).toBeVisible()
    await act(async () => { await router.navigate(-1) })
    await userEvent.click(await screen.findByRole('button', { name: 'ledger.draftCompose.discard' }))
    expect(await screen.findByTestId('reading-pane')).toHaveTextContent('42')
    expect(router.state.location.search).toBe('?mail=42')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    expect(api.emailHandoff).not.toHaveBeenCalled()
  })

  it('New email opens the handoff surface with both modes, not the SMTP composer', async () => {
    renderShell('/ledger/email')
    await userEvent.click(
      await screen.findByRole('button', { name: 'ledger.outlook.newEmail' }),
    )
    // Two mutually exclusive modes, explicitly chosen — never a hidden default.
    expect(
      await screen.findByRole('radio', { name: 'ledger.outlook.handoff.modeDraft' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('radio', { name: 'ledger.outlook.handoff.modeMailto' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'ledger.outlook.handoff.submit' }),
    ).toBeInTheDocument()
    // This surface hands off; it never sends. The composer's Send must be gone.
    expect(screen.queryByRole('button', { name: 'compose.send' })).not.toBeInTheDocument()
  })

  it('opens compose from ?action=compose as a page in place of the mailbox', async () => {
    renderShell('/ledger/email?action=compose')
    expect(
      await screen.findByRole('region', { name: 'compose.title.new' }),
    ).toBeInTheDocument()
    expect(screen.queryByTestId('message-list')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'ledger.outlook.back' }))
    expect(await screen.findByTestId('message-list')).toBeInTheDocument()
    expect(screen.getByTestId('location').textContent).toBe('')
  })

  it('keeps a text-only draft on cancelled navigation and releases the guard after successful handoff', async () => {
    vi.mocked(api.emailHandoff).mockResolvedValue({ ledger_entry_id: 77, mode: 'draft' })
    const router = renderShell('/ledger/email', { composePrefill: { to: ['hr@gssg.ae'], subject: 'Draft' } })
    const subject = await screen.findByDisplayValue('Draft')
    await userEvent.type(subject, ' changes')
    await act(async () => { await router.navigate('/ledger/email') })
    await userEvent.keyboard('{Escape}')
    expect(screen.getByDisplayValue('Draft changes')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'ledger.outlook.handoff.submit' }))
    expect(await screen.findByTestId('message-list')).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.emailHandoff).toHaveBeenCalledTimes(1)
  })

  it('consumes a route-state basket prefill into the handoff surface', async () => {
    // Exactly what BookRecordPage / EmailBasketTray push through navigate state.
    renderShell('/ledger/email', {
      composePrefill: {
        to: ['hr@gssg.ae'],
        subject: 'طلب اجازة سنوية',
        bodyHtml: '<p>body</p>',
        references: [
          { kind: 'book', id: 48, label: 'GS-0048', token: 'GS-0048', docId: 900 },
        ],
        attachRefPdf: true,
      },
    })
    expect(await screen.findByDisplayValue('طلب اجازة سنوية')).toBeInTheDocument()
    expect(screen.getByText('hr@gssg.ae')).toBeInTheDocument()
    expect(screen.getByText('GS-0048')).toBeInTheDocument()
  })
})

describe('activityEmoji', () => {
  it('supports duty location history in the unified activity feed', () => {
    expect(activityEmoji('duty_location')).toBe('📍')
  })
})

describe('LedgerOutlookShell deferred Trash', () => {
  beforeEach(() => {
    vi.mocked(toast).mockClear()
    vi.mocked(toast.dismiss).mockClear()
    vi.mocked(toast.error).mockClear()
    vi.mocked(api.deleteLedgerEntry).mockClear()
    vi.mocked(api.listLedger).mockResolvedValue({ items: [entry(42), entry(7)], total: 2, limit: 500, offset: 0 })
    vi.mocked(api.getSmartFolderSuggestions).mockResolvedValue([])
  })

  afterEach(() => vi.useRealTimers())

  it('offers one Undo restoring the entire bulk selection without deleting anything', async () => {
    renderShell('/ledger/email')
    await screen.findByRole('button', { name: '42' })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Trash all' }))
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith('ledger.outlook.movedToTrashMany', expect.objectContaining({ duration: 6000 }))
    expect(screen.queryByRole('button', { name: '42' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '7' })).not.toBeInTheDocument()
    act(() => vi.mocked(toast).mock.calls[0][1]?.action?.onClick())
    expect(screen.getByRole('button', { name: '42' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '7' })).toBeInTheDocument()
    await act(() => vi.advanceTimersByTimeAsync(6000))
    expect(api.deleteLedgerEntry).not.toHaveBeenCalled()
  })

  it('dismisses the returned toast id on commit and explains a late Undo', async () => {
    renderShell('/ledger/email')
    await screen.findByRole('button', { name: '42' })
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Trash 42' }))
    const undo = vi.mocked(toast).mock.calls[0][1]?.action?.onClick
    await act(() => vi.advanceTimersByTimeAsync(6000))
    expect(api.deleteLedgerEntry).toHaveBeenCalledWith(42)
    expect(toast.dismiss).toHaveBeenCalledWith('trash-toast-id')
    act(() => undo?.())
    expect(toast.error).toHaveBeenCalledWith('ledger.outlook.undoTooLate')
  })
})
