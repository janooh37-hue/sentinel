import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { copyTable } from '@/lib/copyTable'
import { api } from '@/lib/api'
import type { VehicleListItem, VehicleSiteRead, VehiclesSummary } from '@/lib/api'
import i18n from '@/lib/i18n'

import { buildVehicleTable, vehicleTableClipboard } from './vehicleTable'
import { VehiclesHubPage } from './VehiclesHubPage'

const mobileViewport = vi.hoisted(() => ({ value: false }))
const capabilities = vi.hoisted(() => ({ edit: true }))
const requests = vi.hoisted(() => ({
  fine: vi.fn<(props: { open: boolean; vehicle?: unknown }) => null>(() => null),
  renew: vi.fn<(props: { open: boolean; vehicle?: unknown }) => null>(() => null),
  accident: vi.fn<(props: { open: boolean; vehicle?: unknown }) => null>(() => null),
  maintenance: vi.fn<(props: { open: boolean; vehicle?: unknown }) => null>(() => null),
}))

vi.mock('./components/FineDialog', () => ({ FineDialog: requests.fine }))
vi.mock('./components/RenewLicenseDialog', () => ({ RenewLicenseDialog: requests.renew }))
vi.mock('./components/AccidentDialog', () => ({ AccidentDialog: requests.accident }))
vi.mock('./components/MaintenanceDialog', () => ({ MaintenanceDialog: requests.maintenance }))
const outputState = vi.hoisted(() => ({
  print: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/lib/useIsMobile', () => ({
  useIsMobile: () => mobileViewport.value,
}))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    isLoading: false,
    has: (capability: string) =>
      capability === 'vehicles.view' ||
      (capability === 'vehicles.edit' && capabilities.edit) ||
      capability === 'vehicles.delete',
  }),
}))

vi.mock('@/lib/copyTable', () => ({
  copyTable: vi.fn(),
}))

vi.mock('@/lib/toast', () => ({
  toast: {
    success: outputState.toastSuccess,
    error: outputState.toastError,
  },
}))

type ApiModule = { api: typeof api } & Record<string, unknown>

vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<ApiModule>()
  return {
    ...mod,
    api: {
      ...mod.api,
      vehiclesSummary: vi.fn(),
      listVehicleSites: vi.fn(),
      listVehicles: vi.fn(),
      setVehicleNotifyDays: vi.fn(),
      setVehicleMaintenanceContractor: vi.fn(),
      listRecipients: vi.fn(),
      archiveVehicle: vi.fn(),
      restoreVehicle: vi.fn(),
    },
  }
})

const SUMMARY: VehiclesSummary = {
  vehicles: 3,
  fines_count: 7,
  fines_amount_fils: 340000,
  black_points: 11,
  license_attention: 2,
  insurance_attention: 0,
  open_accidents: 1,
  maintenance_due: 2,
  active_sites: 2,
  notify_days: 30,
  maintenance_contractor_id: null,
  maintenance_contractor_name: null,
  vehicles_out: 1,
}

const SITES: VehicleSiteRead[] = [
  {
    id: 1,
    name_ar: 'مشروع الوثبة',
    name_en: 'Al Wathba',
    active: true,
    vehicle_count: 2,
  },
  {
    id: 2,
    name_ar: 'مشروع مصفح',
    name_en: 'Mussafah',
    active: true,
    vehicle_count: 1,
  },
]

