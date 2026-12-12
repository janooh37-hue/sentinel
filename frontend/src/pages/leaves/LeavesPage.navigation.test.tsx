import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type * as ApiModule from '@/lib/api'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { LeavesPage } from './LeavesPage'

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listLeaves: vi.fn().mockResolvedValue({ items: [], total: 0 }),
      getLeave: vi.fn().mockResolvedValue({
        id: 7, employee_id: 'G7', employee_name: 'Test Employee', leave_type: 'Annual Leave',
        start_date: '2026-09-01', end_date: '2026-09-02', status: 'Pending', days: 2,
      }),
      leaveBalance: vi.fn().mockResolvedValue([]),
    },
  }
})

const caps = vi.hoisted((): { has: (capability: string) => boolean } => ({ has: () => true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set(['leaves.create', 'leaves.view']), isLoading: false, has: (capability: string) => caps.has(capability) }),
}))
vi.mock('@/components/notify/SendButton', () => ({ SendButton: () => null }))
vi.mock('@/components/notify/NotifyEmployeeToggle', () => ({ NotifyEmployeeToggle: () => null }))
vi.mock('./NationalServiceDialog', () => ({
  NationalServiceDialog: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? <div role="dialog" aria-label="National Service"><button onClick={onClose}>Close service</button></div> : null,
}))
vi.mock('./report/LeavesReport', () => ({ LeavesReport: () => null }))
vi.mock('@/components/templates/ServiceNotificationTab', () => ({
  ServiceNotificationTab: ({ service }: { service: string }) =>
    <div data-testid="notification-templates" data-service={service} />,
}))
vi.mock('@/components/templates/ServiceDraftTab', () => ({
  ServiceDraftTab: ({ service }: { service: string }) => <div data-testid="draft-templates" data-service={service} />,
}))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  const navigate = useNavigate()
  return <><output data-testid="location">{location.pathname}{location.search}</output><button onClick={() => navigate(-1)}>Back</button></>
}

function renderLeaves(initialEntry: string): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <Routes><Route path="/leaves" element={<LeavesPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  caps.has = () => true
})

describe('Leaves URL state', () => {
  it('opens the National Service dialog from action and closes without leaving Leaves', async () => {
    renderLeaves('/leaves?action=ns-new')
    expect(await screen.findByRole('dialog', { name: 'National Service' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Close service' }))
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/leaves$/))
  })

  it('only shows a filtered empty result after a successful retry', async () => {
    vi.mocked(api.listLeaves).mockRejectedValueOnce(new Error('offline'))
    renderLeaves('/leaves?status=Approved&q=care')
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByText('No leaves match these filters.')).toBeNull()
    expect(screen.queryByText('0 / 0')).toBeNull()
    fireEvent.click(retry)
    expect(await screen.findByText('No leaves match these filters.')).toBeVisible()
    expect(api.listLeaves).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'Approved', q: 'care' }))
  })

  it('keeps the requested filters when loaded from a URL', async () => {
    renderLeaves('/leaves?status=Approved&q=care')
    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledWith(expect.objectContaining({ status: 'Approved', q: 'care' })))
  })

  it.each([
    ['on=2026-10-23', { on_date: '2026-10-23' }],
    ['end_from=2026-10-23&end_to=2026-10-30', { end_from: '2026-10-23', end_to: '2026-10-30' }],
  ])('passes the dashboard %s filter to the mobile list API', async (search, expected) => {
    renderLeaves(`/leaves?status=Approved&${search}`)
    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledWith(expect.objectContaining({ status: 'Approved', ...expected })))
  })

  it('keeps the exact overlap scope on subsequent mobile result pages', async () => {
    vi.mocked(api.listLeaves).mockResolvedValueOnce({ items: [{ id: 1, employee_id: 'G1', start_date: '2026-10-01', end_date: '2026-10-23', leave_type: 'Annual Leave', status: 'Approved', days: 23 }], total: 2 } as never)
    renderLeaves('/leaves?status=Approved&on=2026-10-23')
    await waitFor(() => expect(api.listLeaves).toHaveBeenCalledWith(expect.objectContaining({ status: 'Approved', on_date: '2026-10-23', offset: 1 })))
  })

  it('keeps the requested tab when loaded from a URL', () => {
    renderLeaves('/leaves?tab=balance')
    expect(screen.getByRole('tab', { name: /balance/i })).toHaveAttribute('aria-selected', 'true')
  })

  it('opens the Notification editor and preserves existing filters in the URL', () => {
    renderLeaves('/leaves?tab=balance&q=care')
    fireEvent.click(screen.getByRole('tab', { name: 'Notification' }))
    expect(screen.getByRole('tab', { name: 'Notification' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('notification-templates')).toHaveAttribute('data-service', 'leaves')
    expect(screen.getByTestId('location')).toHaveTextContent('/leaves?tab=notification&q=care')
  })

  it('opens the Email draft editor from a shared URL', () => {
    renderLeaves('/leaves?tab=email-draft')
    expect(screen.getByRole('tab', { name: 'Email draft' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('draft-templates')).toHaveAttribute('data-service', 'leaves')
  })

  it('has no template tabs without messages.templates, even from a shared URL', () => {
    caps.has = (capability) => capability !== 'messages.templates'
    renderLeaves('/leaves?tab=email-draft')
    expect(screen.queryByRole('tab', { name: 'Notification' })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Email draft' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('draft-templates')).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /records/i })).toHaveAttribute('aria-selected', 'true')
  })
})
