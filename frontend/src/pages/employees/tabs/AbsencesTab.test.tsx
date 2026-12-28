/**
 * AbsencesTab — the record-side register on the employee file.
 *
 * Behaviours pinned here:
 *   1. Episodes come from the episodes query (grouped day runs).
 *   2. Removing an episode confirms, DELETEs its day range, and refreshes.
 *   3. Without leaves.edit the remove affordance is hidden.
 *   4. An employee with no absences gets the empty state.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { listEmployeeAbsenceEpisodes, deleteEmployeeAbsenceRange, hasCapability } = vi.hoisted(() => ({
  listEmployeeAbsenceEpisodes: vi.fn(),
  deleteEmployeeAbsenceRange: vi.fn(),
  hasCapability: vi.fn<(cap: string) => boolean>(),
}))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: { ...real.api, listEmployeeAbsenceEpisodes, deleteEmployeeAbsenceRange },
  }
})

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: new Set<string>(), isLoading: false, has: hasCapability }),
}))

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { ApiError } from '@/lib/api'
import { AbsencesTab } from './AbsencesTab'

const RECORD = {
  employee_id: 'G1001',
  employee_name_en: 'John Doe',
  employee_name_ar: null,
  duty_post: null,
  duty_unit: null,
  episodes: [
    { start_date: '2026-07-09', end_date: '2026-07-10', days: 2, notes: 'no call' },
    { start_date: '2026-07-12', end_date: '2026-07-12', days: 1, notes: null },
  ],
}

function renderTab(client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })) {
  const rendered = render(
    <QueryClientProvider client={client}>
      <AbsencesTab employeeId="G1001" />
    </QueryClientProvider>,
  )
  return { ...rendered, client }
}

beforeEach(() => {
  vi.clearAllMocks()
  hasCapability.mockReturnValue(true)
  listEmployeeAbsenceEpisodes.mockReset().mockResolvedValue(RECORD)
})

describe('AbsencesTab', () => {
  it.each(['settled', 'pending'])('ignores a previous visit’s %s episodes after scope loss', async (state) => {
    let finish!: (value: typeof RECORD) => void
    const old = new Promise<typeof RECORD>((resolve) => { finish = resolve })
    listEmployeeAbsenceEpisodes.mockReturnValueOnce(old)
      .mockRejectedValue(new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', 'Outside scope.'))
    const first = renderTab()
    if (state === 'settled') {
      finish(RECORD)
      await screen.findByText('no call')
    }
    first.unmount()
    renderTab(first.client)
    expect(screen.queryByText('no call')).not.toBeInTheDocument()
    await act(async () => finish(RECORD))
    expect(listEmployeeAbsenceEpisodes).toHaveBeenCalledTimes(2)
    expect(await screen.findByText(/outside your scope/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    expect(screen.queryByText('no call')).not.toBeInTheDocument()
  })

  it('withdraws the delete confirmation during a refetch and evicts denied episodes', async () => {
    let deny!: (reason: unknown) => void
    listEmployeeAbsenceEpisodes.mockResolvedValueOnce(RECORD)
      .mockReturnValueOnce(new Promise((_, reject) => { deny = reject }))
    const { client } = renderTab()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Delete' }))[0])
    await screen.findByRole('dialog')
    const refresh = client.refetchQueries({ queryKey: ['employee-absence-episodes'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.queryByText('no call')).toBeNull()
    await act(async () => {
      deny(new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', 'Outside scope.'))
      await refresh
    })
    expect(await screen.findByText(/outside your scope/)).toBeVisible()
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['employee-absence-episodes'] }))).not.toContain('no call')
  })

  it('keeps a confirmation through refresh but discards the episodes on a refused delete', async () => {
    let finish!: (value: typeof RECORD) => void
    listEmployeeAbsenceEpisodes.mockResolvedValueOnce(RECORD)
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      .mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
    deleteEmployeeAbsenceRange.mockRejectedValueOnce(new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', 'Denied'))
    const { client } = renderTab()
    await userEvent.click((await screen.findAllByRole('button', { name: 'Delete' }))[0])
    await screen.findByRole('dialog')
    const refresh = client.refetchQueries({ queryKey: ['employee-absence-episodes'] })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await act(async () => {
      finish({ ...RECORD, episodes: RECORD.episodes.map((episode) => ({ ...episode, notes: 'Updated note' })) })
      await refresh
    })
    const dialog = await screen.findByRole('dialog')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(JSON.stringify(client.getQueriesData({ queryKey: ['employee-absence-episodes'] }))).not.toContain('no call')
  })

  it('lists the episode runs with start, end, total, and notes', async () => {
    renderTab()
    expect(await screen.findByText('Jul 9, 2026')).toBeInTheDocument()
    // The one-day run shows Jul 12 twice: start and end of the same row.
    expect(screen.getAllByText('Jul 12, 2026')).toHaveLength(2)
    expect(screen.getByText('no call')).toBeInTheDocument()
    expect(listEmployeeAbsenceEpisodes).toHaveBeenCalledWith('G1001', expect.any(AbortSignal))
  })

  it('confirms and deletes an episode by day range', async () => {
    deleteEmployeeAbsenceRange.mockResolvedValue(undefined)
    const { client } = renderTab()
    client.setQueryData(['absence-register'], { rows: [{ employee_id: 'G1001' }] })
    const user = userEvent.setup()

    await screen.findByText('Jul 9, 2026')
    const rows = screen.getAllByRole('button', { name: 'Delete' })
    await user.click(rows[0])
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText(/Remove the absence from Jul 9, 2026 to Jul 10, 2026/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() =>
      expect(deleteEmployeeAbsenceRange).toHaveBeenCalledWith('G1001', '2026-07-09', '2026-07-10'),
    )
    expect(client.getQueryState(['absence-register'])?.isInvalidated).toBe(true)
  })

  it('hides the remove affordance without leaves.edit', async () => {
    hasCapability.mockImplementation((cap) => cap !== 'leaves.edit')
    renderTab()
    expect(await screen.findByText('Jul 9, 2026')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
  })

  it('says the absences are not available instead of claiming there are none', async () => {
    listEmployeeAbsenceEpisodes.mockRejectedValue(new ApiError(403, 'ABSENCE_OUTSIDE_SCOPE', 'Outside scope.'))
    renderTab()
    expect(await screen.findByText('This employee is outside your scope. Ask an administrator to add them to it.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
    expect(screen.queryByText('No absences recorded yet.')).not.toBeInTheDocument()
  })

  it('renders the empty state when nothing is recorded', async () => {
    listEmployeeAbsenceEpisodes.mockResolvedValue({ ...RECORD, episodes: [] })
    renderTab()
    expect(
      await screen.findByText('No absences recorded yet.'),
    ).toBeInTheDocument()
  })
})
