import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/lib/api'
import { FEEDBACK_SOLUTIONS_KEY, feedbackApi, type FeedbackMineDetail } from '@/lib/feedback'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'

import { FeedbackFormHost } from './FeedbackFormHost'
import { closeFeedbackForm, openFeedbackForm } from './feedbackFormStore'

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { scoped_role: null } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => false }) }))

const SENT: FeedbackMineDetail = {
  id: 42,
  ref: 'FB-0042',
  kind: 'problem',
  category: 'general',
  version: 1,
  confirmed_at: null,
  summary: 'Save fails',
  status: 'received',
  closure_reason: null,
  stops_work: true,
  created_at: '2026-12-10T08:00:00',
  activity_at: '2026-12-10T08:00:00',
  unread: false,
  tracked_with_related: false,
  body: 'It spins forever',
  images: [],
  events: [],
  can_reply: true,
  can_withdraw: true,
  can_reopen: false,
}

function Location(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.pathname + location.search}</output>
}

function renderHost(entry: string): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <FeedbackFormHost />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

async function fill(summary: string, body: string): Promise<void> {
  await userEvent.type(screen.getByRole('textbox', { name: /Summary/ }), summary)
  await userEvent.type(screen.getByRole('textbox', { name: /Description/ }), body)
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.mocked(toast.success).mockReset()
  vi.spyOn(feedbackApi, 'solutions').mockResolvedValue([])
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
    await userEvent.selectOptions(screen.getByRole('combobox', { name: i18n.t('feedback.staff.category') }), 'documents')
    await userEvent.click(screen.getByRole('radio', { name: 'Yes' }))
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toStrictEqual({
      kind: 'problem',
      category: 'documents',
      request_id: expect.stringMatching(/^[a-f0-9-]{36}$/),
      summary: 'Save fails',
      body: 'It spins forever',
      stops_work: true,
      route_pattern: '/books/:id',
      ui_language: 'en',
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    })
    expect(create.mock.calls[0][0].route_pattern).not.toMatch(/secret-tab|frag|42/)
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

  it('keeps Arabic FAQ searches private and preserves the draft across the admin handoff', async () => {
    await i18n.changeLanguage('ar')
    const create = vi.spyOn(feedbackApi, 'create').mockResolvedValue(SENT)
    renderHost('/')
    act(() => openFeedbackForm('problem'))
    await userEvent.type(screen.getByRole('textbox', { name: /الملخص/ }), 'مسودتي')
    await userEvent.click(screen.getByRole('radio', { name: i18n.t('feedback.kind.help_question') }))
    expect(screen.getByRole('textbox', { name: /الوصف/ })).toHaveAttribute('placeholder', i18n.t('feedback.form.bodyExample_help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    const search = screen.getByRole('searchbox')
    expect(screen.queryByText(i18n.t('feedback.faq.records.q'))).not.toBeInTheDocument()
    await userEvent.type(search, 'قفل الشاشه')
    expect(screen.getByText(i18n.t('feedback.faq.lock.q'))).toBeVisible()
    await userEvent.clear(search)
    await userEvent.type(search, 'المشكلة')
    expect(screen.getByText(i18n.t('feedback.faq.reopen.q'))).toBeVisible()
    await userEvent.clear(search)
    await userEvent.type(search, 'الاشعارات{Enter}')
    const question = screen.getByText(i18n.t('feedback.faq.alerts.q'))
    await userEvent.click(question)
    expect(screen.getByText(i18n.t('feedback.faq.alerts.a'))).toBeVisible()
    await userEvent.type(search, ' xyz{Enter}')
    expect(screen.getByText(i18n.t('feedback.faq.empty'))).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.ask') }))
    expect(create).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox', { name: /الملخص/ })).toHaveValue('مسودتي')
    await userEvent.type(screen.getByRole('textbox', { name: /الوصف/ }), 'سؤالي')
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    expect(screen.getByRole('searchbox')).toHaveValue('الاشعارات xyz')
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.ask') }))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.form.send') }))
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).toMatchObject({ summary: 'مسودتي', body: 'سؤالي', kind: 'help_question' })
    expect(JSON.stringify(create.mock.calls[0][0])).not.toContain('xyz')
  })

  it('searches approved fixes in either language and drops a withdrawn suggestion on refresh', async () => {
    const fix = {
      id: 91, kind: 'problem' as const,
      question_ar: 'لماذا اختفى زر الطباعة؟', answer_ar: 'أعد ضبط تكبير المتصفح.',
      question_en: 'Why is the print button missing?', answer_en: 'Reset browser zoom.',
    }
    vi.mocked(feedbackApi.solutions).mockResolvedValueOnce([fix])
    const client = renderHost('/')
    act(() => openFeedbackForm('help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    const search = screen.getByRole('searchbox')
    await userEvent.type(search, 'تكبير المتصفح')
    expect(await screen.findByText(i18n.t('feedback.faq.solved'))).toBeVisible()
    await userEvent.click(screen.getByText(fix.question_en))
    expect(screen.getByText(fix.answer_en)).toBeVisible()
    await userEvent.clear(search)
    await userEvent.type(search, fix.question_ar)
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.assist') }))
    expect(screen.getByRole('heading', { name: fix.question_en })).toBeVisible()
    await act(() => client.invalidateQueries({ queryKey: FEEDBACK_SOLUTIONS_KEY }))
    expect(await screen.findByText(i18n.t('feedback.faq.unknown'))).toBeVisible()
    expect(screen.queryByText(fix.answer_en)).not.toBeInTheDocument()
  })

  it('keeps an exact answer when a published question adds a device qualifier', async () => {
    const mobile = {
      id: 96, kind: 'help_question' as const,
      question_ar: 'كيف أفعّل الإشعارات على هاتفي؟', answer_ar: 'افتح إعدادات الهاتف.',
      question_en: 'How can I enable notifications on my phone?', answer_en: 'Open phone settings.',
    }
    vi.mocked(feedbackApi.solutions).mockResolvedValue([mobile])
    renderHost('/')
    act(() => openFeedbackForm('help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    await screen.findByText(mobile.question_en)
    await userEvent.type(screen.getByRole('searchbox'), 'enable notifications')
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.assist') }))
    expect(screen.getByText(i18n.t('feedback.faq.alerts.a'))).toBeVisible()
    expect(screen.queryByText(mobile.answer_en)).not.toBeInTheDocument()
  })

  it('keeps both exact answers when a reviewed question matches a built-in example', async () => {
    const answer = {
      id: 95, kind: 'help_question' as const,
      question_ar: 'كيف يمكنني تفعيل الإشعارات؟', answer_ar: 'اسمح للمتصفح بإرسال الإشعارات.',
      question_en: 'How can I enable notifications?', answer_en: 'Allow notifications in the browser.',
    }
    vi.mocked(feedbackApi.solutions).mockResolvedValue([answer])
    renderHost('/')
    act(() => openFeedbackForm('help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    await userEvent.type(screen.getByRole('searchbox'), answer.question_ar)
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.assist') }))
    expect(screen.getByText(answer.answer_en)).toBeVisible()
    expect(screen.getByText(i18n.t('feedback.faq.alerts.a'))).toBeVisible()
  })

  it('keeps built-in help searchable if published answers cannot be fetched', async () => {
    vi.mocked(feedbackApi.solutions).mockRejectedValueOnce(new Error('offline'))
    renderHost('/')
    act(() => openFeedbackForm('help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    expect(await screen.findByText(i18n.t('feedback.faq.unavailable'))).toBeVisible()
    await userEvent.type(screen.getByRole('searchbox'), 'notifications')
    await userEvent.click(screen.getByText(i18n.t('feedback.faq.alerts.q')))
    expect(screen.getByText(i18n.t('feedback.faq.alerts.a'))).toBeVisible()
  })

  it('suggests only visible answers, including for Arabic phrasing in English, and drops stale matches', async () => {
    const create = vi.spyOn(feedbackApi, 'create')
    renderHost('/')
    act(() => openFeedbackForm('help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    const search = screen.getByRole('searchbox')
    const ask = async (words: string) => {
      await userEvent.clear(search)
      await userEvent.type(search, words)
      await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.assist') }))
    }
    await ask('ابغي اضيف سكرين شوت')
    expect(screen.getByText(i18n.t('feedback.faq.images.a'))).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.results') }))
    expect(search).toHaveValue('ابغي اضيف سكرين شوت')
    await ask('أبغى أضيف صوره')
    expect(screen.getByText(i18n.t('feedback.faq.images.a'))).toBeVisible()
    await ask('المشكله مستمره')
    expect(screen.getByText(i18n.t('feedback.faq.reopen.a'))).toBeVisible()
    await ask('how can I forward a document')
    expect(screen.getByText(i18n.t('feedback.faq.unknown'))).toBeVisible()
    await ask('my issue is unresolved')
    expect(screen.getByText(i18n.t('feedback.faq.reopen.a'))).toBeVisible()
    for (const query of ['lock notifications', 'disable notifications', 'check leave status', 'ايقاف الاشعارات', 'اضافة صور للموظف']) {
      await ask(query)
      expect(screen.getByText(i18n.t('feedback.faq.unknown'))).toBeVisible()
    }
    expect(screen.queryByText(i18n.t('feedback.faq.reopen.a'))).not.toBeInTheDocument()
    expect(create).not.toHaveBeenCalled()
  })

  it('keeps the draft and retries an unconfirmed send with the same ID, rotating it only after an edit', async () => {
    const create = vi.spyOn(feedbackApi, 'create').mockRejectedValue(new TypeError('Failed to fetch'))
    renderHost('/leaves')
    act(() => openFeedbackForm('help_question'))
    await fill('Where is the leave balance?', 'I cannot find it')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByText(i18n.t('feedback.staff.sendUnconfirmed'))).toBeVisible()
    expect(screen.getByRole('dialog', { name: 'Ask how to do something' })).toBeVisible()
    expect(screen.getByRole('textbox', { name: /Summary/ })).toHaveValue('Where is the leave balance?')
    expect(screen.getByRole('textbox', { name: /Description/ })).toHaveValue('I cannot find it')
    expect(screen.getByRole('radio', { name: 'Help question' })).toBeChecked()
    expect(toast.success).not.toHaveBeenCalled()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)

    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByText(i18n.t('feedback.staff.sendUnconfirmed'))).toBeVisible()
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0])

    create.mockResolvedValue({ ...SENT, kind: 'help_question', category: 'leave' })
    await userEvent.selectOptions(screen.getByRole('combobox', { name: i18n.t('feedback.staff.category') }), 'leave')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(create.mock.calls[2][0]).toEqual({
      ...create.mock.calls[0][0],
      category: 'leave',
      request_id: expect.any(String),
    })
    expect(create.mock.calls[2][0].request_id).not.toBe(create.mock.calls[0][0].request_id)
  })

  it('does not send while an image is being checked, then sends without it if the check fails', async () => {
    const create = vi.spyOn(feedbackApi, 'create').mockResolvedValue(SENT)
    renderHost('/books')
    act(() => openFeedbackForm('problem'))
    await fill('Save fails', 'It spins forever')
    const file = new File([new Uint8Array(4)], 'screenshot.jpg', { type: 'image/jpeg' })
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(4) })
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')
    if (!picker) throw new Error('Feedback image input not mounted')
    fireEvent.change(picker, { target: { files: [file] } })

    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' })
    expect(send).toBeDisabled()
    // A form submit from the keyboard must not bypass the busy check.
    fireEvent.submit(send.form!)
    expect(create).not.toHaveBeenCalled()

    expect(await screen.findByText(i18n.t('feedback.images.invalid'))).toBeVisible()
    await userEvent.click(send)

    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0][0]).not.toHaveProperty('images')
  })

  it('localizes rejected images without dropping the draft', async () => {
    const create = vi.spyOn(feedbackApi, 'create')
      .mockRejectedValue(new ApiError(422, 'FEEDBACK_IMAGE_INVALID', 'Raw validation detail'))
    renderHost('/books')
    act(() => openFeedbackForm('problem'))
    await fill('Save fails', 'It spins forever')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(await screen.findByText(i18n.t('feedback.images.invalid'))).toBeVisible()
    expect(screen.queryByText('Raw validation detail')).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: /Description/ })).toHaveValue('It spins forever')
    expect(create).toHaveBeenCalledOnce()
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
    await userEvent.click(screen.getByRole('radio', { name: i18n.t('feedback.form.idea') }))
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
