import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api, ApiError } from '@/lib/api'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import i18n from '@/lib/i18n'

import { ScanBackPage } from './ScanBackPage'

const books = [
  { id: 1, ref_number: 'GS-0410', subject: 'Acknowledgment Form',
    created_at: daysAgo(40), approval_state: 'awaiting_scan' },
  { id: 2, ref_number: 'NAT-0642', subject: 'Warning Form',
    created_at: daysAgo(8), approval_state: 'awaiting_scan' },
]

function daysAgo(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return d.toISOString().slice(0, 19).replace('T', ' ')
}

const grantedCapabilities: Record<string, true> = {
  'books.view': true,
  'books.edit': true,
}

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (capability: string) => grantedCapabilities[capability] === true,
    isLoading: false,
  }),
}))
vi.mock('@/lib/api', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  api: { listAwaitingScanBooks: vi.fn(async () => books), addBookAttachment: vi.fn() },
  apiErrorMessage: (e: unknown) => String(e),
}))

function renderPage(): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter><ScanBackPage /></MemoryRouter>
    </QueryClientProvider>,
  )
  return qc
}

describe('ScanBackPage', () => {
  beforeEach(async () => { await i18n.changeLanguage('en') })

  it('retries an initial 503 instead of reporting an empty queue', async () => {
    vi.mocked(api.listAwaitingScanBooks).mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Offline'))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('scanBack.loadError'))
    expect(screen.queryByText(i18n.t('scanBack.empty'))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    expect(await screen.findByText('GS-0410')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([503, 403])('only shows stale records on a temporary failure (%s)', async status => {
    const client = renderPage()
    await screen.findByText('GS-0410')
    vi.mocked(api.listAwaitingScanBooks).mockRejectedValueOnce(new ApiError(status, 'FAILED', 'Failed'))
    await act(async () => { await client.invalidateQueries({ queryKey: ['books'] }) })
    await screen.findByRole('alert')
    if (status === 503) {
      expect(screen.getByText('GS-0410')).toBeInTheDocument()
      expect(screen.getByRole('alert')).toHaveTextContent(i18n.t('scanBack.refreshError'))
      for (const button of screen.getAllByRole('button', { name: i18n.t('scanBack.drop') })) expect(button).toBeDisabled()
    } else {
      expect(screen.queryByText('GS-0410')).toBeNull()
    }
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('GS-0410')).toBeInTheDocument()
  })

  it('reverses age groups as well as individual rows when sorting', async () => {
    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('scanBack.sort.oldest') }))
    expect(screen.getAllByRole('article')[0]).toHaveTextContent('NAT-0642')
  })

  it('lists stranded records grouped by age', async () => {
    renderPage()
    expect(await screen.findByText('GS-0410')).toBeInTheDocument()
    expect(screen.getByText('NAT-0642')).toBeInTheDocument()
    expect(screen.getByText(/Over a month/i)).toBeInTheDocument()
    expect(screen.getByText(/This month/i)).toBeInTheDocument()
  })

  it('renders the Arabic heading under lng=ar', async () => {
    // An English-only assertion cannot catch an AR leak when the EN label
    // equals the key — that is how the leave-type leak shipped green (c0db9fb).
    await i18n.changeLanguage('ar')
    renderPage()
    expect(await screen.findByText('النسخ الموقّعة')).toBeInTheDocument()
    // Data-dependent (post-fetch) text needs its own async wait: the title
    // above renders unconditionally before the query settles, so its
    // findByText resolves on the initial synchronous check and does not
    // block until the group heading (which needs `books` loaded) exists.
    // The heading also interpolates `· {count}` as a sibling text node, so
    // (like the English `/Over a month/i` assertion above) this needs a
    // substring/regex matcher, not an exact-string one.
    expect(await screen.findByText(/أكثر من شهر/)).toBeInTheDocument()
  })
})
