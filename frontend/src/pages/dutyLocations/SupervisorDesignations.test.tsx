/**
 * SupervisorDesignations component tests — list, add, and remove flows.
 *
 * Covers:
 *  - List: renders the unit's configured designations
 *  - Empty: shows the empty string when none exist
 *  - Add flow: filling in a designation and clicking Add → addDutySupervisor called
 *  - Remove flow: clicking Remove → deleteDutySupervisor called
 */
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { vi, describe, it, expect, beforeEach } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'ar' } }),
}))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ApiError: (await importOriginal<{ ApiError: typeof ApiError }>()).ApiError,
  api: {
    listDutySupervisors: vi.fn(),
    addDutySupervisor: vi.fn(),
    deleteDutySupervisor: vi.fn(),
  },
  apiErrorMessage: (e: unknown) => String(e),
}))

import { api, ApiError } from '@/lib/api'
import { SupervisorDesignations } from './SupervisorDesignations'

const DESIGNATION_ROW = {
  id: 1,
  site: 'al_wathba_1' as const, duty_unit: 'السرية الأولى',
  recipient_duty_post: 'مسؤول سرية',
  created_at: null,
}

function renderSection(qc = new QueryClient({ defaultOptions: { queries: { retry: 1, staleTime: 60_000 } } })) {
  const view = render(
    <QueryClientProvider client={qc}>
      <SupervisorDesignations site="al_wathba_1" unit="السرية الأولى" posts={['مسؤول سرية', 'جندي']} />
    </QueryClientProvider>,
  )
  return { ...view, qc }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listDutySupervisors).mockResolvedValue([DESIGNATION_ROW])
})

