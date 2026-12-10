import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/lib/api'
import { feedbackApi, type FeedbackMineDetail, type FeedbackMineItem } from '@/lib/feedback'
import i18n from '@/lib/i18n'

import { MyFeedbackDetailPage } from './MyFeedbackDetailPage'
import { MyFeedbackPage } from './MyFeedbackPage'

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set(), isLoading: false, has: () => false }),
}))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const ITEM: FeedbackMineItem = {
  id: 42,
  ref: 'FB-0042',
  kind: 'problem',
  summary: 'Save fails on the leave form',
  status: 'waiting_for_reply',
  closure_reason: null,
  stops_work: true,
  created_at: '2026-12-01T08:00:00',
  activity_at: '2026-12-02T09:30:00',
  unread: true,
  tracked_with_related: false,
}

function detail(overrides: Partial<FeedbackMineDetail> = {}): FeedbackMineDetail {
  return {
    ...ITEM,
    body: 'It spins forever',
    events: [
      {
        id: 1,
        kind: 'reply',
        body: 'Which leave type?',
        link_path: null,
        from_status: null,
        to_status: null,
        closure_reason: null,
        by_submitter: false,
        created_at: '2026-12-02T09:30:00',
      },
    ],
    can_reply: true,
    can_withdraw: false,
    can_reopen: false,
    ...overrides,
  }
}

function renderAt(path: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/feedback" element={<MyFeedbackPage />} />
          <Route path="/feedback/:id" element={<MyFeedbackDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('My feedback list', () => {
  it('lists each submission with ref, kind, summary, status and unread dot', async () => {
    vi.spyOn(feedbackApi, 'listMine').mockResolvedValue([ITEM, { ...ITEM, id: 7, ref: 'FB-0007', unread: false, status: 'closed', closure_reason: 'not_planned', summary: 'Dark mode' }])
    renderAt('/feedback')

    const first = await screen.findByRole('link', { name: /FB-0042/ })
    expect(first).toHaveAttribute('href', '/feedback/42')
    expect(first).toHaveTextContent('Problem')
    expect(first).toHaveTextContent('Save fails on the leave form')
    expect(first).toHaveTextContent('Waiting for your reply')
    expect(first).toHaveTextContent('New updates')
    const second = screen.getByRole('link', { name: /FB-0007/ })
    expect(second).toHaveTextContent('Closed')
    expect(second).toHaveTextContent('Not planned')
    expect(second).not.toHaveTextContent('New updates')
  })

  it('points an empty list to Help & feedback', async () => {
    vi.spyOn(feedbackApi, 'listMine').mockResolvedValue([])
    renderAt('/feedback')
    expect(await screen.findByText("You haven't sent any feedback yet")).toBeVisible()
    expect(screen.getByText(/Help & feedback in the account menu/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Send feedback' })).toBeVisible()
  })
})

describe('My feedback detail', () => {
  it('shows the Submitter-visible timeline, the Reply link and the related-submission note', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail({
      tracked_with_related: true,
      events: [
        { ...detail().events[0], body: 'Already there', link_path: '/leaves' },
        // An owner who is also the Submitter closes it: still a closure with its reason, not a withdrawal.
        { id: 2, kind: 'status_change', body: null, link_path: null, from_status: 'received', to_status: 'closed', closure_reason: 'already_available', by_submitter: true, created_at: '2026-12-03T10:00:00' },
      ],
      status: 'closed',
      closure_reason: 'already_available',
      can_reply: false,
      can_reopen: true,
    }))
    renderAt('/feedback/42')

    expect(await screen.findByRole('heading', { name: 'Save fails on the leave form' })).toBeVisible()
    expect(screen.getByText('It spins forever')).toBeVisible()
    expect(screen.getByText('Already there')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open in the app' })).toHaveAttribute('href', '/leaves')
    expect(screen.getByText('Status changed to Closed')).toBeVisible()
    expect(screen.getByText('Reason: Already available')).toBeVisible()
    expect(screen.getByText('Tracked together with a related submission')).toBeVisible()
    expect(feedbackApi.getMine).toHaveBeenCalledWith(42)
  })

  it.each([
    { flags: { can_reply: true, can_withdraw: false, can_reopen: false }, reply: true, withdraw: false, reopen: false },
    { flags: { can_reply: true, can_withdraw: true, can_reopen: false }, reply: true, withdraw: true, reopen: false },
    { flags: { can_reply: false, can_withdraw: false, can_reopen: true }, reply: false, withdraw: false, reopen: true },
    { flags: { can_reply: false, can_withdraw: false, can_reopen: false }, reply: false, withdraw: false, reopen: false },
  ])('offers only the actions the server allows: $flags', async ({ flags, reply, withdraw, reopen }) => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail(flags))
    renderAt('/feedback/42')
    await screen.findByRole('heading', { name: 'Save fails on the leave form' })

    expect(Boolean(screen.queryByRole('textbox', { name: 'Your reply' }))).toBe(reply)
    expect(Boolean(screen.queryByRole('button', { name: 'Withdraw' }))).toBe(withdraw)
    expect(Boolean(screen.queryByRole('button', { name: "This doesn't solve my problem" }))).toBe(reopen)
  })

  it('withdraws only after confirmation', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail({ can_withdraw: true }))
    const withdraw = vi.spyOn(feedbackApi, 'withdrawMine').mockResolvedValue(
      detail({ status: 'closed', closure_reason: 'withdrawn', can_reply: false, can_withdraw: false, can_reopen: true }),
    )
    renderAt('/feedback/42')
    await userEvent.click(await screen.findByRole('button', { name: 'Withdraw' }))
    expect(withdraw).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Withdraw this feedback?' })).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: 'Withdraw' }))
    expect(withdraw).toHaveBeenCalledWith(42)
    expect(await screen.findByRole('button', { name: "This doesn't solve my problem" })).toBeVisible()
  })

  it('requires a message to reopen', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail({ status: 'resolved', can_reply: false, can_reopen: true }))
    const reopen = vi.spyOn(feedbackApi, 'reopenMine').mockResolvedValue(detail({ status: 'received' }))
    renderAt('/feedback/42')
    await userEvent.click(await screen.findByRole('button', { name: "This doesn't solve my problem" }))
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(screen.getByText('Write a message first.')).toBeVisible()
    expect(reopen).not.toHaveBeenCalled()

    await userEvent.type(screen.getByRole('textbox', { name: 'What is still not working?' }), 'Still blank')
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(reopen).toHaveBeenCalledWith(42, 'Still blank')
  })

  it('sends a reply and clears the box', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail())
    const replyMine = vi.spyOn(feedbackApi, 'replyMine').mockResolvedValue(detail({ status: 'received' }))
    renderAt('/feedback/42')
    const box = await screen.findByRole('textbox', { name: 'Your reply' })
    await userEvent.type(box, 'Annual leave')
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    expect(replyMine).toHaveBeenCalledWith(42, 'Annual leave')
    expect(await screen.findByRole('textbox', { name: 'Your reply' })).toHaveValue('')
  })

  it.each(['/feedback/99', '/feedback/abc'])('shows only the not-found page for a foreign or invalid id: %s', async (path) => {
    const getMine = vi.spyOn(feedbackApi, 'getMine').mockRejectedValue(new ApiError(404, 'NOT_FOUND', 'Not found'))
    renderAt(path)
    expect(await screen.findByRole('heading', { name: i18n.t('notFound.title') })).toBeVisible()
    expect(screen.queryByText('My feedback')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    if (path.endsWith('abc')) expect(getMine).not.toHaveBeenCalled()
  })
})
