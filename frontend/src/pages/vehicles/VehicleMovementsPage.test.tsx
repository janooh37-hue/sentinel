import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api } from '@/lib/api'
import type { VehicleListItem, VehicleMovementRead } from '@/lib/api'
import i18n from '@/lib/i18n'

import { VehicleInspectionDiagram } from './components/VehicleInspectionDiagram'
import { VehicleMovementsPage } from './VehicleMovementsPage'
import {
  DAMAGE_ZONES,
  isoToLocalDateTimeInput,
  localDateTimeInputToIso,
  parseOdometerKm,
} from './vehicleUtils'

const mobileViewport = vi.hoisted(() => ({ value: false }))
const capabilities = vi.hoisted(() => ({ edit: true }))
const toastSpy = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}))

vi.mock('@/lib/useIsMobile', () => ({
  useIsMobile: () => mobileViewport.value,
}))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    isLoading: false,
    has: (capability: string) =>
      capability === 'vehicles.view' || (capability === 'vehicles.edit' && capabilities.edit),
  }),
}))

vi.mock('@/lib/toast', () => ({
  toast: {
    success: toastSpy.success,
    error: toastSpy.error,
  },
}))

type ApiModule = { api: typeof api } & Record<string, unknown>

vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<ApiModule>()
  return {
    ...mod,
    api: {
      ...mod.api,
      listVehicles: vi.fn(),
      listVehicleMovements: vi.fn(),
      checkoutVehicle: vi.fn(),
      returnVehicleMovement: vi.fn(),
      searchVehicleEmployees: vi.fn(),
      getVehicleEmployee: vi.fn(),
    },
  }
})

const VEHICLES: VehicleListItem[] = [
  {
    id: 101,
    plate_code: '14',
    plate_number: '58216',
    plate_label: '14 \\ 58216',
    traffic_code: '1180021637',
    type_ar: 'تويوتا كامري',
    type_en: 'Toyota Camry',
    class_ar: 'مركبة خفيفة',
    class_en: 'Light vehicle',
    vin: null,
    site_id: 1,
    license_start: '2026-01-01',
    license_expiry: '2027-01-01',
    expiry_status: 'valid',
    days_to_expiry: 100,
    fines_count: 0,
    fines_amount_fils: 0,
    black_points: 0,
    availability_status: 'out',
    active_movement_id: 11,
    active_movement_employee_id: 'G1001',
    active_movement_employee_name_ar: 'أحمد علي',
    active_movement_employee_name_en: 'Ahmed Ali',
    active_movement_checked_out_at: '2026-12-10T04:00:00Z',
    active_movement_odometer_km: 15200,
    last_movement_odometer_km: 15200,
  },
  {
    id: 102,
    plate_code: '10',
    plate_number: '36348',
    plate_label: '10 \\ 36348',
    traffic_code: '1180021638',
    type_ar: 'نيسان باترول',
    type_en: 'Nissan Patrol',
    class_ar: 'مركبة خفيفة',
    class_en: 'Light vehicle',
    vin: null,
    site_id: 1,
    license_start: '2026-01-01',
    license_expiry: '2027-01-01',
    expiry_status: 'valid',
    days_to_expiry: 100,
    fines_count: 0,
    fines_amount_fils: 0,
    black_points: 0,
    availability_status: 'available',
    last_movement_odometer_km: 22100,
  },
]

const OPEN_MOVEMENT: VehicleMovementRead = {
  id: 11,
  vehicle_id: 101,
  employee_id: 'G1001',
  employee_name_ar: 'أحمد علي',
  employee_name_en: 'Ahmed Ali',
  status: 'out',
  checked_out_at: '2026-12-10T04:00:00Z',
  checkout_odometer_km: 15200,
  checkout_notes: 'Morning patrol',
  checked_out_by_actor: 'ops@test.ae',
  returned_at: null,
  return_odometer_km: null,
  distance_km: null,
  fuel_level: null,
  cleanliness: null,
  condition_status: null,
  damage_zones: [],
  return_notes: null,
  returned_by_actor: null,
  created_at: '2026-12-10T04:00:00Z',
  updated_at: null,
  vehicle_plate_label: '14 \\ 58216',
  vehicle_type_ar: 'تويوتا كامري',
  vehicle_type_en: 'Toyota Camry',
  vehicle_site_id: 1,
  vehicle_archived: false,
}