const VEHICLES: VehicleListItem[] = [
  {
    id: 101,
    plate_code: '14',
    plate_number: '58216',
    plate_label: '14 \\ 58216',
    traffic_code: '1180021637',
    type_ar: 'تويوتا كوستر',
    type_en: 'Toyota Coaster',
    class_ar: 'باص خفيف',
    class_en: 'Light bus',
    vin: 'JT123456789000101',
    site_id: 1,
    license_start: '2026-01-01',
    license_expiry: '2026-09-20',
    expiry_status: 'due',
    days_to_expiry: 18,
    fines_count: 3,
    fines_amount_fils: 125000,
    black_points: 4,
    photo_asset_id: 1,
    photo_url: '/api/v1/vehicles/photo-library/1/image/preview',
    photo_thumbnail_url: '/api/v1/vehicles/photo-library/1/image/thumbnail',
    photo_full_url: '/api/v1/vehicles/photo-library/1/image/full',
    availability_status: 'available',
  },
  {
    id: 102,
    plate_code: '10',
    plate_number: '36348',
    plate_label: '10 \\ 36348',
    traffic_code: '1180021637',
    type_ar: 'نيسان باترول',
    type_en: 'Nissan Patrol',
    class_ar: 'مركبة خفيفة',
    class_en: 'Light vehicle',
    vin: 'JN123456789000102',
    site_id: 1,
    license_start: '2026-07-01',
    license_expiry: '2027-06-30',
    expiry_status: 'valid',
    days_to_expiry: 301,
    fines_count: 1,
    fines_amount_fils: 30000,
    black_points: 0,
    photo_asset_id: null,
    photo_url: null,
    photo_thumbnail_url: null,
    photo_full_url: null,
    availability_status: 'available',
  },
  {
    id: 103,
    plate_code: '21',
    plate_number: '13695',
    plate_label: '21 \\ 13695',
    traffic_code: '1180099942',
    type_ar: 'ميتسوبيشي بيك أب',
    type_en: 'Mitsubishi Pickup',
    class_ar: 'بيك أب',
    class_en: 'Pickup',
    vin: null,
    site_id: 2,
    license_start: '2025-08-01',
    license_expiry: '2026-08-31',
    expiry_status: 'expired',
    days_to_expiry: -2,
    fines_count: 3,
    fines_amount_fils: 185000,
    black_points: 7,
    photo_asset_id: null,
    photo_url: null,
    photo_thumbnail_url: null,
    photo_full_url: null,
    availability_status: 'available',
  },
]

function renderPage(initialEntry = '/vehicles', onLocation?: (location: string) => void) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })

  return render(
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <VehiclesHubPage />
          <LocationProbe onLocation={onLocation} />
        </MemoryRouter>
      </I18nextProvider>
    </QueryClientProvider>,
  )
}

function LocationProbe({ onLocation }: { onLocation?: (location: string) => void }) {
  const location = useLocation()
  const navigate = useNavigate()
  onLocation?.(`${location.pathname}${location.search}`)
  return <button type="button" onClick={() => navigate(-1)}>History back</button>
}


function liveView(): HTMLElement {
  const view = document.querySelector<HTMLElement>('[data-print-hide]')
  if (!view) throw new Error('Live vehicle hub not found')
  return view
}

function vehicleRowCheckbox(plate: string): HTMLInputElement {
  const row = within(liveView()).getByText(plate).closest('tr')
  if (!row) throw new Error(`Vehicle row not found for ${plate}`)
  return within(row).getByRole('checkbox')
}

beforeEach(async () => {
  vi.clearAllMocks()
  mobileViewport.value = false
  capabilities.edit = true
  outputState.print.mockReset()
  Object.defineProperty(window, 'print', {
    configurable: true,
    value: outputState.print,
  })
  outputState.print.mockImplementation(() => {
    window.dispatchEvent(new Event('beforeprint'))
  })
  await i18n.changeLanguage('en')
  vi.mocked(copyTable).mockResolvedValue()
  vi.mocked(api.vehiclesSummary).mockResolvedValue(SUMMARY)
  vi.mocked(api.listRecipients).mockResolvedValue([{ id: 3, name: 'Fleet garage', name_ar: 'ورشة الأسطول' }])
  vi.mocked(api.setVehicleMaintenanceContractor).mockImplementation(async (id) => ({
    ...SUMMARY, maintenance_contractor_id: id,
    maintenance_contractor_name: id == null ? null : 'Fleet garage',
  }))
  vi.mocked(api.listVehicleSites).mockResolvedValue(SITES)
  vi.mocked(api.listVehicles).mockImplementation(async (params = {}) =>
    VEHICLES.filter((vehicle) => {
      const wantArchived = params.state === 'archived'
      if (Boolean(vehicle.archived_at) !== wantArchived) return false
      if (params.site_id != null && vehicle.site_id !== params.site_id) return false
      if (params.expiry === 'attention' && vehicle.expiry_status === 'valid') return false
      if (
        params.expiry != null &&
        params.expiry !== 'all' &&
        params.expiry !== 'attention' &&
        vehicle.expiry_status !== params.expiry
      ) {
        return false
      }
      return true
    }),
  )
  vi.mocked(api.setVehicleNotifyDays).mockResolvedValue(SUMMARY)
  vi.mocked(api.archiveVehicle).mockResolvedValue({ ...VEHICLES[0], archived_at: '2026-09-07T00:00:00' } as never)
  vi.mocked(api.restoreVehicle).mockResolvedValue({ ...VEHICLES[0], archived_at: null } as never)
})

