/**
 * LeaveDigestPanel tests — preview and send flows.
 *
 * Covers:
 *  - Preview: clicking Preview calls previewLeaveDigest and shows the count
 *  - Send: clicking Send now calls sendLeaveDigest and shows the sent count
 *  - Skip rendering: skips are shown with reason label
 */
import { render, screen, waitFor, type RenderResult } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { vi, describe, it, expect, beforeEach } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, opts?: Record<string, unknown>) => {
    // Simulate interpolation so we can test count display
    if (opts && typeof opts.count === 'number') return `${k}:${opts.count}`
    if (opts && typeof opts.reason === 'string') return `${k}:${opts.reason}`
    return k
  }, i18n: { language: 'ar' } }),
}))
vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(() => 'pending-digest'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', async (original) => ({
  ...(await original<typeof import('@/lib/api')>()),
  api: {
    previewLeaveDigest: vi.fn(),
    sendLeaveDigest: vi.fn(),
  },
}))

import userEvent from '@testing-library/user-event'
import { api, ApiError } from '@/lib/api'
import { toast } from '@/lib/toast'
import { LeaveDigestPanel } from './LeaveDigestPanel'

const PREVIEW_RESULT = {
  duty_unit: 'السرية الأولى',
  month: '2026-07',
  count: 2,
  sample_ar: 'الإجازات السنوية…',
  sample_en: 'Annual leave…',
}

const SEND_RESULT_OK = { sent: 1, unknown: 0, skips: [] }
const SEND_RESULT_SKIP = {
  sent: 0,
  unknown: 0,
  skips: [{ duty_unit: 'السرية الأولى', reason: 'no_supervisor' }],
}

function renderPanel(): RenderResult {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <LeaveDigestPanel unit="السرية الأولى" />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  window.sessionStorage.clear()
  vi.mocked(api.previewLeaveDigest).mockResolvedValue(PREVIEW_RESULT)
  vi.mocked(api.sendLeaveDigest).mockResolvedValue(SEND_RESULT_OK)
})

describe('LeaveDigestPanel', () => {
  it('shows the count after preview', async () => {
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: /معاينة|Preview|leaveDigest\.preview/ }))
    // The t('leaveDigest.count', {count:2}) → 'leaveDigest.count:2'
    expect(await screen.findByText(/leaveDigest\.count:2/)).toBeInTheDocument()
  })

  it('shows the sample text after preview', async () => {
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: /معاينة|Preview|leaveDigest\.preview/ }))
    // AR sample shown when language === 'ar'
    expect(await screen.findByText('الإجازات السنوية…')).toBeInTheDocument()
  })

  it('shows sent count after Send now', async () => {
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: /leaveDigest\.sendNow|Send now|إرسال/ }))
    // t('leaveDigest.sent', {count:1}) → 'leaveDigest.sent:1'
    expect(await screen.findByText(/leaveDigest\.sent:1/)).toBeInTheDocument()
  })

  it('shows skip reason labels', async () => {
    vi.mocked(api.sendLeaveDigest).mockResolvedValue(SEND_RESULT_SKIP)
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: /leaveDigest\.sendNow|Send now|إرسال/ }))
    // skips with reason 'no_supervisor' should render noSupervisor label
    // t('leaveDigest.skipped', {reason: t('leaveDigest.noSupervisor')})
    await waitFor(() =>
      expect(screen.getByText(/leaveDigest\.skipped/)).toBeInTheDocument(),
    )
  })

  it.each([
    ['the answer was lost', () => vi.mocked(api.sendLeaveDigest).mockRejectedValueOnce(new TypeError('Failed to fetch')), 'asks'],
    ['a later send was skipped', () => vi.mocked(api.sendLeaveDigest)
      .mockResolvedValueOnce({ sent: 0, unknown: 1, skips: [] }).mockResolvedValueOnce(SEND_RESULT_SKIP), 'asks'],
    ['the only send was skipped', () => vi.mocked(api.sendLeaveDigest).mockResolvedValueOnce(SEND_RESULT_SKIP), 'sends'],
    ['a repeat arrived', () => vi.mocked(api.sendLeaveDigest)
      .mockResolvedValueOnce({ sent: 0, unknown: 1, skips: [] }).mockResolvedValueOnce(SEND_RESULT_OK), 'sends'],
  ] as const)('next send when %s', async (_when, answers, next) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(api.sendLeaveDigest).mockClear()
    answers()
    const repeated = _when === 'a later send was skipped' || _when === 'a repeat arrived'
    renderPanel()
    const send = screen.getByRole('button', { name: 'leaveDigest.sendNow' })
    for (let sent = 1; sent <= (repeated ? 2 : 1); sent += 1) {
      await userEvent.click(send)
      await waitFor(() => expect(api.sendLeaveDigest).toHaveBeenCalledTimes(sent))
      await waitFor(() => expect(send).toBeEnabled())
    }
    confirm.mockClear()
    await userEvent.click(send)
    expect(confirm).toHaveBeenCalledTimes(next === 'asks' ? 1 : 0)
    confirm.mockRestore()
  })

  it.each([
    [new TypeError('Failed to fetch'), 'notify.outcomeUnknown'],
    [new ApiError(502, 'HTTP_502', 'Bad gateway'), 'notify.outcomeUnknown'],
    [new ApiError(403, 'FORBIDDEN', 'No'), 'leaveDigest.sendError'],
  ])('says after %s: %s', async (error, message) => {
    vi.mocked(toast.error).mockClear()
    vi.mocked(api.sendLeaveDigest).mockRejectedValueOnce(error)
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'leaveDigest.sendNow' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message, { id: 'pending-digest' }))
  })

  it('asks before repeating a send with an unknown outcome', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    vi.mocked(api.sendLeaveDigest).mockClear()
    vi.mocked(api.sendLeaveDigest).mockResolvedValue({ sent: 0, unknown: 1, skips: [] })
    const panel = renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'leaveDigest.sendNow' }))
    expect(await screen.findByText('notify.outcomeUnknown')).toBeInTheDocument()
    // Another unit was selected in between, which takes the panel away.
    panel.unmount()
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'leaveDigest.sendNow' }))
    expect(confirm).toHaveBeenCalledWith('notify.outcomeUnknown\nnotify.confirmResend')
    expect(api.sendLeaveDigest).toHaveBeenCalledTimes(1)
    confirm.mockRestore()
  })
})
