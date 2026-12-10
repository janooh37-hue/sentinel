import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

import { copyToClipboard } from '@/lib/clipboard'
import { feedbackApi, type FeedbackInboxDetail, type FeedbackInboxEvent, type FeedbackInboxItem } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { FeedbackInboxPage } from './FeedbackInboxPage'

vi.mock('@/lib/feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  feedbackApi: {
    listInbox: vi.fn(),
    getInbox: vi.fn(),
    postInboxMessage: vi.fn(),
    setInboxStatus: vi.fn(),
    linkRelated: vi.fn(),
    unlinkRelated: vi.fn(),
    addBrief: vi.fn(),
    removeBrief: vi.fn(),
  },
}))
vi.mock('@/lib/clipboard', () => ({ copyToClipboard: vi.fn().mockResolvedValue(true) }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

// Synthetic Submitter words and name; none may reach the brief template.
const SUMMARY = 'Leave form freezes for Sergeant Rami'
const BODY = 'The medical leave for G1001 cannot be saved'
const SUBMITTER_MESSAGE = 'Still failing for my unit this morning'
const REPLY = 'Thanks, we are looking into it'
const NOTE = 'Probably the date picker rounding'

function item(id: number, overrides: Partial<FeedbackInboxItem> = {}): FeedbackInboxItem {
  return {
    id,
    ref: `FB-${String(id).padStart(4, '0')}`,
    kind: 'problem',
    summary: SUMMARY,
    status: 'received',
    closure_reason: null,
    stops_work: true,
    route_pattern: '/leaves/:id',
    submitter_user_id: 12,
    submitter_name: 'Rami Test',
    submitter_name_ar: 'رامي تجربة',
    created_at: '2026-12-01T08:00:00Z',
    activity_at: '2026-12-02T08:00:00Z',
    unread: true,
    ...overrides,
  }
}

function event(id: number, kind: FeedbackInboxEvent['kind'], body: string, bySubmitter: boolean): FeedbackInboxEvent {
  return {
    id,
    kind,
    body,
    link_path: null,
    from_status: null,
    to_status: null,
    closure_reason: null,
    actor_user_id: bySubmitter ? 12 : 1,
    actor_name: bySubmitter ? 'Rami Test' : 'Owner Admin',
    actor_name_ar: null,
    by_submitter: bySubmitter,
    created_at: '2026-12-02T08:00:00Z',
  }
}

const detail: FeedbackInboxDetail = {
  ...item(7),
  unread: false,
  body: BODY,
  context: {
    route_pattern: '/leaves/:id',
    ui_language: 'en',
    viewport: '390x844',
    crash_report_id: null,
    error_message: null,
    app_commit: 'abc1234',
    user_agent: 'Mozilla/5.0',
  },
  events: [
    event(1, 'submitter', SUBMITTER_MESSAGE, true),
    event(2, 'reply', REPLY, false),
    event(3, 'owner_note', NOTE, false),
  ],
  related: [{ id: 3, ref: 'FB-0003', summary: 'Date picker stuck', status: 'planned', closure_reason: null }],
  briefs: [
    {
      id: 21,
      issue_number: 512,
      url: 'https://github.com/janooh37-hue/sentinel/issues/512',
      created_at: '2026-12-02T09:00:00Z',
    },
  ],
}

function renderInbox(path = '/feedback-inbox/7') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/feedback-inbox/:id?" element={<FeedbackInboxPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  vi.clearAllMocks()
  await i18n.changeLanguage('en')
  vi.mocked(feedbackApi.listInbox).mockImplementation(async (filters = {}) =>
    filters.q === 'FB-0009'
      ? { items: [item(9, { summary: 'Another freeze' }), item(7)], total: 2 }
      : { items: [item(7)], total: 1 },
  )
  vi.mocked(feedbackApi.getInbox).mockResolvedValue(detail)
  for (const fn of [
    feedbackApi.postInboxMessage,
    feedbackApi.setInboxStatus,
    feedbackApi.linkRelated,
    feedbackApi.unlinkRelated,
    feedbackApi.addBrief,
    feedbackApi.removeBrief,
  ]) {
    vi.mocked(fn).mockResolvedValue(detail)
  }
})

it('requires an owner Closure reason before closing', async () => {
  renderInbox()
  const status = await screen.findByLabelText('Feedback status')
  const save = screen.getByRole('button', { name: 'Update status' })

  await userEvent.selectOptions(status, 'closed')
  expect(save).toBeDisabled()
  expect(screen.getByText('Closing needs a closure reason.')).toBeVisible()
  const reason = screen.getByLabelText('Closure reason')
  expect(within(reason).queryByRole('option', { name: 'Withdrawn' })).not.toBeInTheDocument()

  await userEvent.selectOptions(reason, 'not_planned')
  await userEvent.click(save)
  await waitFor(() =>
    expect(feedbackApi.setInboxStatus).toHaveBeenCalledWith(7, { status: 'closed', closure_reason: 'not_planned' }),
  )
})

it('sends no Closure reason with any other status', async () => {
  renderInbox()
  await userEvent.selectOptions(await screen.findByLabelText('Feedback status'), 'planned')
  await userEvent.click(screen.getByRole('button', { name: 'Update status' }))
  await waitFor(() =>
    expect(feedbackApi.setInboxStatus).toHaveBeenCalledWith(7, { status: 'planned', closure_reason: null }),
  )
})

