import { render, screen } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import type { MessageItem } from './MessagesTab'
const BADGE_LABELS: Record<string, string> = {
  'employee.messages.delivered': 'Delivered',
  'employee.messages.failed': 'Failed',
  'employee.messages.sending': 'Sending…',
  'employee.messages.sent': 'Sent',
}
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => BADGE_LABELS[k] ?? k, i18n: { language: 'en' } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => false }) }))
import { MessagesTab } from './MessagesTab'

function msg(overrides: Partial<MessageItem>): MessageItem {
  return {
    id: 1,
    phone: '+971500000000',
    status: 'sent',
    body: 'x',
    error: null,
    created_at: new Date().toISOString(),
    delivery_state: null,
    ...overrides,
  }
}

const base: MessageItem = {
  id: 1,
  phone: '+971500000000',
  status: 'sent',
  body: null,
  error: null,
  created_at: '2026-07-06T10:00:00Z',
  delivery_state: null,
}

describe('MessagesTab', () => {
  it('renders a sent message with its body', () => {
    render(<MessagesTab messages={[{ ...base, body: 'عزيزي محمد', status: 'sent', error: null }]} />)
    expect(screen.getByText('عزيزي محمد')).toBeInTheDocument()
  })
  it('renders a failed message with its error', () => {
    render(<MessagesTab messages={[{ ...base, body: 'x', status: 'failed', error: 'No valid phone number' }]} />)
    expect(screen.getByText(/No valid phone number/)).toBeInTheDocument()
  })
  it('shows empty state', () => {
    render(<MessagesTab messages={[]} />)
    expect(screen.getByText('employee.messages.empty')).toBeInTheDocument()
  })

  it('shows a Delivered badge when the gateway confirms delivery', () => {
    render(<MessagesTab messages={[msg({ delivery_state: 'Delivered' })]} />)
    expect(screen.getByText('Delivered')).toBeInTheDocument()
  })

  it('shows a Failed badge when status=sent but delivery_state=Failed', () => {
    render(<MessagesTab messages={[msg({ id: 2, delivery_state: 'Failed', error: 'RESULT_ERROR_GENERIC_FAILURE' })]} />)
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText(/GENERIC_FAILURE/)).toBeInTheDocument()
  })

  it('does not call a message sent before the gateway accepts it', () => {
    render(<MessagesTab messages={[msg({ id: 3, status: 'queued' })]} />)
    expect(screen.getByText('Sending…')).toBeInTheDocument()
    expect(screen.queryByText('Sent')).not.toBeInTheDocument()
  })
})
