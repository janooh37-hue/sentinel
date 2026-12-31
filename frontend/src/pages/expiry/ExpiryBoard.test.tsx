import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type AnnouncementOut, type ExpiryBoardCard, type ExpiryBoardOut } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import { SESSION_KEY } from '@/lib/formDrafts'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'
import { ExpiryBoard } from './ExpiryBoard'
import { ExpiryPage } from './ExpiryPage'

const caps = vi.hoisted(() => ({
  allowed: new Set<string>([
    'expiry.view',
    'employees.view',
    'employees.edit',
    'employees.vault.manage',
    'documents.scan',
    'messages.broadcast',
  ]),
}))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (cap: string) => caps.allowed.has(cap),
    capabilities: caps.allowed,
    isLoading: false,
  }),
}))
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      getExpiryBoard: vi.fn(),
      setExpiryStage: vi.fn(),
      sendAnnouncement: vi.fn(),
      getExpiry: vi.fn(),
    },
  }
})

function card(overrides: Partial<ExpiryBoardCard> = {}): ExpiryBoardCard {
  return {
    employee_id: 'G1',
    name_en: 'Ali Hassan',
    name_ar: 'علي حسن',
    doc_type: 'uae_id',
    expiry_date: '2027-01-09',
    days_remaining: 10,
    stage: 'needs_action',
    stage_since: null,
    no_news_days: null,
    has_usable_phone: true,
    message_language: 'ar',
    message_text: 'تنتهي صلاحية الهوية الإماراتية في 09/01/2027. يرجى البدء بالتجديد.',
    ...overrides,
  }
}

function board(overrides: Partial<ExpiryBoardOut> = {}): ExpiryBoardOut {
  return { items: [card()], missing: [], ...overrides }
}

function renderBoard(search = '') {
  const qc = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={qc}>
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <ExpiryBoard within={90} expiredOnly={false} search={search} />
        </MemoryRouter>
      </I18nextProvider>
    </QueryClientProvider>,
  )
  return { ...view, qc }
}

beforeEach(async () => {
  vi.clearAllMocks()
  caps.allowed = new Set([
    'expiry.view',
    'employees.view',
    'employees.edit',
    'employees.vault.manage',
    'documents.scan',
    'messages.broadcast',
  ])
  await i18n.changeLanguage('en')
  vi.mocked(api.getExpiry).mockResolvedValue([])
  vi.mocked(api.setExpiryStage).mockResolvedValue({
    employee_id: 'G1',
    doc_type: 'uae_id',
    expiry_date: '2027-01-09',
    stage: 'with_authority',
    stage_since: '2026-12-30T10:00:00Z',
  })
})

afterEach(async () => {
  await i18n.changeLanguage('en')
})