it('marks Owner notes as never shown to the Submitter, unlike Replies', async () => {
  renderInbox()
  const note = (await screen.findByText(NOTE)).closest('li')!
  const reply = screen.getByText(REPLY).closest('li')!
  const submitter = screen.getByText(SUBMITTER_MESSAGE).closest('li')!

  expect(within(note).getByText('Owner note')).toBeVisible()
  expect(within(note).getByText('Never shown to the Submitter')).toBeVisible()
  expect(within(reply).getByText('Reply')).toBeVisible()
  expect(within(reply).queryByText('Never shown to the Submitter')).not.toBeInTheDocument()
  expect(within(submitter).getByText('Submitter')).toBeVisible()
  expect(note.className).not.toBe(reply.className)
})

it('posts an Owner note without a link and a Reply with its in-app link', async () => {
  renderInbox()
  const message = await screen.findByLabelText('Message')

  await userEvent.type(message, 'We shipped this already')
  await userEvent.type(screen.getByLabelText('In-app link (optional)'), '//evil.example')
  expect(screen.getByRole('button', { name: 'Send reply' })).toBeDisabled()
  await userEvent.clear(screen.getByLabelText('In-app link (optional)'))
  await userEvent.type(screen.getByLabelText('In-app link (optional)'), '/leaves')
  await userEvent.click(screen.getByRole('button', { name: 'Send reply' }))
  await waitFor(() =>
    expect(feedbackApi.postInboxMessage).toHaveBeenCalledWith(7, {
      kind: 'reply',
      body: 'We shipped this already',
      link_path: '/leaves',
    }),
  )

  await userEvent.click(screen.getByRole('button', { name: 'Owner note' }))
  expect(screen.queryByLabelText('In-app link (optional)')).not.toBeInTheDocument()
  await userEvent.type(screen.getByLabelText('Message'), 'Check the picker')
  await userEvent.click(screen.getByRole('button', { name: 'Save owner note' }))
  await waitFor(() =>
    expect(feedbackApi.postInboxMessage).toHaveBeenLastCalledWith(7, { kind: 'owner_note', body: 'Check the picker' }),
  )
})

it('copies a brief template with no Submitter words or name', async () => {
  renderInbox()
  await userEvent.click(await screen.findByRole('button', { name: 'Copy brief template' }))

  await waitFor(() => expect(copyToClipboard).toHaveBeenCalledOnce())
  const template = vi.mocked(copyToClipboard).mock.calls[0][0]
  for (const part of [
    'Kind: Problem',
    'Route pattern: /leaves/:id',
    'App commit: abc1234',
    '## Steps to reproduce',
    '## Expected',
    '## Actual',
    '## Acceptance criteria',
  ]) {
    expect(template).toContain(part)
  }
  for (const secret of [SUMMARY, BODY, SUBMITTER_MESSAGE, REPLY, NOTE, 'Rami', 'رامي', 'G1001']) {
    expect(template).not.toContain(secret)
  }
})

it('links a submission found by ref and unlinks a related one', async () => {
  renderInbox()
  await userEvent.click(await screen.findByRole('button', { name: 'Unlink FB-0003' }))
  await waitFor(() => expect(feedbackApi.unlinkRelated).toHaveBeenCalledWith(7, 3))

  await userEvent.type(screen.getByLabelText('Find by ref'), 'FB-0009')
  await userEvent.click(screen.getByRole('button', { name: 'Find' }))
  await waitFor(() => expect(feedbackApi.listInbox).toHaveBeenCalledWith({ q: 'FB-0009', limit: 10 }))
  // The open submission is never offered as its own Related submission.
  expect(screen.queryByRole('button', { name: 'Link FB-0007' })).not.toBeInTheDocument()
  await userEvent.click(await screen.findByRole('button', { name: 'Link FB-0009' }))
  await waitFor(() => expect(feedbackApi.linkRelated).toHaveBeenCalledWith(7, 9))
})

it('adds a GitHub brief link and removes one', async () => {
  renderInbox()
  await userEvent.click(await screen.findByRole('button', { name: 'Remove the link to issue 512' }))
  await waitFor(() => expect(feedbackApi.removeBrief).toHaveBeenCalledWith(7, 21))

  const url = screen.getByLabelText('GitHub link')
  const add = screen.getByRole('button', { name: 'Add link' })
  await userEvent.type(url, 'http://example.com/issues/9')
  expect(add).toBeDisabled()
  await userEvent.clear(url)
  await userEvent.type(url, 'https://github.com/janooh37-hue/sentinel/issues/640')
  expect(screen.getByLabelText('Issue number')).toHaveValue('640')
  await userEvent.click(add)
  await waitFor(() =>
    expect(feedbackApi.addBrief).toHaveBeenCalledWith(7, {
      issue_number: 640,
      url: 'https://github.com/janooh37-hue/sentinel/issues/640',
    }),
  )
})

it('lists submissions with their markers and filters by status and kind', async () => {
  renderInbox('/feedback-inbox')
  const row = await screen.findByRole('link', { name: /FB-0007/ })
  expect(row).toHaveTextContent('Unread')
  expect(row).toHaveTextContent('Stops work')
  expect(row).toHaveTextContent('Rami Test')
  expect(row).toHaveTextContent('Received')

  await userEvent.selectOptions(screen.getByLabelText('Status'), 'planned')
  await userEvent.selectOptions(screen.getByLabelText('Kind'), 'improvement')
  await userEvent.click(screen.getByLabelText('Unread only'))
  await waitFor(() =>
    expect(feedbackApi.listInbox).toHaveBeenLastCalledWith({ status: 'planned', kind: 'improvement', unread: true }),
  )
})