const RETURNED_MOVEMENT: VehicleMovementRead = {
  id: 10,
  vehicle_id: 102,
  employee_id: 'G1002',
  employee_name_ar: 'سالم محمد',
  employee_name_en: 'Salem Mohamed',
  status: 'returned',
  checked_out_at: '2026-12-09T04:00:00Z',
  checkout_odometer_km: 22000,
  checkout_notes: null,
  checked_out_by_actor: 'ops@test.ae',
  returned_at: '2026-12-09T07:30:00Z',
  return_odometer_km: 22100,
  distance_km: 100,
  fuel_level: 'three_quarters',
  cleanliness: 'clean',
  condition_status: 'damaged',
  damage_zones: ['front_bumper', 'left_front_door'],
  return_notes: 'Light scratch on left door',
  returned_by_actor: 'ops@test.ae',
  created_at: '2026-12-09T04:00:00Z',
  updated_at: '2026-12-09T07:30:00Z',
  vehicle_plate_label: '10 \\ 36348',
  vehicle_type_ar: 'نيسان باترول',
  vehicle_type_en: 'Nissan Patrol',
  vehicle_site_id: 1,
  vehicle_archived: false,
}

function renderMovementsPage(initialEntry = '/vehicles/movements') {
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
          <VehicleMovementsPage />
        </MemoryRouter>
      </I18nextProvider>
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  vi.clearAllMocks()
  mobileViewport.value = false
  capabilities.edit = true
  await i18n.changeLanguage('en')
  vi.mocked(api.listVehicles).mockResolvedValue(VEHICLES)
  vi.mocked(api.listVehicleMovements).mockResolvedValue([OPEN_MOVEMENT, RETURNED_MOVEMENT])
  vi.mocked(api.searchVehicleEmployees).mockResolvedValue({
    items: [{ id: 'G1002', name_en: 'Salem Mohamed', name_ar: 'سالم محمد' }],
    total: 1,
    limit: 50,
    offset: 0,
  })
  vi.mocked(api.getVehicleEmployee).mockResolvedValue({
    id: 'G1002',
    name_en: 'Salem Mohamed',
    name_ar: 'سالم محمد',
  })
})

describe('vehicleUtils movement helpers', () => {
  it('roundtrips local datetime input through UTC ISO cleanly', () => {
    const localInput = '2026-12-10T09:45'
    const iso = localDateTimeInputToIso(localInput)
    expect(iso).not.toBeNull()
    expect(isoToLocalDateTimeInput(iso)).toBe(localInput)
  })

  it('normalizes Arabic-Indic digits when parsing odometer readings', () => {
    expect(parseOdometerKm('١٥٢٠٠')).toBe(15200)
    expect(parseOdometerKm('15,200')).toBe(15200)
    expect(parseOdometerKm('-10')).toBeNull()
  })
})

describe('VehicleInspectionDiagram', () => {
  it('renders all 15 zones, stays physically LTR in Arabic RTL, and supports SVG + keyboard + textual toggle', async () => {
    await i18n.changeLanguage('ar')
    const toggled: string[] = []
    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <div dir="rtl">
          <VehicleInspectionDiagram
            selectedZones={['front_bumper']}
            onToggleZone={(zone) => toggled.push(zone)}
            interactive
            showTextualSelector
          />
        </div>
      </I18nextProvider>,
    )

    const frame = container.querySelector('[data-diagram-orientation="physical"]')
    expect(frame).not.toBeNull()
    expect(frame).toHaveAttribute('dir', 'ltr')

    for (const zone of DAMAGE_ZONES) {
      expect(container.querySelector(`[data-zone="${zone}"]`)).not.toBeNull()
    }
    expect(container.querySelector('[data-zone="front_bumper"]')).toHaveAttribute(
      'data-selected',
      'true',
    )

    // Toggle via SVG click
    const leftDoorSvg = container.querySelector('[data-zone="left_front_door"]')!
    fireEvent.click(leftDoorSvg)
    expect(toggled).toContain('left_front_door')

    expect(leftDoorSvg).not.toHaveAttribute('tabindex')

    // Toggle via accessible textual button inside the center group fieldset
    const centerGroup = screen.getByRole('group', { name: 'الأمام والسقف والخلف' })
    const hoodButton = within(centerGroup).getByRole('button', { name: 'غطاء المحرك' })
    fireEvent.click(hoodButton)
    expect(toggled).toContain('hood')
  })
})

