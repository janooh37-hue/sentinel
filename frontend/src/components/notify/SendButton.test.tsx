import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { getNotifyStatus } from '../../lib/api'
import { SENDING_POLL_MS } from '../../lib/smsDelivery'
import { SendButton } from './SendButton'

vi.mock('../../lib/api', () => ({ getNotifyStatus: vi.fn(), sendNotify: vi.fn() }))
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
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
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
    expect(screen.getByRole('alert')).toHaveTextContent('notify.failed')
  })
})
