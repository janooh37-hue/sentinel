import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { ApiError, getNotifyStatus, sendNotify } from '../../lib/api'
import { SENDING_POLL_MS } from '../../lib/smsDelivery'
import { SendButton } from './SendButton'

vi.mock('../../lib/api', async (original) => ({
  ApiError: (await original<typeof import('../../lib/api')>()).ApiError,
  getNotifyStatus: vi.fn(),
  sendNotify: vi.fn(),
}))
vi.mock('../../lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

const status = vi.mocked(getNotifyStatus)
const answer = (last: object) =>
  ({ enabled: true, last: { delivery_state: null, ...last } }) as Awaited<ReturnType<typeof getNotifyStatus>>
const queued = answer({ channel: 'whatsapp', status: 'queued' })
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

describe('SendButton', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    status.mockReset()
  })

  it('confirms WhatsApp only once the gateway has accepted the message', async () => {
    status
      .mockResolvedValueOnce(queued)
      .mockRejectedValueOnce(new Error('offline')) // one lost answer must not stop it
      .mockResolvedValueOnce(answer({ channel: null, status: 'queued' }))
      .mockResolvedValue(answer({ channel: 'whatsapp', status: 'sent' }))
    render(<SendButton eventType="leave_approved" recordId={1} />)
    for (let poll = 0; poll < 3; poll += 1) {
      await wait(poll && SENDING_POLL_MS)
      expect(screen.getByRole('status')).toHaveTextContent('notify.sending')
      expect(screen.queryByText(/✓/)).not.toBeInTheDocument()
    }
    await wait(SENDING_POLL_MS)
    expect(screen.getByLabelText(/whatsapp/i)).toHaveTextContent('✓')
    expect(screen.getByRole('status')).not.toHaveTextContent('notify.sending')
    await wait(SENDING_POLL_MS * 5)
    expect(status).toHaveBeenCalledTimes(4) // settled: no more requests
  })

  it('says so when the message could not be sent', async () => {
    status
      .mockResolvedValueOnce(queued)
      .mockResolvedValue(answer({ channel: 'sms', status: 'failed', error: 'timed out' }))
    render(<SendButton eventType="leave_approved" recordId={1} />)
    await wait(0)
    await wait(SENDING_POLL_MS)
    expect(screen.getByRole('status')).toHaveTextContent('notify.failed')
  })

  it('stops asking once the record is closed to this user', async () => {
    status.mockResolvedValueOnce(queued).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'no'))
    render(<SendButton eventType="leave_approved" recordId={1} />)
    await wait(0)
    await wait(SENDING_POLL_MS * 5)
    expect(status).toHaveBeenCalledTimes(2)
  })

  it('warns that an interrupted message may have arrived before repeating it', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    status.mockResolvedValue(
      answer({ channel: 'whatsapp', status: 'failed', error: 'Interrupted while sending; outcome unknown' }),
    )
    render(<SendButton eventType="leave_approved" recordId={1} />)
    await wait(0)
    expect(screen.getByRole('status')).toHaveTextContent('notify.outcomeUnknown')
    fireEvent.click(screen.getByRole('button'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('notify.outcomeUnknown'))
    expect(sendNotify).not.toHaveBeenCalled()
    confirm.mockRestore()
  })

  it('asks before a repeat when the answer to a send was lost', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    status.mockResolvedValue({ enabled: true, last: null })
    vi.mocked(sendNotify).mockClear()
    vi.mocked(sendNotify).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<SendButton eventType="leave_approved" recordId={1} />)
    await wait(0)
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(screen.getByRole('status')).toHaveTextContent('notify.outcomeUnknown')
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('notify.outcomeUnknown'))
    expect(sendNotify).toHaveBeenCalledTimes(1)
    vi.mocked(sendNotify).mockClear()
    confirm.mockRestore()
  })

  it('keeps a manual send with an unknown outcome, so the next press asks first', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    status.mockResolvedValue({ enabled: true, last: null })
    vi.mocked(sendNotify).mockResolvedValue({
      status: 'failed',
      channel: null,
      fell_back: false,
      message_id: null,
      error: 'Interrupted while sending; outcome unknown',
    })
    render(<SendButton eventType="leave_approved" recordId={1} />)
    await wait(0)
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(screen.getByRole('status')).toHaveTextContent('notify.outcomeUnknown')
    await act(async () => { fireEvent.click(screen.getByRole('button')) })
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('notify.outcomeUnknown'))
    expect(sendNotify).toHaveBeenCalledTimes(1)
    confirm.mockRestore()
  })
})
