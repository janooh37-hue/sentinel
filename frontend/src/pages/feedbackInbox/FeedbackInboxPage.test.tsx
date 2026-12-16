import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ApiError } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import { feedbackApi, type FeedbackInboxDetail, type FeedbackInboxEvent, type FeedbackInboxItem, type FeedbackSavedReply } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { FeedbackInboxPage } from './FeedbackInboxPage'

vi.mock('@/lib/feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  feedbackApi: {
    listInbox: vi.fn(),
    getInbox: vi.fn(),
    seen: vi.fn().mockResolvedValue(undefined),
    triage: vi.fn(),
    savedReplies: vi.fn(),
    addSavedReply: vi.fn(),
    deleteSavedReply: vi.fn(),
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
const overview = { new: 25, awaiting_response: 17, overdue: 8, resolved: 4 }

function item(id: number, overrides: Partial<FeedbackInboxItem> = {}): FeedbackInboxItem {
  return {
    id,
    ref: `FB-${String(id).padStart(4, '0')}`,
    kind: 'problem',
    summary: SUMMARY,
    status: 'received',
    closure_reason: null,
    category: 'general',
    priority: 'normal',
    version: 1,
    first_response_at: null,
    waiting_since: null,
    confirmed_at: null,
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
  images: [],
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
  related: [{ id: 3, version: 4, ref: 'FB-0003', summary: 'Date picker stuck', status: 'planned', closure_reason: null }],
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
  vi.resetAllMocks()
  await i18n.changeLanguage('en')
  vi.mocked(feedbackApi.listInbox).mockImplementation(async (filters = {}) =>
    filters.q === 'FB-0009'
      ? { items: [item(9, { summary: 'Another freeze' }), item(7)], total: 2, overview }
      : { items: [item(7)], total: 1, overview },
  )
  vi.mocked(copyToClipboard).mockResolvedValue(true)
  vi.mocked(feedbackApi.getInbox).mockResolvedValue(detail)
  vi.mocked(feedbackApi.seen).mockResolvedValue(undefined)
  vi.mocked(feedbackApi.savedReplies).mockResolvedValue([])
  vi.mocked(feedbackApi.deleteSavedReply).mockResolvedValue(undefined)
  for (const fn of [
    feedbackApi.triage,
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

afterEach(() => { vi.restoreAllMocks() })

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
    expect(feedbackApi.setInboxStatus).toHaveBeenCalledWith(7, { status: 'closed', closure_reason: 'not_planned', version: 1 }),
  )
})

it('sends no Closure reason with any other status', async () => {
  renderInbox()
  await userEvent.selectOptions(await screen.findByLabelText('Feedback status'), 'planned')
  await userEvent.click(screen.getByRole('button', { name: 'Update status' }))
  await waitFor(() =>
    expect(feedbackApi.setInboxStatus).toHaveBeenCalledWith(7, { status: 'planned', closure_reason: null, version: 1 }),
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
      request_id: expect.any(String),
      version: 1,
    }),
  )

  await userEvent.click(screen.getByRole('button', { name: 'Owner note' }))
  expect(screen.queryByLabelText('In-app link (optional)')).not.toBeInTheDocument()
  await userEvent.type(screen.getByLabelText('Message'), 'Check the picker')
  await userEvent.click(screen.getByRole('button', { name: 'Save owner note' }))
  await waitFor(() =>
    expect(feedbackApi.postInboxMessage).toHaveBeenLastCalledWith(7, {
      kind: 'owner_note', body: 'Check the picker', request_id: expect.any(String), version: 1,
    }),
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
  const number = screen.getByLabelText('Issue number')
  expect(number).toHaveValue('640')
  await userEvent.clear(number)
  await userEvent.type(number, '641')
  expect(add).toBeDisabled()
  await userEvent.clear(number)
  await userEvent.type(number, '٦٤٠')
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
    expect(feedbackApi.listInbox).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'planned', kind: 'improvement', unread: true })),
  )
})