describe('VehicleMovementsPage', () => {
  it('renders desktop register with one relevant action per row and supports return workflow with diagram marks', async () => {
    const user = userEvent.setup()
    vi.mocked(api.returnVehicleMovement).mockResolvedValue({
      ...OPEN_MOVEMENT,
      status: 'returned',
      returned_at: '2026-12-10T06:00:00Z',
      return_odometer_km: 15325,
      distance_km: 125,
      fuel_level: 'half',
      cleanliness: 'acceptable',
      condition_status: 'damaged',
      damage_zones: ['right_rear_door'],
      return_notes: 'Scratch near handle',
    })

    renderMovementsPage()

    const table = await screen.findByRole('table')
    expect(within(table).getByText('14 \\ 58216')).toBeInTheDocument()
    expect(within(table).getByText('Ahmed Ali')).toBeInTheDocument()
    expect(within(table).getByText('10 \\ 36348')).toBeInTheDocument()
    expect(within(table).getByText('Salem Mohamed')).toBeInTheDocument()

    // Open row has Record return; returned row has View.
    const returnBtn = within(table).getByRole('button', {
      name: /Record return · 14 \\ 58216/i,
    })
    const viewBtn = within(table).getByRole('button', { name: /View · 10 \\ 36348/i })
    expect(returnBtn).toBeInTheDocument()
    expect(viewBtn).toBeInTheDocument()

    // Open Return dialog and verify checkout context is displayed.
    await user.click(returnBtn)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('15,200')).toBeInTheDocument()

    // Enter return odometer and verify live distance driven (125 km).
    const returnOdometer = within(dialog).getByLabelText(/Return odometer/i)
    await user.clear(returnOdometer)
    await user.type(returnOdometer, '۱۵٬۳۲۵')
    expect(within(dialog).getByText('125')).toBeInTheDocument()

    // Submit before selecting required fuel/cleanliness/condition -> client validation alert.
    await user.click(within(dialog).getByRole('button', { name: /Save return/i }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/fuel tank level/i)

    // Choose fuel, cleanliness, and mark a damage zone via accessible textual selector.
    await user.click(within(dialog).getByRole('radio', { name: /^Quarter/i }))
    await user.keyboard('{ArrowRight}')
    expect(within(dialog).getByRole('radio', { name: /Half/i })).toBeChecked()
    await user.click(within(dialog).getByRole('radio', { name: /Acceptable/i }))
    const rightGroup = within(dialog).getByRole('group', { name: 'Right side' })
    await user.click(within(rightGroup).getByRole('button', { name: 'Right rear door' }))
    await user.type(within(dialog).getByLabelText(/Condition comment/i), 'Scratch near handle')

    await user.click(within(dialog).getByRole('button', { name: /Save return/i }))

    await waitFor(() => {
      expect(api.returnVehicleMovement).toHaveBeenCalledWith(
        11,
        expect.objectContaining({
          return_odometer_km: 15325,
          fuel_level: 'half',
          cleanliness: 'acceptable',
          condition_status: 'damaged',
          damage_zones: ['right_rear_door'],
          return_notes: 'Scratch near handle',
        }),
      )
    })
    expect(toastSpy.success).toHaveBeenCalled()
  })

  it('hides checkout counter and return actions for view-only users while showing persisted read-only diagram marks', async () => {
    capabilities.edit = false
    const user = userEvent.setup()

    renderMovementsPage()

    expect(await screen.findByText('10 \\ 36348')).toBeInTheDocument()
    // No check-out counter button and no Record return button rendered.
    expect(screen.queryByRole('button', { name: /Check out/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Record return/i })).not.toBeInTheDocument()

    // Inspect returned record and verify persisted damaged zones + read-only diagram.
    await user.click(screen.getByRole('button', { name: /View · 10 \\ 36348/i }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Light scratch on left door')).toBeInTheDocument()
    expect(dialog.querySelector('[data-zone="front_bumper"]')).toHaveAttribute(
      'data-selected',
      'true',
    )
    expect(dialog.querySelector('[data-zone="left_front_door"]')).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  it('renders mobile stacked cards and surfaces server conflict errors cleanly', async () => {
    mobileViewport.value = true
    const user = userEvent.setup()
    vi.mocked(api.returnVehicleMovement).mockRejectedValue(
      new ApiError(409, 'VEHICLE_MOVEMENT_ALREADY_RETURNED', 'Already returned'),
    )

    renderMovementsPage()

    expect(await screen.findByText('14 \\ 58216')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Record return · 14 \\ 58216/i }))
    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/Return odometer/i), '15200')
    await user.click(within(dialog).getByRole('radio', { name: /Full/i }))
    await user.click(within(dialog).getByRole('radio', { name: /Clean/i }))
    await user.click(within(dialog).getByRole('radio', { name: /No damage/i }))
    await user.click(within(dialog).getByRole('button', { name: /Save return/i }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      /already been returned/i,
    )
  })

  it('shows error retry state when loading fails', async () => {
    vi.mocked(api.listVehicleMovements).mockRejectedValueOnce(new Error('Network down'))

    renderMovementsPage()

    expect(await screen.findByRole('button', { name: /Retry/i })).toBeInTheDocument()
  })
})
