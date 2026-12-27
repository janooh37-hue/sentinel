/**
 * SendToGroupPage tests — group listing flow + gateway status banner.
 *
 * Mirrors the harness in SupervisorDesignations.test.tsx:
 *   QueryClientProvider + i18n stub + vi.mock('../../lib/api') + toast mock.
 */
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { vi, describe, it, expect, beforeEach } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, opts?: Record<string, unknown>) => {
    if (opts && typeof opts.count === 'number') return `${k}:${opts.count}`
    return k
  }, i18n: { language: 'ar' } }),
}))
vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(() => 'pending-send'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn() } }))
const mockHas = vi.fn((cap: string) => cap === 'messages.broadcast')
vi.mock('../../lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: mockHas }),
}))
vi.mock('../../lib/api', () => ({
  api: {
    gatewayStatus: vi.fn().mockResolvedValue({ state: 'connected' }),
    listGroups: vi.fn().mockResolvedValue([{ id: '1@g.us', name: 'Alpha' }]),
    sendAnnouncement: vi.fn(),
    unlinkGateway: vi.fn().mockResolvedValue({ ok: true }),
    listEmployees: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 6, offset: 0 }),
  },
}))
vi.mock('./RecordAnnouncePicker', () => ({
  RecordAnnouncePicker: ({ open, onPick }: { open: boolean; onPick: (b: unknown) => void }) =>
    open ? (
      <button type="button" onClick={() => onPick({ id: 42, documentId: 89, ref: 'GS-0042', subject: 'Memo' })}>
        stub-pick-record
      </button>
    ) : null,
}))
vi.mock('./EmployeeMentionField', () => ({
  EmployeeMentionField: ({
    onInsert,
  }: {
    onInsert: (t: string, mention?: { name: string; number: string }) => void
  }) => (
    <>
      <button type="button" onClick={() => onInsert('Ahmed Al-Sayed (G-1234)')}>
        stub-mention
      </button>
      <button
        type="button"
        onClick={() => onInsert('@Omar ', { name: 'Omar', number: '+971509059931' })}
      >
        stub-mention-tag
      </button>
    </>
  ),
}))
vi.mock('./DirectEmployeesField', () => ({
  DirectEmployeesField: ({
    onAdd,
  }: {
    selected: unknown[]
    onAdd: (e: { id: string; name_en: string; name_ar: string | null; contact: string }) => void
    onRemove: (id: string) => void
  }) => (
    <button
      type="button"
      onClick={() => onAdd({ id: 'G-1023', name_en: 'Ahmed', name_ar: null, contact: '0501234567' })}
    >
      stub-add-direct
    </button>
  ),
}))
// Light preview stubs — keep page tests DOM-cheap.
vi.mock('./MessagePreview', () => ({
  PhonePreview: () => <div data-testid="phone-preview">phone</div>,
  WebChatWindow: () => <div data-testid="web-chat-window">web</div>,
}))

import { api } from '../../lib/api'
import { SendToGroupPage } from './SendToGroupPage'

function renderPage(): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <SendToGroupPage />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'connected', stale: false })
  vi.mocked(api.listGroups).mockResolvedValue([{ id: '1@g.us', name: 'Alpha' }])
  vi.mocked(api.listEmployees).mockResolvedValue({ items: [], total: 0, limit: 6, offset: 0 })
  // Reset capabilities: non-admin by default (only messages.broadcast)
  mockHas.mockImplementation((cap: string) => cap === 'messages.broadcast')
})