describe('SupervisorDesignations', () => {
  it('lists the unit\'s configured designations, not those of its namesake at the other site', async () => {
    vi.mocked(api.listDutySupervisors).mockResolvedValue([
      DESIGNATION_ROW, { ...DESIGNATION_ROW, id: 2, site: 'al_wathba_2', recipient_duty_post: 'وكيل سرية' },
    ])
    renderSection()
    expect(await screen.findByText('مسؤول سرية')).toBeInTheDocument()
    expect(screen.queryByText('وكيل سرية')).not.toBeInTheDocument()
  })

  it('keeps typed text with its own site, and never offers it to the other', async () => {
    const { rerender, qc } = renderSection()
    const at = (site: 'al_wathba_1' | 'al_wathba_2') => rerender(
      <QueryClientProvider client={qc}><SupervisorDesignations site={site} unit="السرية الأولى" posts={[]} /></QueryClientProvider>,
    )
    fireEvent.change(await screen.findByRole('combobox'), { target: { value: 'Gate' } })
    at('al_wathba_2')
    expect(screen.getByRole('combobox')).toHaveValue('')
    at('al_wathba_1')
    expect(screen.getByRole('combobox')).toHaveValue('Gate')
  })

  it('retries a transient gateway failure only once and offers manual recovery', async () => {
    const unavailable = new ApiError(503, 'HTTP_503', 'Unavailable')
    const load = vi.mocked(api.listDutySupervisors)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
    renderSection()
    expect(await screen.findByRole('alert')).toHaveTextContent('dutySupervisors.loadError')
    expect(load).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('dutySupervisors.empty')).not.toBeInTheDocument()
    expect(screen.queryByText('dutySupervisors.add')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('common.retry'))
    expect(await screen.findByText('مسؤول سرية')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not retry a server validation failure or mask it as an empty list', async () => {
    vi.mocked(api.listDutySupervisors).mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'Failed'))
    renderSection()
    await screen.findByRole('alert')
    expect(api.listDutySupervisors).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('dutySupervisors.empty')).not.toBeInTheDocument()
  })

  it('hides cached designations when access is revoked', async () => {
    vi.mocked(api.listDutySupervisors)
      .mockResolvedValueOnce([DESIGNATION_ROW])
      .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'Denied'))
    vi.mocked(api.deleteDutySupervisor).mockResolvedValue(undefined)
    const { qc } = renderSection()
    fireEvent.click(await screen.findByText('dutySupervisors.remove'))
    await waitFor(() => expect(screen.queryByText('dutySupervisors.title')).not.toBeInTheDocument())
    expect(api.listDutySupervisors).toHaveBeenCalledTimes(2)
    expect(api.deleteDutySupervisor).toHaveBeenCalledTimes(1)
    expect(qc.getQueryData(['duty-supervisors'])).toBeUndefined()
    await qc.refetchQueries({ queryKey: ['duty-supervisors'] })
    expect(api.listDutySupervisors).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('مسؤول سرية')).not.toBeInTheDocument()
  })

  it('fetches fresh data as soon as the capability gate reopens after a denied read', async () => {
    const load = vi.mocked(api.listDutySupervisors)
      .mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'Denied'))
    const { qc, unmount } = renderSection()
    await waitFor(() => expect(screen.queryByText('dutySupervisors.title')).not.toBeInTheDocument())
    unmount()
    renderSection(qc)
    expect(await screen.findByText('مسؤول سرية')).toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('offers Retry after a denied write, restored access and a failed reload', async () => {
    vi.mocked(api.deleteDutySupervisor).mockRejectedValueOnce(new ApiError(403, 'FORBIDDEN', 'Denied'))
    const { qc, unmount } = renderSection()
    fireEvent.click(await screen.findByText('dutySupervisors.remove'))
    await waitFor(() => expect(screen.queryByText('dutySupervisors.title')).not.toBeInTheDocument())
    unmount()
    vi.mocked(api.listDutySupervisors)
      .mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'Failed'))
      .mockResolvedValueOnce([{ ...DESIGNATION_ROW, recipient_duty_post: 'جندي' }])
    renderSection(qc)
    expect(await screen.findByRole('alert')).toHaveTextContent('dutySupervisors.loadError')
    expect(screen.queryByText('مسؤول سرية')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('common.retry'))
    expect(await screen.findByText('جندي')).toBeInTheDocument()
    expect(api.deleteDutySupervisor).toHaveBeenCalledTimes(1)
  })

  it.each(['add', 'remove'])('clears cached settings after a denied %s without replaying it', async (action) => {
    const { qc } = renderSection()
    qc.setQueryData(['my-capabilities'], ['settings.edit'])
    qc.setQueryData(['auth-me'], { id: 1 })
    await screen.findByText('مسؤول سرية')
    if (action === 'add') {
      vi.mocked(api.addDutySupervisor).mockRejectedValueOnce(new ApiError(401, 'HTTP_401', 'Denied'))
      fireEvent.change(screen.getByPlaceholderText('dutySupervisors.designation'), { target: { value: 'جندي' } })
    } else {
      vi.mocked(api.deleteDutySupervisor).mockRejectedValueOnce(new ApiError(403, 'HTTP_403', 'Denied'))
    }
    fireEvent.click(screen.getByText(`dutySupervisors.${action}`))
    await waitFor(() => expect(screen.queryByText('dutySupervisors.title')).not.toBeInTheDocument())
    expect(qc.getQueryData(['duty-supervisors'])).toBeUndefined()
    expect(qc.getQueryState(['my-capabilities'])?.isInvalidated).toBe(true)
    expect(qc.getQueryState(['auth-me'])?.isInvalidated).toBe(action === 'add')
    expect(action === 'add' ? api.addDutySupervisor : api.deleteDutySupervisor).toHaveBeenCalledTimes(1)
  })

  it('aborts the underlying read when the editor unmounts', async () => {
    vi.mocked(api.listDutySupervisors).mockImplementationOnce(() => new Promise(() => {}))
    const view = renderSection()
    await waitFor(() => expect(api.listDutySupervisors).toHaveBeenCalledTimes(1))
    const signal = vi.mocked(api.listDutySupervisors).mock.calls[0][0]
    view.unmount()
    await waitFor(() => expect(signal?.aborted).toBe(true))
  })

  it('shows the empty state when no designations exist', async () => {
    vi.mocked(api.listDutySupervisors).mockResolvedValue([])
    renderSection()
    expect(await screen.findByText('dutySupervisors.empty')).toBeInTheDocument()
  })

  it('calls addDutySupervisor with unit + post when Add is clicked', async () => {
    vi.mocked(api.addDutySupervisor).mockResolvedValue({
      id: 2,
      site: 'al_wathba_1', duty_unit: 'السرية الأولى',
      recipient_duty_post: 'جندي',
      created_at: '2026-07-13T00:00:00',
    })

    renderSection()

    // Wait for list to load
    await screen.findByText('مسؤول سرية')

    // Fill in the designation input
    const input = screen.getByPlaceholderText('dutySupervisors.designation')
    fireEvent.change(input, { target: { value: 'جندي' } })

    // Click Add
    fireEvent.click(screen.getByText('dutySupervisors.add'))

    await waitFor(() =>
      expect(api.addDutySupervisor).toHaveBeenCalledWith(
        expect.objectContaining({ site: 'al_wathba_1', duty_unit: 'السرية الأولى', recipient_duty_post: 'جندي' }),
      ),
    )

    // After success the component clears the input (setDesignation(''))
    await waitFor(() => expect(input).toHaveValue(''))
  })

  it('calls deleteDutySupervisor when Remove is clicked', async () => {
    // First render shows the row; after deletion the refetch returns empty list
    vi.mocked(api.listDutySupervisors)
      .mockResolvedValueOnce([DESIGNATION_ROW])
      .mockResolvedValue([])
    vi.mocked(api.deleteDutySupervisor).mockResolvedValue(undefined)

    renderSection()

    fireEvent.click(await screen.findByText('dutySupervisors.remove'))

    await waitFor(() =>
      expect(api.deleteDutySupervisor).toHaveBeenCalledWith(1),
    )

    // After invalidation/refetch the empty-state text must appear
    await waitFor(() =>
      expect(screen.getByText('dutySupervisors.empty')).toBeInTheDocument(),
    )
  })
})