it('makes queue overview buckets actionable and pages through filtered results', async () => {
  vi.mocked(feedbackApi.listInbox).mockImplementation(async ({ offset = 0 } = {}) => ({
    items: [item(7 + offset)], total: 55, overview,
  }))
  renderInbox('/feedback-inbox?priority=urgent&category=leave')
  const overdue = await screen.findByRole('button', { name: /Overdue\s*8/ })
  await userEvent.click(overdue)
  await screen.findByRole('link', { name: /FB-0007/ })
  expect(overdue).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(screen.getByRole('button', { name: 'Next' }))
  await screen.findByRole('link', { name: /FB-0032/ })
  expect(feedbackApi.listInbox).toHaveBeenLastCalledWith(expect.objectContaining({
    queue: 'overdue', priority: 'urgent', category: 'leave', limit: 25, offset: 25,
  }))
  await userEvent.click(screen.getByRole('button', { name: 'Next' }))
  await screen.findByRole('link', { name: /FB-0057/ })
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  await userEvent.click(screen.getByRole('button', { name: 'Previous' }))
  await screen.findByRole('link', { name: /FB-0032/ })
})

it('returns from the phone pane to the same filtered page, scroll and focused row', async () => {
  const original = window.matchMedia
  vi.spyOn(window, 'matchMedia').mockImplementation((media) => ({
    ...original(media), matches: media === '(width < 48rem)',
  }))
  vi.mocked(feedbackApi.listInbox).mockResolvedValue({ items: [item(7)], total: 31, overview })
  renderInbox('/feedback-inbox?category=leave&page=2')
  const row = await screen.findByRole('link', { name: /FB-0007/ })
  const list = screen.getByRole('region', { name: 'Feedback inbox' })
  list.scrollTop = 257
  await userEvent.click(row)
  await screen.findByRole('article', { name: 'FB-0007' })
  expect(list).not.toBeVisible()
  list.scrollTop = 0
  await userEvent.click(screen.getByRole('link', { name: 'Feedback inbox' }))
  expect(await screen.findByRole('link', { name: /FB-0007/ })).toHaveFocus()
  expect(screen.getByText('Page 2 of 2')).toBeVisible()
  expect(list.scrollTop).toBe(257)
})

it('previews only the selected linked status changes and submits their versions after confirmation', async () => {
  vi.mocked(feedbackApi.getInbox).mockResolvedValue({
    ...detail,
    related: [...detail.related, { id: 9, version: 2, ref: 'FB-0009', summary: 'Another freeze', status: 'planned', closure_reason: null }],
  })
  renderInbox()
  await userEvent.selectOptions(await screen.findByLabelText('Feedback status'), 'resolved')
  await userEvent.click(screen.getByText('Also update related submissions'))
  await userEvent.click(screen.getByRole('checkbox', { name: /FB-0003/ }))
  await userEvent.click(screen.getByRole('button', { name: 'Review status changes' }))

  const preview = await screen.findByRole('dialog')
  expect(within(preview).getByText('FB-0007')).toBeVisible()
  expect(within(preview).getByText('FB-0003')).toBeVisible()
  expect(within(preview).queryByText('FB-0009')).not.toBeInTheDocument()
  expect(feedbackApi.setInboxStatus).not.toHaveBeenCalled()
  await userEvent.click(within(preview).getByRole('button', { name: 'Apply status changes' }))
  await waitFor(() => expect(feedbackApi.setInboxStatus).toHaveBeenCalledWith(7, {
    status: 'resolved', closure_reason: null, version: 1, related: [{ id: 3, version: 4 }],
  }))
})

it('retains separate note and reply drafts and reuses an unchanged reply id on retry', async () => {
  const user = userEvent.setup()
  vi.mocked(feedbackApi.postInboxMessage)
    .mockRejectedValueOnce(new ApiError(409, 'FEEDBACK_VERSION_CONFLICT', 'changed'))
    .mockRejectedValueOnce(new TypeError('offline'))
  renderInbox()
  const message = await screen.findByLabelText('Message')
  await user.click(screen.getByRole('button', { name: 'Owner note' }))
  await user.type(message, 'Only feedback managers should read this')
  await user.click(screen.getByRole('button', { name: 'Reply' }))
  expect(message).toHaveValue('')
  await user.type(message, 'Please try again')
  const send = screen.getByRole('button', { name: 'Send reply' })
  vi.mocked(feedbackApi.getInbox).mockResolvedValue({ ...detail, summary: 'Updated summary', version: 2 })
  await user.click(send)
  await screen.findByText('Updated summary')
  await waitFor(() => expect(send).toBeEnabled())
  expect(message).toHaveValue('Please try again')
  await user.click(send)
  await waitFor(() => expect(send).toBeEnabled())
  const [first, retry] = vi.mocked(feedbackApi.postInboxMessage).mock.calls
  expect(retry[1]).toMatchObject({ body: 'Please try again', request_id: first[1].request_id, version: 2 })
  await user.type(message, ' now')
  await user.click(send)
  await waitFor(() => expect(message).toHaveValue(''))
  const edited = vi.mocked(feedbackApi.postInboxMessage).mock.lastCall?.[1]
  expect(edited).toMatchObject({ body: 'Please try again now', request_id: expect.any(String) })
  expect(edited?.request_id).not.toBe(first[1].request_id)
  await user.click(screen.getByRole('button', { name: 'Owner note' }))
  expect(message).toHaveValue('Only feedback managers should read this')
})

