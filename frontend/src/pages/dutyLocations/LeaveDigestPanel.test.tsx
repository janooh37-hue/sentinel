/**
 * LeaveDigestPanel tests — preview and send flows.
 *
 * Covers:
 *  - Preview: clicking Preview calls previewLeaveDigest and shows the count
 *  - Send: clicking Send now calls sendLeaveDigest and shows the sent count
 *  - Skip rendering: skips are shown with reason label
 */
import { render, screen, waitFor } from '@testing-library/react'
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

function renderPanel(): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <LeaveDigestPanel site="al_wathba_1" unit="السرية الأولى" />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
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

  it.each([true, false])('sends a digest again only when the operator confirms (%s)', async (agrees) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(agrees)
    vi.mocked(api.sendLeaveDigest).mockClear()
    vi.mocked(api.sendLeaveDigest).mockRejectedValueOnce(new ApiError(409, 'DIGEST_ALREADY_SENT', 'Sent'))
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'leaveDigest.sendNow' }))
    await waitFor(() => expect(confirm).toHaveBeenCalledWith('leaveDigest.confirmRepeat'))
    if (agrees) expect(await screen.findByText(/leaveDigest\.sent:1/)).toBeInTheDocument()
    expect(vi.mocked(api.sendLeaveDigest).mock.calls.map(([, site, repeat]) => [site, repeat]))
      .toEqual((agrees ? [false, true] : [false]).map((repeat) => ['al_wathba_1', repeat]))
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

  it('says when a digest may have arrived', async () => {
    vi.mocked(api.sendLeaveDigest).mockResolvedValue({ sent: 0, unknown: 1, skips: [] })
    renderPanel()
    await userEvent.click(screen.getByRole('button', { name: 'leaveDigest.sendNow' }))
    expect(await screen.findByText('notify.outcomeUnknown')).toBeInTheDocument()
  })
})
