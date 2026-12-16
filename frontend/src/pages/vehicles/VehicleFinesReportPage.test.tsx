import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, type VehicleFineRead, type VehicleSiteRead } from '@/lib/api'
import { VehicleFinesPage } from './VehicleFinesPage'

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: {
      ...real.api,
      listVehicleFines: vi.fn().mockResolvedValue([]),
      listVehicleSites: vi.fn().mockResolvedValue([
        { id: 7, name_en: 'North', name_ar: 'الشمال', active: true },
      ]),
    },
  }
})
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => false }) }))

import { VehicleFinesReportPage } from './VehicleFinesReportPage'

const fine: VehicleFineRead = {
  id: 5, vehicle_id: 2, vehicle_site_id: 7, vehicle_plate_label: '14 / 58216',
  vehicle_type_en: 'Bus', vehicle_type_ar: 'حافلة', date: '2026-09-02', time: null,
  amount_fils: 12000, amount_after_discount_fils: null, black_points: 0,
  employee_id: 'G123', employee_name_en: 'Test Driver', employee_name_ar: 'سائق',
  source: 'manual', evg_ticket_no: null, location: null, description: null, fine_type: null,
  payment_status: 'paid', archived_at: '2026-09-03', created_at: '2026-09-02', version: '1',
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}{location.search}</output>
}

function setup(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/vehicles/fines" element={<><VehicleFinesPage /><LocationProbe /></>} />
          <Route
            path="/vehicles/fines-report"
            element={<><VehicleFinesReportPage /><LocationProbe /></>}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { ...view, client }
}

describe('VehicleFinesReportPage URL filters', () => {
  it('carries only the site and dates to the report and restores the original register after filter edits', async () => {
    const user = userEvent.setup()
    const entry = '/vehicles/fines?scope=archive&status=paid&q=bus&site_id=7&date_from=2026-09-01'
    setup(entry)
    const report = screen.getByRole('link', { name: 'vehicles.finesReport' })
    expect(report).toHaveAccessibleDescription('vehicles.fines.reportScope')
    await user.click(report)
    expect(screen.getByTestId('location').textContent).toBe('/vehicles/fines-report?site_id=7&date_from=2026-09-01')
    fireEvent.change(screen.getByLabelText('vehicles.toDate'), { target: { value: '2026-09-30' } })
    await waitFor(() => expect(api.listVehicleFines).toHaveBeenCalledWith({
      site_id: 7, date_from: '2026-09-01', date_to: '2026-09-30',
    }))
    await user.click(screen.getByRole('link', { name: 'vehicles.fines.backToFines' }))
    expect(screen.getByTestId('location').textContent).toBe(entry)
  })

  it('waits for both sources, then prints one anonymous copy through the browser', async () => {
    const user = userEvent.setup()
    const print = vi.spyOn(window, 'print').mockImplementation(() => {})
    let resolveSites!: (sites: VehicleSiteRead[]) => void
    let resolveFines!: (fines: VehicleFineRead[]) => void
    vi.mocked(api.listVehicleSites).mockReturnValueOnce(new Promise((resolve) => { resolveSites = resolve }))
    vi.mocked(api.listVehicleFines).mockReturnValueOnce(new Promise((resolve) => { resolveFines = resolve }))
    setup('/vehicles/fines-report?site_id=7')
    const button = screen.getByRole('button', { name: 'vehicles.fines.printReport' })
    expect(button).toBeDisabled()
    expect(screen.queryByText('VF-R')).not.toBeInTheDocument()
    resolveSites([{ id: 7, name_en: 'North', name_ar: 'الشمال', active: true, vehicle_count: 1 }])
    await screen.findByRole('option', { name: 'North' })
    expect(button).toBeDisabled()
    await user.click(button)
    expect(print).not.toHaveBeenCalled()
    resolveFines([fine])
    await waitFor(() => expect(button).toBeEnabled())
    expect(screen.queryByText(/Test Driver|سائق|G123/)).not.toBeInTheDocument()
    await user.click(button)
    expect(print).toHaveBeenCalledOnce()
  })

  it.each(['site_id=oops', 'site_id=99', 'site_id=7&site_id=8', 'date_from=2026-02-30', 'date_from=2026-09-03&date_to=2026-09-01'])(
    'does not fall back to a wider report for %s', async (query) => {
      setup(`/vehicles/fines-report?${query}`)
      await screen.findByRole('alert')
      expect(screen.getByRole('button', { name: 'vehicles.fines.printReport' })).toBeDisabled()
      expect(screen.queryByText('VF-R')).not.toBeInTheDocument()
      expect(api.listVehicleFines).not.toHaveBeenCalled()
    },
  )

  it.each(['site_id=7', 'date_from=2026-09-03'])('withholds out-of-scope rows for %s until retry succeeds', async (query) => {
    vi.mocked(api.listVehicleFines).mockResolvedValueOnce([{ ...fine, vehicle_site_id: 9 }])
      .mockResolvedValueOnce([{ ...fine, date: '2026-09-03' }])
    setup(`/vehicles/fines-report?${query}`)
    await screen.findByText('vehicles.fines.reportMismatch')
    const button = screen.getByRole('button', { name: 'vehicles.fines.printReport' })
    expect(button).toBeDisabled()
    expect(screen.queryByText('VF-R')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'common.retry' }))
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('keeps the current sheet visible but blocks printing during a background refresh', async () => {
    vi.mocked(api.listVehicleFines).mockResolvedValueOnce([fine])
    const { client } = setup('/vehicles/fines-report?site_id=7')
    const button = screen.getByRole('button', { name: 'vehicles.fines.printReport' })
    await waitFor(() => expect(button).toBeEnabled())
    const sheet = screen.getByText('VF-R')
    let finish!: (rows: VehicleFineRead[]) => void
    vi.mocked(api.listVehicleFines).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    void client.invalidateQueries({ queryKey: ['vehicle-fines'] })
    await waitFor(() => expect(button).toBeDisabled())
    expect(sheet).toBeInTheDocument()
    finish([fine])
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('does not offer a printable sheet when sites fail', async () => {
    vi.mocked(api.listVehicleSites).mockRejectedValueOnce(new Error('503'))
    setup('/vehicles/fines-report')
    await screen.findByText('common.loadError')
    expect(screen.getByRole('button', { name: 'vehicles.fines.printReport' })).toBeDisabled()
    expect(screen.queryByText('VF-R')).not.toBeInTheDocument()
  })

  it('writes changed filters to the URL and restores them when loaded directly', async () => {
    const user = userEvent.setup()
    const { unmount } = setup('/vehicles/fines-report')
    await screen.findByRole('option', { name: 'North' })
    await user.selectOptions(screen.getByLabelText('vehicles.site'), '7')
    await user.type(screen.getByLabelText('vehicles.fromDate'), '2026-09-01')

    await waitFor(() => {
      expect(screen.getByTestId('location')).toHaveTextContent('site_id=7')
      expect(screen.getByTestId('location')).toHaveTextContent('date_from=2026-09-01')
    })
    unmount()
    setup('/vehicles/fines-report?site_id=7&date_from=2026-09-01')
    await screen.findByRole('option', { name: 'North' })
    expect(screen.getByLabelText('vehicles.site')).toHaveValue('7')
    expect(screen.getByLabelText('vehicles.fromDate')).toHaveValue('2026-09-01')
  })
})