it('creates both reply languages, defaults to the Submitter language and deletes only after confirmation', async () => {
  const user = userEvent.setup()
  const saved: FeedbackSavedReply = { id: 11, title: 'Acknowledgement', body_en: 'Thanks for letting us know.', body_ar: 'شكرًا لإبلاغنا.' }
  let replies: FeedbackSavedReply[] = []
  vi.mocked(feedbackApi.getInbox).mockResolvedValue({ ...detail, context: { ...detail.context, ui_language: 'ar' } })
  vi.mocked(feedbackApi.savedReplies).mockImplementation(async () => replies)
  vi.mocked(feedbackApi.addSavedReply).mockImplementation(async () => {
    replies = [saved]
    return saved
  })
  vi.mocked(feedbackApi.deleteSavedReply).mockImplementation(async () => { replies = [] })
  renderInbox()
  await user.click(await screen.findByText('Saved replies'))
  await user.click(await screen.findByRole('button', { name: 'New saved reply' }))
  await user.type(screen.getByLabelText('Reply name'), saved.title)
  await user.type(screen.getByLabelText('English reply'), saved.body_en)
  const save = screen.getByRole('button', { name: 'Save to replies' })
  expect(save).toBeDisabled()
  await user.type(screen.getByLabelText('Arabic reply'), saved.body_ar)
  await user.click(screen.getByRole('button', { name: 'Owner note' }))
  expect(screen.queryByRole('button', { name: 'Save to replies' })).not.toBeInTheDocument()
  await user.type(screen.getByLabelText('Message'), 'Only for reviewers')
  await user.click(screen.getByRole('button', { name: 'Reply' }))
  expect(screen.getByLabelText('Reply name')).toHaveValue(saved.title)
  expect(screen.getByLabelText('English reply')).toHaveValue(saved.body_en)
  expect(screen.getByLabelText('Arabic reply')).toHaveValue(saved.body_ar)
  await user.click(screen.getByRole('button', { name: 'Save to replies' }))
  const language = await screen.findByLabelText('Reply language')
  expect(language).toHaveValue('ar')
  expect(screen.getByText(saved.body_ar)).toBeVisible()
  await user.selectOptions(language, 'en')
  await user.click(screen.getByRole('button', { name: 'Insert in reply' }))
  expect(screen.getByLabelText('Message')).toHaveValue(saved.body_en)
  expect(feedbackApi.postInboxMessage).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'Delete saved reply' }))
  const confirmation = await screen.findByRole('dialog')
  expect(feedbackApi.deleteSavedReply).not.toHaveBeenCalled()
  await user.click(within(confirmation).getByRole('button', { name: 'Delete reply' }))
  expect(await screen.findByText('No saved replies yet.')).toBeVisible()
  expect(screen.getByLabelText('Message')).toHaveValue(saved.body_en)
})

it('changes category and priority with the submission version', async () => {
  renderInbox()
  const triage = await screen.findByRole('region', { name: 'Category and priority' })
  await userEvent.selectOptions(within(triage).getByLabelText('Category'), 'leave')
  await userEvent.selectOptions(within(triage).getByLabelText('Priority'), 'urgent')
  await userEvent.click(within(triage).getByRole('button', { name: 'Save category and priority' }))
  await waitFor(() => expect(feedbackApi.triage).toHaveBeenCalledWith(7, { category: 'leave', priority: 'urgent', version: 1 }))
})