describe('VehiclesHubPage', () => {
  it('saves the contractor from the existing recipient picker and allows clearing it', async () => {
    const user = userEvent.setup()
    renderPage()

    const picker = await screen.findByRole('combobox', { name: 'Maintenance contractor' })
    await user.click(picker)
    await user.click(await screen.findByRole('option', { name: /Fleet garage/ }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.setVehicleMaintenanceContractor).toHaveBeenCalledWith(3))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Maintenance contractor' })).toHaveValue('Fleet garage'))

    await user.click(screen.getByRole('button', { name: 'Clear recipient' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.setVehicleMaintenanceContractor).toHaveBeenCalledWith(null))
  })

  it('renders four service doors with live counts, request buttons and link-style administration', async () => {
    renderPage()
    const fines = await screen.findByRole('link', { name: /Fines/ })
    await waitFor(() => expect(fines).toHaveTextContent(/7\s*Unpaid/))
    expect(screen.getByRole('link', { name: /Renew License/ })).toHaveAttribute('href', '/vehicles/renewals')
    expect(screen.getByRole('link', { name: /Accident Report/ })).toHaveTextContent(/1\s*Open/)
    expect(screen.getByRole('link', { name: /Maintenance/ })).toHaveTextContent(/2\s*Due soon/)
    expect(screen.getAllByRole('img', { name: 'Main photo' })[0]).toHaveAttribute(
      'src',
      '/api/v1/vehicles/photo-library/1/image/thumbnail',
    )
    expect(screen.getAllByText(/Not recorded/).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: i18n.t('vehicles.addFine') })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: i18n.t('vehicles.renew') })).toBeInTheDocument()
    const admin = screen.getByRole('navigation', { name: i18n.t('vehicles.manageFleet') })
    expect(within(admin).getByRole('button', { name: 'Add Vehicle' })).toBeInTheDocument()
    expect(within(admin).getByRole('link', { name: 'Edit Vehicle' })).toHaveAttribute('href', '/vehicles/edit')
    expect(within(admin).getByRole('link', { name: i18n.t('vehicles.importService') })).toHaveAttribute('href', '/vehicles/import')
    expect(screen.queryByText(i18n.t('vehicles.importServiceDesc'))).not.toBeInTheDocument()
  })

  it.each([
    ['fine', 'vehicles.addFine'],
    ['renew', 'vehicles.renew'],
    ['accident', 'vehicles.newReport'],
    ['maintenance', 'vehicles.addMaintenance'],
  ] as const)('starts the %s request from its door without fixing a vehicle', async (action, label) => {
    const user = userEvent.setup()
    let current = ''
    renderPage('/vehicles', (location) => { current = location })
    await user.click(await screen.findByRole('button', { name: i18n.t(label) }))
    await waitFor(() => expect(current).toBe(`/vehicles?action=${action}`))
    expect(requests[action].mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ open: true }))
    expect(requests[action].mock.calls.at(-1)?.[0]).not.toEqual(expect.objectContaining({ vehicle: expect.anything() }))
  })

  it.each(['fine', 'renew', 'accident', 'maintenance', 'add', 'sites', 'evg'])('hides edit controls and closes denied action=%s deep links', async (action) => {
    capabilities.edit = false
    let current = ''
    renderPage(`/vehicles?action=${action}`, (location) => { current = location })
    await waitFor(() => expect(current).toBe('/vehicles'))
    expect(screen.queryByRole('navigation', { name: i18n.t('vehicles.manageFleet') })).not.toBeInTheDocument()
    for (const label of ['vehicles.addFine', 'vehicles.renew', 'vehicles.newReport', 'vehicles.addMaintenance', 'vehicles.importFines']) {
      expect(screen.queryByRole('button', { name: i18n.t(label) })).not.toBeInTheDocument()
    }
    expect(screen.queryByRole('spinbutton', { name: i18n.t('vehicles.notifyBefore') })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Renew License/ })).toHaveAttribute('href', '/vehicles/renewals')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('filters the grouped fleet ledger with a site chip', async () => {
    const user = userEvent.setup()
    renderPage()

    await within(liveView()).findByText('14 \\ 58216')
    expect(within(liveView()).getByText('10 \\ 36348')).toBeInTheDocument()
    expect(within(liveView()).getByText('21 \\ 13695')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Al Wathba' }))

    await waitFor(() =>
      expect(within(liveView()).queryByText('21 \\ 13695')).not.toBeInTheDocument(),
    )
    expect(within(liveView()).getByText('14 \\ 58216')).toBeInTheDocument()
    expect(within(liveView()).getByText('10 \\ 36348')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Mussafah' })).not.toBeInTheDocument()
  })

  it('shows only due and expired vehicles for the attention expiry filter', async () => {
    const user = userEvent.setup()
    renderPage()

    await within(liveView()).findByText('10 \\ 36348')
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'License expiry' }),
      'attention',
    )

    await waitFor(() =>
      expect(within(liveView()).queryByText('10 \\ 36348')).not.toBeInTheDocument(),
    )
    expect(within(liveView()).getByText('14 \\ 58216')).toBeInTheDocument()
    expect(within(liveView()).getByText('21 \\ 13695')).toBeInTheDocument()
  })

  it('disables copy with no selection and copies only the selected vehicles once selected', async () => {
    const user = userEvent.setup()
    const { container } = renderPage()

    await within(liveView()).findByText('14 \\ 58216')
    const copyButton = screen.getByRole('button', { name: 'Copy table' })
    expect(copyButton).toBeDisabled()

    await user.click(vehicleRowCheckbox('14 \\ 58216'))
    await waitFor(() => expect(copyButton).toBeEnabled())
    await user.click(copyButton)

    await waitFor(() =>
      expect(copyTable).toHaveBeenLastCalledWith(
        vehicleTableClipboard(buildVehicleTable([VEHICLES[0]], 'en', i18n.t)),
      ),
    )
    await waitFor(() =>
      expect(outputState.toastSuccess).toHaveBeenCalledWith(
        'Table copied to the clipboard.',
      ),
    )
    expect(outputState.toastError).not.toHaveBeenCalled()
    expect(container.querySelector('.print-vehicle-list')).not.toBeInTheDocument()
  })

  it('reports a localized clipboard failure and keeps the current selection', async () => {
    const user = userEvent.setup()
    vi.mocked(copyTable).mockRejectedValueOnce(new Error('COPY_FAILED'))
    renderPage()

    const selected = await screen.findByRole('checkbox', { name: 'Select 10 \\ 36348' })
    await user.click(selected)
    const copyButton = screen.getByRole('button', { name: 'Copy table' })
    await user.click(copyButton)

    await waitFor(() =>
      expect(outputState.toastError).toHaveBeenCalledWith(
        'Could not copy to clipboard. Try again.',
      ),
    )
    expect(outputState.toastSuccess).not.toHaveBeenCalled()
    expect(selected).toBeChecked()
    expect(copyButton).toBeEnabled()
  })

  it('reports a localized print failure when print returns without starting', async () => {
    const user = userEvent.setup()
    outputState.print.mockImplementation(() => undefined)
    renderPage()

    await screen.findByRole('checkbox', { name: 'Select 14 \\ 58216' })
    const printButton = screen.getByRole('button', { name: 'Print' })
    await user.click(printButton)

    await waitFor(() =>
      expect(outputState.toastError).toHaveBeenCalledWith(
        'Could not open the print dialog. Try again.',
      ),
    )
    expect(outputState.print).toHaveBeenCalledTimes(1)
    expect(printButton).toBeEnabled()
    expect(document.querySelector('.print-vehicle-list')).not.toBeInTheDocument()
    expect(outputState.toastSuccess).not.toHaveBeenCalled()
  })

  it('reports a localized print failure and releases the transient print state', async () => {
    const user = userEvent.setup()
    let printViewMounted = false
    let printWasDisabled = false
    outputState.print.mockImplementation(() => {
      printViewMounted = document.querySelector('.print-vehicle-list') != null
      printWasDisabled = screen.getByRole('button', { name: 'Print' }).hasAttribute('disabled')
      throw new Error('Print unavailable')
    })
    renderPage()

    const selected = await screen.findByRole('checkbox', { name: 'Select 14 \\ 58216' })
    await user.click(selected)
    const printButton = screen.getByRole('button', { name: 'Print' })
    await user.click(printButton)

    await waitFor(() =>
      expect(outputState.toastError).toHaveBeenCalledWith(
        'Could not open the print dialog. Try again.',
      ),
    )
    expect(printViewMounted).toBe(true)
    expect(printWasDisabled).toBe(true)
    expect(printButton).toBeEnabled()
    expect(document.querySelector('.print-vehicle-list')).not.toBeInTheDocument()
    expect(outputState.toastSuccess).not.toHaveBeenCalled()
    expect(selected).toBeChecked()
  })

  it('clears a selected vehicle when the expiry filter changes', async () => {
    const user = userEvent.setup()
    renderPage()

    await within(liveView()).findByText('14 \\ 58216')
    await user.click(vehicleRowCheckbox('14 \\ 58216'))
    expect(vehicleRowCheckbox('14 \\ 58216')).toBeChecked()

    await user.selectOptions(
      screen.getByRole('combobox', { name: 'License expiry' }),
      'attention',
    )

    await waitFor(() => expect(vehicleRowCheckbox('14 \\ 58216')).not.toBeChecked())
  })

  it('keeps selection across language and responsive layout changes', async () => {
    const user = userEvent.setup()
    renderPage()

    await within(liveView()).findByText('14 \\ 58216')
    await user.click(vehicleRowCheckbox('14 \\ 58216'))

    mobileViewport.value = true
    await i18n.changeLanguage('ar')
    try {
      expect(await within(liveView()).findByRole('heading', { name: 'سجل المركبات' })).toBeInTheDocument()
      const card = within(liveView()).getByText('14 \\ 58216').closest('article')
      if (!card) throw new Error('Mobile vehicle card not found')
      await waitFor(() => expect(within(card).getByRole('checkbox')).toBeChecked())
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('disables print and copy while loading, erroring, or resolving a search filter', async () => {
    let resolveRows!: (rows: VehicleListItem[]) => void
    vi.mocked(api.listVehicles).mockReturnValueOnce(
      new Promise<VehicleListItem[]>((resolve) => {
        resolveRows = resolve
      }),
    )
    const first = renderPage()

    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy table' })).toBeDisabled()

    resolveRows(VEHICLES)
    const selected = await screen.findByRole('checkbox', { name: 'Select 14 \\ 58216' })
    await userEvent.click(selected)
    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Search plate, type, or traffic code' }),
      'Toyota',
    )
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy table' })).toBeDisabled()

    first.unmount()
    vi.mocked(api.listVehicles).mockRejectedValueOnce(new Error('offline'))
    renderPage()
    await screen.findByText("Couldn't load this. Check your connection and try again.")
    expect(screen.getByRole('button', { name: 'Print' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Copy table' })).toBeDisabled()
  })

  it.each([false, true])('keeps vehicle actions reachable on the phone (archived=%s)', async (archived) => {
    mobileViewport.value = true
    const user = userEvent.setup()
    const vehicle = {
      ...VEHICLES[0],
      plate_label: '12345678901234567890 \\ 98765432109876543210',
      archived_at: archived ? '2026-09-07T00:00:00' : null,
    }
    vi.mocked(api.listVehicles).mockResolvedValue([vehicle])
    renderPage(`/vehicles?state=${archived ? 'archived' : 'active'}`)

    const card = (await within(liveView()).findByText(vehicle.plate_label)).closest('article')
    if (!card) throw new Error('Mobile vehicle card not found')
    const actions = within(card)
    expect(actions.getByRole('link', { name: /^Open/ })).toHaveAttribute('href', '/vehicles/101')
    if (archived) expect(actions.queryByRole('button', { name: /^Renew/ })).not.toBeInTheDocument()
    else expect(actions.getByRole('button', { name: /^Renew/ })).toBeEnabled()

    await user.click(actions.getByRole('button', { name: /More actions/ }))
    const menu = within(await screen.findByRole('menu'))
    if (archived) {
      expect(menu.queryByRole('menuitem', { name: 'Edit vehicle' })).not.toBeInTheDocument()
      expect(menu.queryByRole('menuitem', { name: 'Archive vehicle' })).not.toBeInTheDocument()
    } else {
      expect(menu.getByRole('menuitem', { name: 'Edit vehicle' })).toHaveAttribute('href', '/vehicles/edit/101')
      expect(menu.queryByRole('menuitem', { name: 'Restore vehicle' })).not.toBeInTheDocument()
    }
    const action = archived ? 'Restore vehicle' : 'Archive vehicle'
    await user.click(menu.getByRole('menuitem', { name: action }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: action }))
    await waitFor(() => expect(archived ? api.restoreVehicle : api.archiveVehicle).toHaveBeenCalledWith(101))
  })

  it('switches the ledger to archived vehicles and offers Restore instead of Archive', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listVehicles).mockImplementation(async (params = {}) => {
      if (params.state === 'archived') {
        return [{ ...VEHICLES[0], id: 104, archived_at: '2026-09-07T00:00:00' }]
      }
      return VEHICLES
    })
    renderPage()

    await within(liveView()).findByText('14 \\ 58216')
    await user.selectOptions(screen.getByRole('combobox', { name: 'State' }), 'archived')

    await waitFor(async () => expect((await screen.findAllByText('Archived')).length).toBeGreaterThan(1))
    expect(screen.getAllByRole('button', { name: /Restore vehicle/ }).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /Archive vehicle/ })).not.toBeInTheDocument()
  })

  it('archives a vehicle after confirming, then refetches the ledger', async () => {
    const user = userEvent.setup()
    renderPage()

    await within(liveView()).findByText('14 \\ 58216')
    const [archiveButton] = screen.getAllByRole('button', { name: /Archive vehicle/ })
    await user.click(archiveButton)

    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Archive vehicle' }))

    await waitFor(() => expect(api.archiveVehicle).toHaveBeenCalledWith(101))
  })
  it('Back closes Add and preserves the hub filters', async () => {
    const user = userEvent.setup()
    let current = ''
    renderPage('/vehicles?q=Coaster&site=1&expiry=attention&state=active', (location) => {
      current = location
    })

    await user.click(await screen.findByRole('button', { name: /Add Vehicle/ }))
    const historyBack = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'History back',
    )
    expect(historyBack).toBeDefined()
    fireEvent.click(historyBack as HTMLButtonElement)

    await waitFor(() =>
      expect(current).toBe('/vehicles?q=Coaster&site=1&expiry=attention&state=active'),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('places Movements as the first service door linking to /vehicles/movements and routes its quick action to plate lookup', async () => {
    const user = userEvent.setup()
    let current = ''
    renderPage('/vehicles', (location) => { current = location })
    const doors = await screen.findByRole('region', { name: 'Vehicle Services' })
    const links = within(doors).getAllByRole('link')
    expect(links[0]).toHaveAttribute('href', '/vehicles/movements')
    expect(links[0]).toHaveTextContent(/Movements/)

    await user.click(within(doors).getByRole('button', { name: i18n.t('vehicles.movements.quickAction') }))
    await waitFor(() => expect(current).toBe('/vehicles/movements?focus=plate'))
  })
})