describe('SendToGroupPage', () => {
  // Case A: disconnected → blocked banner, no group list, Send disabled
  it('shows blocked banner when state is disconnected', async () => {
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'disconnected', stale: false })
    renderPage()
    expect(await screen.findByText('sendToGroup.gatewayDisconnected')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'sendToGroup.send' })).toBeDisabled()
  })

  // Case B: connected + empty groups → neutral noGroupsForNumber, NOT the blocked banner
  it('shows neutral empty message (not blocked banner) when connected but no groups', async () => {
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'connected', stale: false })
    vi.mocked(api.listGroups).mockResolvedValue([])
    renderPage()
    expect(await screen.findByText('sendToGroup.noGroupsForNumber')).toBeInTheDocument()
    expect(screen.queryByText('sendToGroup.gatewayDisconnected')).not.toBeInTheDocument()
    expect(screen.queryByText('sendToGroup.blockedTitle')).not.toBeInTheDocument()
  })

  it('shows blocked banner with gatewayDisabled message', async () => {
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'disabled', stale: false })
    renderPage()
    expect(await screen.findByText('sendToGroup.gatewayDisabled')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
  })

  it('shows blocked banner with gatewayUnreachable message', async () => {
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'unreachable', stale: false })
    renderPage()
    expect(await screen.findByText('sendToGroup.gatewayUnreachable')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
  })

  it('shows askAdmin copy (not reconnect button) when disconnected and non-admin', async () => {
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'disconnected', stale: false })
    renderPage()
    expect(await screen.findByText('sendToGroup.askAdmin')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'sendToGroup.reconnect' })).not.toBeInTheDocument()
  })

  // Case C: connected but groups-fetch errors → groupsLoadError banner, NOT gatewayDisconnected,
  // and no Reconnect button (a groups-fetch error is a network/API problem, not a WhatsApp issue).
  it('shows groupsLoadError banner (not gatewayDisconnected) when connected but groups fetch fails', async () => {
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'connected', stale: false })
    vi.mocked(api.listGroups).mockRejectedValue(new Error('boom'))
    renderPage()
    expect(await screen.findByText('sendToGroup.groupsLoadError')).toBeInTheDocument()
    expect(screen.queryByText('sendToGroup.gatewayDisconnected')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'sendToGroup.reconnect' })).not.toBeInTheDocument()
  })

  it('attaches a picked record as book_id in the send payload', async () => {
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: 1, sent: 1, failed: 0, results: [],
    })
    renderPage()
    // select the group (select-all + per-group checkboxes now coexist)
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alpha' }))
    // switch attach mode to "book"
    await userEvent.click(screen.getByRole('radio', { name: 'sendToGroup.attachBook' }))
    // open picker + pick
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.picker.choose' }))
    await userEvent.click(screen.getByRole('button', { name: 'stub-pick-record' }))
    // chip shows the picked ref
    expect(await screen.findByText('GS-0042')).toBeInTheDocument()
    // send → confirm dialog → confirm
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalled())
    const form = vi.mocked(api.sendAnnouncement).mock.calls[0][0] as FormData
    expect(form.get('book_id')).toBe('42')
    expect(form.get('expected_document_id')).toBe('89')
  })

  it('inserts an employee mention into the message and sends it as text', async () => {
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: 1, sent: 1, failed: 0, results: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alpha' }))
    await userEvent.click(screen.getByRole('button', { name: 'stub-mention' }))
    // the mention text is now in the message textarea
    expect(screen.getByRole('textbox', { name: 'sendToGroup.message' })).toHaveValue(
      'Ahmed Al-Sayed (G-1234)',
    )
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalled())
    const form = vi.mocked(api.sendAnnouncement).mock.calls[0][0] as FormData
    expect(form.get('text')).toBe('Ahmed Al-Sayed (G-1234)')
  })

  it('admin sees an unlink action when connected', async () => {
    // Arrange: gatewayStatus → connected, listGroups → [], useCapabilities grants settings.edit.
    mockHas.mockImplementation((cap: string) =>
      cap === 'messages.broadcast' || cap === 'settings.edit',
    )
    vi.mocked(api.gatewayStatus).mockResolvedValue({ state: 'connected', stale: false })
    vi.mocked(api.listGroups).mockResolvedValue([])
    renderPage()
    expect(await screen.findByText('sendToGroup.connectedTitle')).toBeInTheDocument()
    const unlink = screen.getByRole('button', { name: /sendToGroup\.unlink/i })
    await userEvent.click(unlink)
    expect(await screen.findByText('sendToGroup.unlinkTitle')).toBeInTheDocument()
  })

  // ── Recipients rail: search filter ──
  it('filters groups by search', async () => {
    vi.mocked(api.listGroups).mockResolvedValue([
      { id: '1@g.us', name: 'Alpha' },
      { id: '2@g.us', name: 'Beta' },
      { id: '3@g.us', name: 'Gamma' },
    ])
    renderPage()
    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    const search = screen.getByRole('textbox', { name: 'sendToGroup.searchGroups' })
    await userEvent.type(search, 'bet')
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.queryByText('Gamma')).not.toBeInTheDocument()
  })

  // ── Recipients rail: select-all ──
  it('select all toggles every filtered group', async () => {
    vi.mocked(api.listGroups).mockResolvedValue([
      { id: '1@g.us', name: 'Alpha' },
      { id: '2@g.us', name: 'Beta' },
      { id: '3@g.us', name: 'Gamma' },
    ])
    renderPage()
    await screen.findByText('Alpha')
    const selectAll = screen.getByRole('checkbox', { name: 'sendToGroup.selectAll' })
    await userEvent.click(selectAll)
    for (const name of ['Alpha', 'Beta', 'Gamma']) {
      expect(screen.getByRole('checkbox', { name })).toBeChecked()
    }
    expect(selectAll).toBeChecked()
    // toggle off
    await userEvent.click(selectAll)
    for (const name of ['Alpha', 'Beta', 'Gamma']) {
      expect(screen.getByRole('checkbox', { name })).not.toBeChecked()
    }
  })

  // ── Reach meter ──
  it('shows reach meter count for selected groups', async () => {
    vi.mocked(api.listGroups).mockResolvedValue([
      { id: '1@g.us', name: 'Alpha' },
      { id: '2@g.us', name: 'Beta' },
    ])
    renderPage()
    await screen.findByText('Alpha')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alpha' }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Beta' }))
    expect(screen.getByText('sendToGroup.reach.groups:2')).toBeInTheDocument()
  })

  // ── Normal / Extended view switch ──
  it('switches to extended view and back, preserving the message', async () => {
    renderPage()
    await screen.findByText('Alpha')
    const textarea = screen.getByRole('textbox', { name: 'sendToGroup.message' })
    await userEvent.type(textarea, 'Draft copy')

    // WebChatWindow stub is present (collapsible zone); phone column visible in normal.
    expect(screen.getByTestId('web-chat-window')).toBeInTheDocument()
    expect(screen.getByTestId('phone-column').className).not.toContain('pointer-events-none')

    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.viewExtended' }))
    expect(screen.getByTestId('phone-column').className).toContain('pointer-events-none')
    expect(textarea).toHaveValue('Draft copy')

    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.viewNormal' }))
    expect(screen.getByTestId('phone-column').className).not.toContain('pointer-events-none')
    expect(textarea).toHaveValue('Draft copy')
  })

  // ── Real mention wiring: transformed text + mention numbers ──
  // ── Mention chips: visible + easy delete (mockup behavior) ──
  it('shows an inserted mention as a removable chip', async () => {
    renderPage()
    await screen.findByText('Alpha')
    await userEvent.click(screen.getByRole('button', { name: 'stub-mention-tag' }))
    expect(screen.getByTestId('mention-chip')).toHaveTextContent('@Omar')
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.mention.remove' }))
    expect(screen.queryByTestId('mention-chip')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'sendToGroup.message' })).toHaveValue('')
  })

  it('chip disappears when the token is edited out of the message', async () => {
    renderPage()
    await screen.findByText('Alpha')
    await userEvent.click(screen.getByRole('button', { name: 'stub-mention-tag' }))
    expect(screen.getByTestId('mention-chip')).toBeInTheDocument()
    await userEvent.clear(screen.getByRole('textbox', { name: 'sendToGroup.message' }))
    expect(screen.queryByTestId('mention-chip')).not.toBeInTheDocument()
  })

  it('sends transformed text and mention numbers', async () => {
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: 1, sent: 1, failed: 0, results: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alpha' }))
    // register the mention target, then author the message ourselves
    await userEvent.click(screen.getByRole('button', { name: 'stub-mention-tag' }))
    const textarea = screen.getByRole('textbox', { name: 'sendToGroup.message' })
    await userEvent.clear(textarea)
    await userEvent.type(textarea, 'Hi @Omar')
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalled())
    const form = vi.mocked(api.sendAnnouncement).mock.calls[0][0] as FormData
    expect(form.get('text')).toBe('Hi @971509059931')
    expect(form.getAll('mentions')).toEqual(['971509059931'])
  })

  // ── Real mention wiring: edited-out mention is dropped ──
  it('drops mentions the operator edited out', async () => {
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: 1, sent: 1, failed: 0, results: [],
    })
    renderPage()
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alpha' }))
    await userEvent.click(screen.getByRole('button', { name: 'stub-mention-tag' }))
    const textarea = screen.getByRole('textbox', { name: 'sendToGroup.message' })
    await userEvent.clear(textarea)
    await userEvent.type(textarea, 'Hello team')
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalled())
    const form = vi.mocked(api.sendAnnouncement).mock.calls[0][0] as FormData
    expect(form.get('text')).toBe('Hello team')
    expect(form.getAll('mentions')).toEqual([])
  })

  // ── Direct recipients: employees-only send ──
  it('enables send with employees only and posts employee_ids with no group_ids', async () => {
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 1, failed: 0, results: [], direct_results: [],
    })
    renderPage()
    // Wait for page to load (Alpha group listed means data is ready)
    await screen.findByText('Alpha')
    // Type a message so hasContent is satisfied
    const textarea = screen.getByRole('textbox', { name: 'sendToGroup.message' })
    await userEvent.type(textarea, 'Hello direct')
    // Add a direct employee via the stub
    await userEvent.click(screen.getByRole('button', { name: 'stub-add-direct' }))
    // Send button should be enabled (no group required)
    const sendBtn = screen.getByRole('button', { name: 'sendToGroup.send' })
    expect(sendBtn).not.toBeDisabled()
    await userEvent.click(sendBtn)
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalled())
    const form = vi.mocked(api.sendAnnouncement).mock.calls[0][0] as FormData
    expect(form.getAll('employee_ids')).toEqual(['G-1023'])
    expect(form.getAll('group_ids')).toEqual([])
  })

  // ── Confirmation dialog: open + abort ──
  it('send opens the confirmation instead of posting; continue editing aborts', async () => {
    renderPage()
    await screen.findByText('Alpha')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Alpha' }))
    const textarea = screen.getByRole('textbox', { name: 'sendToGroup.message' })
    await userEvent.type(textarea, 'Test message')
    // Click Send — should open dialog, NOT call the API
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
    expect(screen.getByText('sendToGroup.confirmSend.title')).toBeInTheDocument()
    // Abort via Continue editing — dialog closes, API still not called
    await userEvent.click(
      screen.getByRole('button', { name: 'sendToGroup.confirmSend.continueEditing' }),
    )
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
    expect(screen.queryByText('sendToGroup.confirmSend.title')).not.toBeInTheDocument()
  })

  // ── Fix 1: stale file state cleared when leaving upload mode ──
  it('clears stale file state when switching away from upload mode and back', async () => {
    renderPage()
    await screen.findByText('Alpha')

    // Switch to upload mode — dropzone renders
    await userEvent.click(screen.getByRole('radio', { name: 'sendToGroup.attachUpload' }))
    expect(screen.getByText('sendToGroup.uploadZone.main')).toBeInTheDocument()

    // Choose a file via the hidden input
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const file = new File(['content'], 'report.pdf', { type: 'application/pdf' })
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
    fireEvent.change(fileInput)

    // File card should now show the filename
    expect(await screen.findByText('report.pdf')).toBeInTheDocument()

    // Switch to 'book' mode — file state must be cleared
    await userEvent.click(screen.getByRole('radio', { name: 'sendToGroup.attachBook' }))

    // Switch back to upload
    await userEvent.click(screen.getByRole('radio', { name: 'sendToGroup.attachUpload' }))

    // File card gone; empty dropzone rendered
    expect(screen.queryByText('report.pdf')).not.toBeInTheDocument()
    expect(screen.getByText('sendToGroup.uploadZone.main')).toBeInTheDocument()
  })

  // ── Direct recipients: result panel shows direct rows with the direct tag ──
  it('renders direct results with the direct tag', async () => {
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null,
      sent: 1,
      failed: 0,
      results: [],
      direct_results: [
        { employee_id: 'G-1023', employee_name: 'Ahmed', ok: true, fell_back: false, error: null },
      ],
    })
    renderPage()
    await screen.findByText('Alpha')
    const textarea = screen.getByRole('textbox', { name: 'sendToGroup.message' })
    await userEvent.type(textarea, 'Hello direct')
    await userEvent.click(screen.getByRole('button', { name: 'stub-add-direct' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalled())
    // Result panel: employee name and the direct tag should be rendered
    expect(await screen.findByText('Ahmed')).toBeInTheDocument()
    expect(screen.getByText('sendToGroup.direct.tag')).toBeInTheDocument()
  })

  it('says a recipient with an unknown outcome may have the message, not that it failed', async () => {
    const unknown = 'Interrupted while sending; outcome unknown'
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: 1,
      sent: 0,
      failed: 3,
      results: [
        { group_id: 'g1', group_name: 'Alpha group', ok: false, error: unknown },
        { group_id: 'g2', group_name: 'Beta group', ok: false, error: 'HTTP 500' },
      ],
      direct_results: [
        { employee_id: 'G-1023', employee_name: 'Ahmed', ok: false, fell_back: false, error: unknown },
      ],
    })
    renderPage()
    await screen.findByText('Alpha')
    await userEvent.type(screen.getByRole('textbox', { name: 'sendToGroup.message' }), 'Hello')
    await userEvent.click(screen.getByRole('button', { name: 'stub-add-direct' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.send' }))
    await userEvent.click(screen.getByRole('button', { name: 'sendToGroup.confirmSend.send' }))
    await screen.findByText('Ahmed')
    expect(screen.queryAllByText(/notify\.outcomeUnknown/)).toHaveLength(2)
    expect(screen.queryAllByText(/sendToGroup\.groupSendFailed/)).toHaveLength(1)
    expect(screen.getByText('sendToGroup.resultFailed:1')).toBeInTheDocument()
    expect(screen.getByText('sendToGroup.resultUnknown:2')).toBeInTheDocument()
  })
})