describe('ExpiryBoard', () => {
  it('shows the four stages, card detail, employee link and missing dates', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({
        items: [
          card({ employee_id: 'G1', name_en: 'Needs Person' }),
          card({
            employee_id: 'G2',
            name_en: 'Told Person',
            stage: 'told',
            stage_since: '2026-12-20T10:00:00Z',
            no_news_days: 10,
            days_remaining: -3,
          }),
          card({
            employee_id: 'G3',
            name_en: 'Authority Person',
            doc_type: 'passport',
            stage: 'with_authority',
            stage_since: '2026-12-29T10:00:00Z',
            no_news_days: 1,
          }),
          card({
            employee_id: 'G4',
            name_en: 'Renewed Person',
            stage: 'renewed',
            stage_since: '2026-12-28T10:00:00Z',
            days_remaining: 365,
          }),
        ],
        missing: [{ employee_id: 'G5', name_en: 'Missing Person', name_ar: null, doc_type: 'passport' }],
      }),
    )
    renderBoard()

    expect(
      await screen.findByText(
        'Training certificates are renewed by another course and stay in the list.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Needs Person' })).toHaveAttribute(
      'href',
      '/employees/G1',
    )
    const told = screen.getByRole('region', { name: 'Employee told' })
    expect(within(told).getByText('Told Person')).toBeInTheDocument()
    expect(within(told).getByText('3 days late')).toBeInTheDocument()
    expect(within(told).getByText('No news for 10 days')).toBeInTheDocument()
    const authority = screen.getByRole('region', { name: 'With the authority' })
    expect(within(authority).getByText(/Passport/)).toBeInTheDocument()
    expect(within(authority).queryByText(/No news/)).not.toBeInTheDocument()
    const renewed = screen.getByRole('region', { name: 'Renewed (last 30 days)' })
    expect(within(renewed).getByText('365 days left')).toBeInTheDocument()
    expect(within(renewed).queryByRole('button', { name: 'Move' })).not.toBeInTheDocument()
    expect(within(renewed).queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()

    expect(screen.getByText('No date recorded: 1')).toBeInTheDocument()
    const add = screen.getByRole('link', { name: /^Add Passport expiry for .?Missing Person.? · G5$/ })
    expect(add).toHaveAttribute('href', '/employees/G5/edit')
  })

  it.each([
    ['the renewal was recorded', () => Promise.resolve(board({ items: [card({ stage: 'renewed', expiry_date: '2029-01-09', days_remaining: 741 })] }))],
    ['the card moved on', () => Promise.resolve(board({ items: [card({ stage: 'with_authority' })] }))],
    ['the board cannot be read', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('does not send an open message when %s meanwhile', async (_case, later) => {
    vi.mocked(api.getExpiryBoard).mockResolvedValueOnce(board()).mockImplementation(later)
    const user = userEvent.setup()
    renderBoard()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce())
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
    expect(api.setExpiryStage).not.toHaveBeenCalled()
  })

  it('finishes a sent message without sending it again when the card did not move', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false, error: null }],
    })
    vi.mocked(api.setExpiryStage).mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
    const user = userEvent.setup()
    const { qc } = renderBoard()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))

    const finish = await screen.findByRole('button', { name: 'Message sent. Mark as told' })
    await waitFor(() => expect(finish).toBeEnabled())
    // Without the edit permission the server would refuse it, so it is not offered.
    const redraw = async (name: string): Promise<void> => {
      vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ missing: [{ employee_id: 'G8', name_en: name, name_ar: null, doc_type: 'passport' }] }))
      await qc.invalidateQueries({ queryKey: ['expiry', 'board'] })
      await screen.findByText(name)
    }
    caps.allowed.delete('employees.edit')
    await redraw('First Row')
    expect(screen.queryByRole('button', { name: 'Message sent. Mark as told' })).not.toBeInTheDocument()
    caps.allowed.add('employees.edit')
    await redraw('Second Row')
    expect(screen.queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Message sent. Mark as told' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Message sent. Mark as told' })).not.toBeInTheDocument())
    expect(api.setExpiryStage).toHaveBeenCalledTimes(2)
    expect(api.sendAnnouncement).toHaveBeenCalledOnce()
  })

  it('keeps the stage-only retry across List and Board after a failed save', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false }],
    })
    vi.mocked(api.setExpiryStage).mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nextProvider i18n={i18n}>
          <MemoryRouter initialEntries={['/expiry?view=board']}><ExpiryPage /></MemoryRouter>
        </I18nextProvider>
      </QueryClientProvider>,
    )
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    const retry = { name: 'Message sent. Mark as told' }
    await waitFor(() => expect(screen.getByRole('button', retry)).toBeEnabled())
    await user.click(screen.getByRole('tab', { name: 'List' }))
    await waitFor(() => expect(screen.queryByTestId('renewal-card')).not.toBeInTheDocument())
    await user.click(screen.getByRole('tab', { name: 'Board' }))
    await screen.findByTestId('renewal-card')
    expect(screen.queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', retry))
    await waitFor(() => expect(api.setExpiryStage).toHaveBeenCalledTimes(2))
    expect(api.sendAnnouncement).toHaveBeenCalledOnce()
  })

  it('does not finish a previous account’s send in the next session', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    let complete!: (answer: AnnouncementOut) => void
    vi.mocked(api.sendAnnouncement).mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    const { qc, unmount } = renderBoard()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalledOnce())
    unmount()
    qc.removeQueries()
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter><ExpiryBoard within={90} expiredOnly={false} search="" /></MemoryRouter>
      </QueryClientProvider>,
    )
    await screen.findByTestId('renewal-card')
    complete({
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false }],
    })
    await waitFor(() => expect(qc.isMutating()).toBe(0))
    expect(api.setExpiryStage).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Tell employee' })).toBeEnabled()
  })

  it.each([true, false])('stops a superseded reminder, background refresh: %s', async (refresh) => {
    const told = (since: string) => board({ items: [card({ stage: 'told', stage_since: since })] })
    vi.mocked(api.getExpiryBoard).mockResolvedValueOnce(told('2026-12-20T10:00:00Z'))
      .mockResolvedValue(told('2026-12-30T10:00:00Z'))
    const { qc } = renderBoard()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Remind' }))
    const dialog = await screen.findByRole('dialog')
    if (refresh) await qc.invalidateQueries({ queryKey: ['expiry', 'board'] })
    else await user.click(within(dialog).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
    expect(api.setExpiryStage).not.toHaveBeenCalled()
  })

  it('goes back to Remind when the move was saved but its reply was lost', async () => {
    let saved = false
    vi.mocked(api.getExpiryBoard).mockImplementation(() => Promise.resolve(board({
      items: [card(saved ? { stage: 'told', stage_since: '2026-12-30T10:00:00Z', no_news_days: 0 } : {})],
    })))
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false, error: null }],
    })
    vi.mocked(api.setExpiryStage).mockImplementationOnce(() => { saved = true; return Promise.reject(new TypeError('Failed to fetch')) })
    const user = userEvent.setup()
    renderBoard()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('button', { name: 'Remind' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Message sent. Mark as told' })).not.toBeInTheDocument()
  })

  it('shows names as plain text to a viewer who cannot open employees', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({ missing: [{ employee_id: 'G5', name_en: 'Missing Person', name_ar: null, doc_type: 'passport' }] }),
    )
    caps.allowed = new Set(['expiry.view'])
    const viewer = renderBoard()
    expect(await screen.findByText('Ali Hassan')).toBeInTheDocument()
    expect(screen.getByText('Missing Person')).toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    viewer.unmount()

    caps.allowed = new Set(['expiry.view', 'employees.view'])
    renderBoard()
    expect(await screen.findByRole('link', { name: 'Ali Hassan' })).toHaveAttribute('href', '/employees/G1')
    expect(screen.getByRole('link', { name: /Missing Person/ })).toHaveAttribute('href', '/employees/G5')
  })

  it('asks the server again when someone comes back to a recent board', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
    const page = (
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <MemoryRouter><ExpiryBoard within={90} expiredOnly={false} search="" /></MemoryRouter>
        </I18nextProvider>
      </QueryClientProvider>
    )
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const first = render(page)
    expect(await screen.findByText('10 days left')).toBeInTheDocument()
    first.unmount()

    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({ items: [card({ stage: 'renewed', days_remaining: 365 })] }),
    )
    render(page)
    expect(await screen.findByText('365 days left')).toBeInTheDocument()
  })

  it('hides Tell employee with its reason and hides Update without scan permission', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({ items: [card({ has_usable_phone: true })] }),
    )
    caps.allowed = new Set(['expiry.view', 'employees.edit'])
    const noBroadcast = renderBoard()
    expect(await screen.findByText('Ali Hassan')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()
    expect(
      screen.getByText('Sending messages needs the announcements permission'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scan renewed documents' })).not.toBeInTheDocument()
    noBroadcast.unmount()

    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({ items: [card({ has_usable_phone: false })] }),
    )
    caps.allowed = new Set(['expiry.view', 'employees.edit', 'messages.broadcast'])
    renderBoard()
    expect(await screen.findByText('Ali Hassan')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()
    expect(screen.getByText('No mobile number on file')).toBeInTheDocument()
  })

  it('opens the existing renewal scan flow from Update when permitted', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ items: [card({ days_remaining: -1 })] }))
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Scan renewed documents' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Bulk update')).toBeInTheDocument()
  })

  it('moves a card by menu with the expiry date and seen stage, then refreshes the board', async () => {
    const initial = board({ items: [card()] })
    const moved = board({
      items: [card({ stage: 'with_authority', stage_since: '2026-12-30T10:00:00Z' })],
    })
    vi.mocked(api.getExpiryBoard).mockResolvedValueOnce(initial).mockResolvedValue(moved)
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('menuitem', { name: 'With the authority' }))

    await waitFor(() =>
      expect(api.setExpiryStage).toHaveBeenCalledWith({
        employee_id: 'G1',
        doc_type: 'uae_id',
        expiry_date: '2027-01-09',
        seen_stage: 'needs_action',
        stage: 'with_authority',
      }),
    )
    await waitFor(() => expect(api.getExpiryBoard).toHaveBeenCalledTimes(2))
    expect(
      within(screen.getByRole('region', { name: 'With the authority' })).getByText('Ali Hassan'),
    ).toBeInTheDocument()
  })

  it.each([false, true])('only undoes a stage move in the original account: switched=%s', async (switched) => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const user = userEvent.setup()
    renderBoard()
    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('menuitem', { name: 'With the authority' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce())
    const undo = vi.mocked(toast.success).mock.calls[0]![1]?.action
    expect(undo).toBeDefined()
    const original = localStorage.getItem(SESSION_KEY)
    try {
      if (switched) localStorage.setItem(SESSION_KEY, String(Number(original) + 1))
      await act(async () => { undo!.onClick() })
      expect(api.setExpiryStage).toHaveBeenCalledTimes(switched ? 1 : 2)
    } finally {
      if (original === null) localStorage.removeItem(SESSION_KEY)
      else localStorage.setItem(SESSION_KEY, original)
    }
  })

  it('keeps the confirmed stage after sending when the next refresh fails', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValueOnce(board()).mockResolvedValueOnce(board())
      .mockRejectedValue(new ApiError(503, 'BUSY', 'Busy'))
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false }],
    })
    vi.mocked(api.setExpiryStage).mockResolvedValueOnce({
      employee_id: 'G1', doc_type: 'uae_id', expiry_date: '2027-01-09',
      stage: 'told', stage_since: '2026-12-30T10:00:00Z',
    })
    renderBoard()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    await screen.findByRole('alert')
    const told = screen.getByRole('region', { name: 'Employee told' })
    expect(within(told).getByText('Ali Hassan')).toBeInTheDocument()
    expect(within(told).getByRole('button', { name: 'Remind' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()
  })

  it.each([401, 403, 503])('only restores an open message after a transient refresh failure: %i', async status => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const { qc } = renderBoard()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await screen.findByRole('dialog')
    vi.mocked(api.getExpiryBoard).mockRejectedValueOnce(new ApiError(status, 'FAILED', 'Failed'))
    await act(async () => { await qc.invalidateQueries({ queryKey: ['expiry', 'board'] }) })
    if (status === 503) {
      expect(await screen.findByRole('dialog')).toBeInTheDocument()
      await act(async () => { await qc.invalidateQueries({ queryKey: ['expiry', 'board'] }) })
      expect(screen.getByRole('dialog')).toBeInTheDocument()
    } else {
      await user.click(await screen.findByRole('button', { name: 'Retry' }))
      await screen.findByTestId('renewal-card')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    }
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
  })

  it.each([false, true])('retains the receipt across a refusal, send still in flight: %s', async (inFlight) => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const accepted: AnnouncementOut = {
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false }],
    }
    let finish!: (answer: AnnouncementOut) => void
    if (inFlight) vi.mocked(api.sendAnnouncement).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    else {
      vi.mocked(api.sendAnnouncement).mockResolvedValueOnce(accepted)
      vi.mocked(api.setExpiryStage).mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
    }
    const { qc } = renderBoard()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(api.sendAnnouncement).toHaveBeenCalledOnce())
    const retry = { name: 'Message sent. Mark as told' }
    if (!inFlight) await waitFor(() => expect(screen.getByRole('button', retry)).toBeEnabled())
    vi.mocked(api.getExpiryBoard).mockRejectedValueOnce(new ApiError(403, 'DENIED', 'Denied'))
    await act(async () => { await qc.invalidateQueries({ queryKey: ['expiry', 'board'] }) })
    const reload = await screen.findByRole('button', { name: 'Retry' })
    if (inFlight) {
      await act(async () => { finish(accepted) })
      await waitFor(() => expect(qc.isMutating()).toBe(0))
      expect(api.setExpiryStage).not.toHaveBeenCalled()
    }
    expect(screen.queryByTestId('renewal-card')).not.toBeInTheDocument()
    await user.click(reload)
    await screen.findByTestId('renewal-card')
    expect(screen.queryByRole('button', { name: 'Tell employee' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', retry))
    await waitFor(() => expect(api.setExpiryStage).toHaveBeenCalledTimes(inFlight ? 1 : 2))
    expect(api.sendAnnouncement).toHaveBeenCalledOnce()
  })

  it('forgets other windows and their outstanding reads when one board is refused', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const { qc, rerender } = renderBoard()
    const show = (within: number) => rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <MemoryRouter><ExpiryBoard within={within} expiredOnly={false} search="" /></MemoryRouter>
        </I18nextProvider>
      </QueryClientProvider>,
    )
    await screen.findByText('Ali Hassan')
    let release!: (result: ExpiryBoardOut) => void
    vi.mocked(api.getExpiryBoard).mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const pending = qc.invalidateQueries({ queryKey: ['expiry', 'board', 90] })
    await waitFor(() => expect(api.getExpiryBoard).toHaveBeenCalledTimes(2))
    vi.mocked(api.getExpiryBoard).mockRejectedValueOnce(new ApiError(403, 'DENIED', 'Denied'))
    show(30)
    await screen.findByRole('button', { name: 'Retry' })
    await act(async () => { release(board()); await pending })
    vi.mocked(api.getExpiryBoard).mockRejectedValueOnce(new ApiError(503, 'BUSY', 'Busy'))
    show(90)
    await waitFor(() => expect(qc.isFetching()).toBe(0))
    expect(screen.queryByText('Ali Hassan')).not.toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Ali Hassan')).toBeInTheDocument()
  })

  it.each(['employees.edit', 'messages.broadcast'])('stops Send if %s disappears during preflight', async permission => {
    let release!: (result: ExpiryBoardOut) => void
    vi.mocked(api.getExpiryBoard).mockResolvedValueOnce(board())
      .mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const { qc, rerender } = renderBoard()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(api.getExpiryBoard).toHaveBeenCalledTimes(2))
    caps.allowed.delete(permission)
    rerender(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={i18n}>
          <MemoryRouter><ExpiryBoard within={90} expiredOnly={false} search="" /></MemoryRouter>
        </I18nextProvider>
      </QueryClientProvider>,
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await act(async () => { release(board()) })
    await waitFor(() => expect(qc.isMutating()).toBe(0))
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
    expect(api.setExpiryStage).not.toHaveBeenCalled()
  })

  it('does not offer a send that cannot record the required follow-up', async () => {
    caps.allowed = new Set(['expiry.view', 'messages.broadcast'])
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({
      items: [card(), card({ employee_id: 'G2', stage: 'told' })],
    }))
    renderBoard()
    expect(await screen.findAllByTestId('renewal-card')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /Tell employee|Remind/ })).not.toBeInTheDocument()
  })

  it('refuses a stale stage with 409 and refreshes the board', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.setExpiryStage).mockRejectedValue(
      new ApiError(409, 'EXPIRY_STAGE_CHANGED', 'The card moved'),
    )
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Move' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Employee told' }))

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'This card changed. The board was refreshed.',
    ))
    await waitFor(() => expect(api.getExpiryBoard).toHaveBeenCalledTimes(2))
  })

  it('moves a card by drag and drop', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    renderBoard()

    const item = await screen.findByTestId('renewal-card')
    const target = screen.getByRole('region', { name: 'With the authority' })
    const data = new Map<string, string>()
    const dataTransfer = {
      setData: (key: string, value: string) => data.set(key, value),
      getData: (key: string) => data.get(key) ?? '',
      effectAllowed: 'all',
      dropEffect: 'move',
    }
    fireEvent.dragStart(item, { dataTransfer })
    fireEvent.dragOver(target, { dataTransfer })
    fireEvent.drop(target, { dataTransfer })

    await waitFor(() =>
      expect(api.setExpiryStage).toHaveBeenCalledWith(
        expect.objectContaining({ seen_stage: 'needs_action', stage: 'with_authority' }),
      ),
    )
  })

  it('shows the exact message and does not move the card when sending fails', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null,
      sent: 0,
      failed: 1,
      results: [],
      direct_results: [
        { employee_id: 'G1', employee_name: 'Ali Hassan', ok: false, fell_back: false, error: 'failed' },
      ],
    })
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(card().message_text)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Message not sent. The stage did not change.'))
    expect(api.setExpiryStage).not.toHaveBeenCalled()
    expect(screen.getByRole('region', { name: 'Needs action' })).toHaveTextContent('Ali Hassan')
  })

  it('does not call a lost reply a refusal', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.sendAnnouncement).mockRejectedValue(new TypeError('Failed to fetch'))
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Could not confirm')))
    expect(api.setExpiryStage).not.toHaveBeenCalled()
  })

  it('explains an unknown outcome in the reader\'s language', async () => {
    await i18n.changeLanguage('ar')
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 0, failed: 1, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali', ok: false, fell_back: false, error: 'Interrupted while sending; outcome unknown' }],
    })
    renderBoard()
    await userEvent.click(await screen.findByRole('button', { name: 'إبلاغ الموظف' }))
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'إرسال' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('تعذر التأكد')))
    expect(api.setExpiryStage).not.toHaveBeenCalled()
  })

  it('closes the message when the document is renewed meanwhile', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const { qc } = renderBoard()
    await userEvent.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await screen.findByRole('dialog')
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ items: [card({ stage: 'renewed', expiry_date: '2032-01-09', days_remaining: 1800 })] }))
    await qc.invalidateQueries({ queryKey: ['expiry', 'board'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.sendAnnouncement).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent('The message was not sent')
  })

  it('closes the message when the permission to send is withdrawn', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    const { qc } = renderBoard()
    await userEvent.click(await screen.findByRole('button', { name: 'Tell employee' }))
    await screen.findByRole('dialog')
    caps.allowed.delete('messages.broadcast')
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ missing: [{ employee_id: 'G8', name_en: 'New Row', name_ar: null, doc_type: 'passport' }] }))
    await qc.invalidateQueries({ queryKey: ['expiry', 'board'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('offers a scan for an expired document and a typed date before that', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ items: [
      card({ employee_id: 'G1', days_remaining: 10 }), card({ employee_id: 'G2', name_en: 'Late Person', days_remaining: -2 }),
    ] }))
    renderBoard()
    expect(await screen.findByRole('link', { name: 'Enter new date' })).toHaveAttribute('href', '/employees/G1/edit')
    expect(screen.getAllByRole('button', { name: 'Scan renewed documents' })).toHaveLength(1)
  })

  it('searches cards and missing dates by any way of typing the number or name', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({
      items: [card({ employee_id: 'G1', name_ar: 'أحمد' }), card({ employee_id: 'G2', name_en: 'Other Person', name_ar: 'سالم' })],
      missing: [
        { employee_id: 'G1', name_en: 'Ali Hassan', name_ar: 'أحمد', doc_type: 'passport' },
        { employee_id: 'G2', name_en: 'Other Person', name_ar: 'سالم', doc_type: 'passport' },
      ],
    }))
    const { unmount } = renderBoard('G١')
    expect(await screen.findByText('No date recorded: 1')).toBeInTheDocument()
    expect(screen.queryByText('Other Person')).not.toBeInTheDocument()
    unmount()
    renderBoard('احمد')
    expect(await screen.findByText('No date recorded: 1')).toBeInTheDocument()
  })

  it('does not offer to add a date without permission to edit', async () => {
    caps.allowed = new Set(['expiry.view', 'employees.view'])
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ items: [], missing: [{ employee_id: 'G1', name_en: 'Ali Hassan', name_ar: null, doc_type: 'passport' }] }))
    renderBoard()
    const link = await screen.findByRole('link', { name: /Ali Hassan/ })
    expect(link).toHaveAttribute('href', '/employees/G1')
    expect(screen.queryByText('Add date')).not.toBeInTheDocument()
  })

  it('restarts the no-news count when a reminder is sent', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board({ items: [card({ stage: 'told', no_news_days: 11 })] }))
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null, sent: 1, failed: 0, results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false }],
    })
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Remind' }))
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))

    await waitFor(() => expect(api.setExpiryStage).toHaveBeenCalledWith(
      expect.objectContaining({ seen_stage: 'told', stage: 'told' }),
    ))
  })

  it('moves the card to Employee told only when the send was accepted', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(board())
    vi.mocked(api.sendAnnouncement).mockResolvedValue({
      announcement_id: null,
      sent: 1,
      failed: 0,
      results: [],
      direct_results: [{ employee_id: 'G1', employee_name: 'Ali Hassan', ok: true, fell_back: false }],
    })
    const user = userEvent.setup()
    renderBoard()

    await user.click(await screen.findByRole('button', { name: 'Tell employee' }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))

    const form = vi.mocked(api.sendAnnouncement).mock.calls[0]![0] as FormData
    expect(form.get('employee_ids')).toBe('G1')
    expect(form.get('text')).toBe(card().message_text)
    await waitFor(() =>
      expect(api.setExpiryStage).toHaveBeenCalledWith({
        employee_id: 'G1',
        doc_type: 'uae_id',
        expiry_date: '2027-01-09',
        seen_stage: 'needs_action',
        stage: 'told',
      }),
    )
    expect(toast.success).toHaveBeenCalledWith('Message sent')
  })

  it('lists every missing-date row without cutting the list', async () => {
    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({
        items: [],
        missing: Array.from({ length: 150 }, (_, index) => ({
          employee_id: `G${1000 + index}`,
          name_en: `Person ${index}`,
          name_ar: null,
          doc_type: 'uae_id' as const,
        })),
      }),
    )
    renderBoard()

    expect(await screen.findByText('No date recorded: 150')).toBeInTheDocument()
    expect(
      screen.getAllByRole('link', { name: /^Add Emirates ID expiry for .?Person \d+.? · G\d+$/ }),
    ).toHaveLength(150)
  })

  it('renders Arabic board labels and counts label-first', async () => {
    await i18n.changeLanguage('ar')
    vi.mocked(api.getExpiryBoard).mockResolvedValue(
      board({ items: [card({ days_remaining: -2, stage: 'told', no_news_days: 9 })] }),
    )
    renderBoard()

    expect(await screen.findByRole('region', { name: 'أُبلغ الموظف' })).toBeInTheDocument()
    expect(screen.getByText('متأخر: يومان')).toBeInTheDocument()
    expect(screen.getByText('لا جديد منذ 9 أيام')).toBeInTheDocument()
    expect(screen.getByText(/الهوية الإماراتية/)).toBeInTheDocument()
  })
})
