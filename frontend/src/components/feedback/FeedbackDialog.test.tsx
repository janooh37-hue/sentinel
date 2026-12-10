import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { feedbackApi, type FeedbackMineDetail } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'

import { FeedbackFormHost } from './FeedbackFormHost'
import { closeFeedbackForm, openFeedbackForm } from './feedbackFormStore'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const SENT: FeedbackMineDetail = {
  id: 42,
  ref: 'FB-0042',
  kind: 'problem',
  summary: 'Save fails',
  status: 'received',
  closure_reason: null,
  stops_work: true,
  created_at: '2026-12-10T08:00:00',
  activity_at: '2026-12-10T08:00:00',
  unread: false,
  tracked_with_related: false,
  body: 'It spins forever',
  events: [],
  can_reply: true,
  can_withdraw: true,
  can_reopen: false,
}

function Location(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.pathname + location.search}</output>
}

function renderHost(entry: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <FeedbackFormHost />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function fill(summary: string, body: string): Promise<void> {
  await userEvent.type(screen.getByRole('textbox', { name: /Summary/ }), summary)
  await userEvent.type(screen.getByRole('textbox', { name: /Description/ }), body)
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.mocked(toast.success).mockReset()
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(async () => {
  act(() => closeFeedbackForm())
  cleanup()
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

describe('Feedback form', () => {
  it('sends exactly the listed context, with no query string, hash or record id', async () => {
    const create = vi.spyOn(feedbackApi, 'create').mockResolvedValue(SENT)
    renderHost('/books/42?tab=secret-tab#frag')
    act(() => openFeedbackForm('problem'))

    expect(await screen.findByRole('dialog', { name: 'Report a problem' })).toBeVisible()
    // The preview lists what is sent before sending.
    expect(screen.getByText('Technical details')).toBeVisible()
    expect(screen.getByText('/books/:id')).toBeInTheDocument()
    expect(screen.getByText(`${window.innerWidth}x${window.innerHeight}`)).toBeInTheDocument()

    await fill('Save fails', 'It spins forever')
    await userEvent.click(screen.getByRole('radio', { name: 'Yes' }))
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toStrictEqual({
      kind: 'problem',
      summary: 'Save fails',
      body: 'It spins forever',
      stops_work: true,
      route_pattern: '/books/:id',
      ui_language: 'en',
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    })
    expect(JSON.stringify(create.mock.calls[0][0])).not.toMatch(/secret-tab|frag|42/)
  })

  it('toasts the ref with a way to open the sent submission', async () => {
    vi.spyOn(feedbackApi, 'create').mockResolvedValue(SENT)
    renderHost('/')
    act(() => openFeedbackForm('improvement'))
    await fill('Export to Excel', 'From the leave list')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Feedback sent', expect.objectContaining({ reference: 'FB-0042' }))
    const action = vi.mocked(toast.success).mock.calls[0][1]?.action
    act(() => action?.onClick())
    expect(screen.getByTestId('location')).toHaveTextContent('/feedback/42')
  })

  it('keeps every field and says "Not sent" when the network fails, writing nothing to browser storage', async () => {
    const create = vi.spyOn(feedbackApi, 'create').mockRejectedValue(new TypeError('Failed to fetch'))
    renderHost('/leaves')
    act(() => openFeedbackForm('help_question'))
    await fill('Where is the leave balance?', 'I cannot find it')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByText('Not sent')).toBeVisible()
    expect(screen.getByRole('dialog', { name: 'Ask how to do something' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: /Summary/ })).toHaveValue('Where is the leave balance?')
    expect(screen.getByRole('textbox', { name: /Description/ })).toHaveValue('I cannot find it')
    expect(screen.getByRole('radio', { name: 'Help question' })).toBeChecked()
    expect(toast.success).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)

    create.mockResolvedValue({ ...SENT, kind: 'help_question' })
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1][0]).toMatchObject({ kind: 'help_question', summary: 'Where is the leave balance?' })
  })

  it('asks for a summary and description instead of sending an empty form', async () => {
    const create = vi.spyOn(feedbackApi, 'create')
    renderHost('/')
    act(() => openFeedbackForm('problem'))
    await userEvent.click(await screen.findByRole('button', { name: 'Send' }))

    expect(screen.getByText('Enter a summary.')).toBeVisible()
    expect(screen.getByText('Enter a description.')).toBeVisible()
    expect(create).not.toHaveBeenCalled()
  })

  it('only sends stops_work for a Problem', async () => {
    const create = vi.spyOn(feedbackApi, 'create').mockResolvedValue(SENT)
    renderHost('/')
    act(() => openFeedbackForm('problem'))
    await userEvent.click(await screen.findByRole('radio', { name: 'Yes' }))
    await userEvent.click(screen.getByRole('radio', { name: 'Improvement' }))
    expect(screen.queryByText('Does this stop your work?')).not.toBeInTheDocument()
    await fill('Bulk print', 'Print many at once')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(create.mock.calls[0][0]).toMatchObject({ kind: 'improvement', stops_work: false })
  })

  it('sends the Arabic UI language', async () => {
    await i18n.changeLanguage('ar')
    const create = vi.spyOn(feedbackApi, 'create').mockResolvedValue(SENT)
    renderHost('/')
    act(() => openFeedbackForm('problem'))
    await userEvent.type(await screen.findByRole('textbox', { name: /الملخص/ }), 'مشكلة')
    await userEvent.type(screen.getByRole('textbox', { name: /الوصف/ }), 'وصف')
    await userEvent.click(screen.getByRole('button', { name: 'إرسال' }))

    expect(create.mock.calls[0][0]).toMatchObject({ ui_language: 'ar', route_pattern: '/' })
  })
})
