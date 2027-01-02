import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/lib/api'
import { feedbackApi, formatFeedbackTime, type FeedbackMineDetail, type FeedbackMineItem } from '@/lib/feedback'
import i18n from '@/lib/i18n'

import { MyFeedbackDetailPage } from './MyFeedbackDetailPage'
import { MyFeedbackPage } from './MyFeedbackPage'

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set(), isLoading: false, has: () => false }),
}))
vi.mock('@/lib/authContext', async (load) => ({
  ...(await load<object>()),
  useAuth: () => ({ status: 'authed', user: { id: 7 } }),
}))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const ITEM: FeedbackMineItem = {
  id: 42,
  ref: 'FB-0042',
  kind: 'problem',
  category: 'leave',
  version: 4,
  confirmed_at: null,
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
    images: [],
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
  vi.spyOn(feedbackApi, 'seen').mockResolvedValue(undefined)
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
    expect(first).toHaveTextContent(i18n.t('feedback.category.leave'))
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
    expect(screen.getByRole('link', { name: i18n.t('feedback.faq.title') })).toHaveAttribute('href', '/feedback/faq')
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
    expect(withdraw).toHaveBeenCalledWith(42, ITEM.version)
    expect(await screen.findByRole('button', { name: "This doesn't solve my problem" })).toBeVisible()
  })

  it('requires a reason to reopen and retries an unconfirmed reopen with the same ID', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail({ status: 'resolved', can_reply: false, can_reopen: true }))
    const reopen = vi.spyOn(feedbackApi, 'reopenMine')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(detail({ status: 'received', version: ITEM.version + 1 }))
    renderAt('/feedback/42')
    await userEvent.click(await screen.findByRole('button', { name: "This doesn't solve my problem" }))
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(screen.getByText('Write a message first.')).toBeVisible()
    expect(reopen).not.toHaveBeenCalled()

    const message = screen.getByRole('textbox', { name: 'What is still not working?' })
    await userEvent.type(message, 'Still blank')
    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    await screen.findByText(i18n.t('errors.network'))
    expect(message).toHaveValue('Still blank')
    expect(reopen).toHaveBeenCalledWith(42, 'Still blank', expect.any(String), ITEM.version)

    await userEvent.click(screen.getByRole('button', { name: 'Reopen' }))
    expect(reopen).toHaveBeenCalledTimes(2)
    expect(reopen.mock.calls[1]).toEqual(reopen.mock.calls[0])
    expect(await screen.findByRole('textbox', { name: i18n.t('feedback.mine.replyLabel') })).toBeVisible()
  })

  it('confirms the current resolution without closing the option to reopen it', async () => {
    const resolved = detail({ status: 'resolved', can_reply: false, can_reopen: true })
    const confirmedAt = '2026-12-04T09:00:00'
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(resolved)
    const confirm = vi.spyOn(feedbackApi, 'confirmMine').mockResolvedValue({
      ...resolved,
      confirmed_at: confirmedAt,
      version: resolved.version + 1,
    })
    renderAt('/feedback/42')

    const confirmName = i18n.t('feedback.staff.confirmSolved')
    await userEvent.click(await screen.findByRole('button', { name: confirmName }))

    expect(confirm).toHaveBeenCalledWith(42, resolved.version)
    expect(await screen.findByText(i18n.t('feedback.staff.confirmedAt', {
      date: formatFeedbackTime(confirmedAt, i18n.language),
    }))).toBeVisible()
    expect(screen.getByText(i18n.t('feedback.status.resolved'))).toBeVisible()
    expect(screen.queryByRole('button', { name: confirmName })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: i18n.t('feedback.mine.reopen') })).toBeEnabled()
  })

  it('sends a reply and clears the box', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValue(detail())
    const replyMine = vi.spyOn(feedbackApi, 'replyMine').mockResolvedValue(detail({ status: 'received' }))
    renderAt('/feedback/42')
    const box = await screen.findByRole('textbox', { name: 'Your reply' })
    await userEvent.type(box, 'Annual leave')
    await userEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    expect(replyMine).toHaveBeenCalledWith(42, 'Annual leave', expect.any(String), ITEM.version)
    expect(await screen.findByRole('textbox', { name: 'Your reply' })).toHaveValue('')
  })

  it('requires a refresh on version conflict and retries the preserved reply against the new version', async () => {
    const next = detail({
      version: ITEM.version + 1,
      events: [{ ...detail().events[0], body: 'Is it annual leave?' }],
    })
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValueOnce(detail()).mockResolvedValue(next)
    const replyMine = vi.spyOn(feedbackApi, 'replyMine')
      .mockRejectedValueOnce(new ApiError(409, 'FEEDBACK_VERSION_CONFLICT', 'Raw conflict'))
      .mockResolvedValue({ ...next, version: next.version + 1 })
    renderAt('/feedback/42')

    const box = await screen.findByRole('textbox', { name: i18n.t('feedback.mine.replyLabel') })
    const send = screen.getByRole('button', { name: i18n.t('feedback.mine.replySend') })
    await userEvent.type(box, 'Annual leave')
    await userEvent.click(send)

    const refresh = await screen.findByRole('button', { name: i18n.t('feedback.staff.refresh') })
    expect(send).toBeDisabled()
    expect(box).toHaveValue('Annual leave')
    await userEvent.click(refresh)

    expect(await screen.findByText('Is it annual leave?')).toBeVisible()
    expect(box).toHaveValue('Annual leave')
    await waitFor(() => expect(send).toBeEnabled())
    await userEvent.click(send)
    expect(replyMine).toHaveBeenCalledTimes(2)
    expect(replyMine.mock.calls[1]).toEqual([42, 'Annual leave', replyMine.mock.calls[0][2], next.version])
  })

  it('keeps the draft available to copy if an update makes replying unavailable', async () => {
    vi.spyOn(feedbackApi, 'getMine').mockResolvedValueOnce(detail()).mockResolvedValue(detail({
      version: ITEM.version + 1,
      status: 'resolved',
      can_reply: false,
      can_reopen: true,
    }))
    const replyMine = vi.spyOn(feedbackApi, 'replyMine')
      .mockRejectedValue(new ApiError(409, 'FEEDBACK_VERSION_CONFLICT', 'Raw conflict'))
    renderAt('/feedback/42')

    await userEvent.type(await screen.findByRole('textbox', { name: i18n.t('feedback.mine.replyLabel') }), 'Annual leave')
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.mine.replySend') }))
    await userEvent.click(await screen.findByRole('button', { name: i18n.t('feedback.staff.refresh') }))

    expect(await screen.findByText('Annual leave')).toBeVisible()
    expect(screen.queryByRole('button', { name: i18n.t('feedback.mine.replySend') })).not.toBeInTheDocument()
    expect(replyMine).toHaveBeenCalledOnce()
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
