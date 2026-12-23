import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api } from '@/lib/api'
import type { VehicleListItem, VehicleMovementRead, VehicleSiteRead } from '@/lib/api'
import i18n from '@/lib/i18n'

import { VehicleInspectionDiagram } from './components/VehicleInspectionDiagram'
import { VehicleMovementsPage } from './VehicleMovementsPage'
import {
  DAMAGE_ZONES,
  isoToLocalDateTimeInput,
  localDateTimeInputToIso,
  matchFleetVehiclesByPlate,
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
      listVehicleSites: vi.fn(),
      listVehicleMovements: vi.fn(),
      getVehicle: vi.fn(),
      getVehicleMovement: vi.fn(),
      checkoutVehicle: vi.fn(),
      returnVehicleMovement: vi.fn(),
      searchVehicleEmployees: vi.fn(),
      getVehicleEmployee: vi.fn(),
    },
  }
})

const SITES: VehicleSiteRead[] = [
  { id: 1, name_ar: 'مشروع الوثبة', name_en: 'Al Wathba', active: true, vehicle_count: 3 },
  { id: 2, name_ar: 'مشروع مصفح', name_en: 'Mussafah', active: true, vehicle_count: 2 },
]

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
  {
    id: 103,
    plate_code: '7',
    plate_number: '58216',
    plate_label: '7 \\ 58216',
    traffic_code: '1180021639',
    type_ar: 'تويوتا هايس',
    type_en: 'Toyota Hiace',
    class_ar: 'باص خفيف',
    class_en: 'Light bus',
    vin: null,
    site_id: 2,
    license_start: '2026-01-01',
    license_expiry: '2027-01-01',
    expiry_status: 'valid',
    days_to_expiry: 100,
    fines_count: 0,
    fines_amount_fils: 0,
    black_points: 0,
    availability_status: 'available',
    last_movement_odometer_km: null,
  },
  {
    id: 104,
    plate_code: '05',
    plate_number: '00421',
    plate_label: '05 \\ 00421',
    traffic_code: '1180021640',
    type_ar: 'فورد رينجر',
    type_en: 'Ford Ranger',
    class_ar: 'بيك أب',
    class_en: 'Pickup',
    vin: null,
    site_id: 2,
    license_start: '2026-01-01',
    license_expiry: '2027-01-01',
    expiry_status: 'valid',
    days_to_expiry: 100,
    fines_count: 0,
    fines_amount_fils: 0,
    black_points: 0,
    availability_status: 'available',
    last_movement_odometer_km: null,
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
  checkout_fuel_level: 'full',
  checkout_notes: 'Morning patrol — spare key in glovebox',
  checked_out_by_actor: 'ops@test.ae',
  checkout_recorder: { id: 'G3664', name_en: 'Saeed Hassan Saleh', name_ar: 'سعيد حسن صالح' },
  returned_at: null,
  return_odometer_km: null,
  distance_km: null,
  fuel_level: null,
  cleanliness: null,
  condition_status: null,
  damage_zones: [],
  return_notes: null,
  returned_by_actor: null,
  created_at: '2026-12-10T18:42:00',
  updated_at: null,
  vehicle_plate_label: '14 \\ 58216',
  vehicle_type_ar: 'تويوتا كامري',
  vehicle_type_en: 'Toyota Camry',
  vehicle_site_id: 1,
  vehicle_archived: false,
}

const RETURNED_LEGACY_MOVEMENT: VehicleMovementRead = {
  id: 10,
  vehicle_id: 102,
  employee_id: 'G1002',
  employee_name_ar: 'سالم محمد',
  employee_name_en: 'Salem Mohamed',
  status: 'returned',
  checked_out_at: '2026-12-09T04:00:00Z',
  checkout_odometer_km: 22000,
  checkout_fuel_level: null,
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
  vi.mocked(api.getVehicle).mockResolvedValue({
    ...VEHICLES[0], contract_note_ar: null, contract_note_en: null,
    movements: [OPEN_MOVEMENT],
  })
  vi.mocked(api.listVehicleSites).mockResolvedValue(SITES)
  vi.mocked(api.listVehicleMovements).mockResolvedValue([OPEN_MOVEMENT, RETURNED_LEGACY_MOVEMENT])
  vi.mocked(api.getVehicleMovement).mockImplementation(async (id) =>
    id === RETURNED_LEGACY_MOVEMENT.id ? RETURNED_LEGACY_MOVEMENT : OPEN_MOVEMENT,
  )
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

describe('vehicleUtils movement & plate lookup helpers', () => {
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

  it('matches Arabic/Persian digits, bare plates, full plates with or without separators, and leading zeroes', () => {
    const sitesById = new Map(SITES.map((s) => [s.id, s]))

    // Bare duplicate plate returns both matching vehicles across codes
    expect(matchFleetVehiclesByPlate(VEHICLES, '58216', sitesById).map((v) => v.id)).toEqual([
      103, 101,
    ])
    expect(matchFleetVehiclesByPlate(VEHICLES, '٥٨٢١٦', sitesById).map((v) => v.id)).toEqual([
      103, 101,
    ])
    expect(matchFleetVehiclesByPlate(VEHICLES, '۵۸۲۱۶', sitesById).map((v) => v.id)).toEqual([
      103, 101,
    ])

    // Full code + number with separators narrows to exact vehicle
    expect(matchFleetVehiclesByPlate(VEHICLES, '14 / 58216', sitesById).map((v) => v.id)).toEqual([
      101,
    ])
    expect(matchFleetVehiclesByPlate(VEHICLES, '١٤-٥٨٢١٦', sitesById).map((v) => v.id)).toEqual([
      101,
    ])
    expect(matchFleetVehiclesByPlate(VEHICLES, '۱۴\\۵۸۲۱۶', sitesById).map((v) => v.id)).toEqual([
      101,
    ])

    for (const pasted of ['١٤\u200f/٥٨٢١٦', '14–58216']) {
      expect(matchFleetVehiclesByPlate(VEHICLES, pasted, sitesById).map((v) => v.id)).toEqual([101])
    }

    // Full code + number without separators
    expect(matchFleetVehiclesByPlate(VEHICLES, '1458216', sitesById).map((v) => v.id)).toEqual([
      101,
    ])

    // Leading zeroes in code and plate number
    expect(matchFleetVehiclesByPlate(VEHICLES, '421', sitesById).map((v) => v.id)).toEqual([104])
    expect(matchFleetVehiclesByPlate(VEHICLES, '0421', sitesById).map((v) => v.id)).toEqual([104])
    expect(matchFleetVehiclesByPlate(VEHICLES, '5/421', sitesById).map((v) => v.id)).toEqual([104])
    expect(matchFleetVehiclesByPlate(VEHICLES, '0500421', sitesById).map((v) => v.id)).toEqual([
      104,
    ])
    expect(matchFleetVehiclesByPlate(VEHICLES, '5421', sitesById).map((v) => v.id)).toEqual([104])
  })
})

describe('VehicleInspectionDiagram', () => {
  it('renders all 15 zones, stays physically LTR in Arabic RTL, and supports SVG + textual toggle', async () => {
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
  it('offers status-directed quick actions, never preselects on ambiguous match, and preserves keyboard selection', async () => {
    const user = userEvent.setup()
    renderMovementsPage()

    const plateInput = await screen.findByLabelText(/Find vehicle by plate/i)

    // Ambiguous bare plate `58216` matches both `14 \ 58216` (out) and `7 \ 58216` (available, no history).
    await user.type(plateInput, '58216')
    const matchesList = await screen.findByRole('list', { name: /Matching vehicles/i })
    const items = within(matchesList).getAllByRole('listitem')
    expect(items).toHaveLength(2)

    // Lists full plate, vehicle type, and operating site for duplicate plates.
    expect(within(matchesList).getByText('14 \\ 58216')).toBeInTheDocument()
    expect(within(matchesList).getByText('Toyota Camry')).toBeInTheDocument()
    expect(within(matchesList).getByText(/Al Wathba/)).toBeInTheDocument()
    expect(within(matchesList).getByText('7 \\ 58216')).toBeInTheDocument()
    expect(within(matchesList).getByText('Toyota Hiace')).toBeInTheDocument()
    expect(within(matchesList).getByText(/Mussafah/)).toBeInTheDocument()

    // One obvious state-specific action per match.
    expect(
      within(matchesList).getByRole('button', { name: /Record return · 14 \\ 58216/i }),
    ).toBeInTheDocument()
    expect(
      within(matchesList).getByRole('button', { name: /Check out · 7 \\ 58216/i }),
    ).toBeInTheDocument()

    // No preselection on ambiguous match: neither item is highlighted, and Enter opens nothing.
    expect(plateInput).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.checkoutVehicle).not.toHaveBeenCalled()
    expect(api.returnVehicleMovement).not.toHaveBeenCalled()

    // Explicit keyboard selection via ArrowDown + Enter opens Check-out for `7 \ 58216` (first sorted match).
    await user.keyboard('{ArrowDown}')
    expect(within(items[0]).getByRole('button')).toHaveFocus()
    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('7 \\ 58216')).toBeInTheDocument()
    expect(within(dialog).getByText('Toyota Hiace')).toBeInTheDocument()
  })

  it('requires explicit departure fuel on checkout, sends checkout_fuel_level, and restores focus for repeat entry', async () => {
    const user = userEvent.setup()
    vi.mocked(api.checkoutVehicle).mockResolvedValue({
      ...OPEN_MOVEMENT,
      id: 25,
      vehicle_id: 103,
      employee_id: 'G1002',
      employee_name_en: 'Salem Mohamed',
      employee_name_ar: 'سالم محمد',
      checkout_odometer_km: 500,
      checkout_fuel_level: 'three_quarters',
      vehicle_plate_label: '7 \\ 58216',
      vehicle_type_en: 'Toyota Hiace',
      vehicle_type_ar: 'تويوتا هايس',
    })

    renderMovementsPage()

    const plateInput = await screen.findByLabelText(/Find vehicle by plate/i)
    // Match vehicle with no movement history using Arabic-Indic digits + separator.
    await user.type(plateInput, '٧/٥٨٢١٦')

    const matchesList = await screen.findByRole('list', { name: /Matching vehicles/i })
    await user.click(
      within(matchesList).getByRole('button', { name: /Check out · 7 \\ 58216/i }),
    )

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('7 \\ 58216')).toBeInTheDocument()

    // Pick employee and enter odometer, then submit without fuel -> client validation blocks.
    const employeeSearch = within(dialog).getByRole('combobox')
    await user.click(employeeSearch)
    await user.type(employeeSearch, 'Salem')
    await user.click(await screen.findByRole('option', { name: /Salem Mohamed/i }))

    await user.type(within(dialog).getByLabelText(/Starting odometer/i), '500')
    await user.click(within(dialog).getByRole('button', { name: /Record check-out/i }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/fuel tank level/i)
    expect(api.checkoutVehicle).not.toHaveBeenCalled()

    // Select departure fuel using the shared accessible radio group.
    await user.click(within(dialog).getByRole('radio', { name: /Three quarters/i }))
    await user.click(within(dialog).getByRole('button', { name: /Record check-out/i }))

    await waitFor(() => {
      expect(api.checkoutVehicle).toHaveBeenCalledWith(
        expect.objectContaining({
          vehicle_id: 103,
          employee_id: 'G1002',
          checkout_odometer_km: 500,
          checkout_fuel_level: 'three_quarters',
        }),
      )
    })

    // After save: dialog closes, plate query clears, and focus returns to quick plate input.
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(plateInput).toHaveValue('')
      expect(plateInput).toHaveFocus()
    })
  })

  it('previews the exact quick match outside filtered history and restores its keyboard target', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listVehicleMovements).mockResolvedValue([])
    renderMovementsPage('/vehicles/movements?status=returned')
    const input = await screen.findByLabelText(/Find vehicle by plate/i)
    await user.type(input, '58216')
    const matches = within(await screen.findByRole('list', { name: /Matching vehicles/i }))
    await user.keyboard('{ArrowUp}')
    expect(matches.getByRole('button', { name: /Record return/i })).toHaveFocus()
    await user.click(matches.getByText('Toyota Camry'))
    const sheet = within(await screen.findByRole('dialog'))
    expect(await sheet.findByText(OPEN_MOVEMENT.checkout_notes!)).toBeVisible()
    expect(await sheet.findByText('Saeed Hassan Saleh')).toBeVisible()
    expect(sheet.getByText('G3664').closest('dd')).toHaveTextContent('G3664 at 10:42 PM')
    expect(sheet.queryByText(OPEN_MOVEMENT.checked_out_by_actor!)).not.toBeInTheDocument()
    expect(sheet.queryByLabelText(/Return odometer/i)).not.toBeInTheDocument()
    expect(api.getVehicleMovement).toHaveBeenCalledWith(OPEN_MOVEMENT.id)
    expect(api.returnVehicleMovement).not.toHaveBeenCalled()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(matches.getByRole('button', { name: /Details/ })).toHaveFocus())
    expect(input).toHaveValue('58216')
  })

  it('does not label an unresolved recorder as unlinked when the detail request fails', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicleMovement).mockRejectedValueOnce(new Error('unavailable'))
    renderMovementsPage()
    await user.click(await screen.findByText('Salem Mohamed'))
    const dialog = within(await screen.findByRole('dialog'))
    const loadError = await dialog.findByText(i18n.t('common.loadError'))
    const retry = within(loadError).getByRole('button', { name: i18n.t('common.retry') })
    expect(dialog.queryByText(i18n.t('vehicles.movements.recorderUnavailable'))).toBeNull()
    await user.click(retry)
    expect(await dialog.findAllByText(i18n.t('vehicles.movements.recorderUnavailable'))).toHaveLength(2)
  })

  it('shows the return operator and save time in Arabic without exposing an unlinked checkout email', async () => {
    const user = userEvent.setup()
    await i18n.changeLanguage('ar')
    vi.mocked(api.getVehicleMovement).mockResolvedValue({
      ...RETURNED_LEGACY_MOVEMENT,
      return_recorder: { id: 'G1288', name_ar: 'خالد علي', name_en: 'Khalid Ali' },
      updated_at: '2026-12-09T20:05:00Z',
    })
    renderMovementsPage()
    await user.click(await screen.findByText('سالم محمد'))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('خالد علي')).toBeVisible()
    expect(dialog.getByText('G1288').closest('dd')).toHaveTextContent(/12:05\s*ص/)
    expect(dialog.getByText(i18n.t('vehicles.movements.recorderUnavailable'))).toBeVisible()
    expect(dialog.queryByText(/@test\.ae/)).not.toBeInTheDocument()
  })

  it('compares the selected handover with the previous return, excluding newer trips from employee usage', async () => {
    const user = userEvent.setup()
    const selected = RETURNED_LEGACY_MOVEMENT
    const earlier = { ...selected, id: 8, return_notes: 'Older trip' }
    const previous = {
      ...selected, id: 9, employee_id: 'G1042', employee_name_en: 'Rashid Salem',
      return_notes: 'Scuff below headlight', return_odometer_km: 21980,
    }
    vi.mocked(api.getVehicle).mockResolvedValue({
      ...VEHICLES[1], model_year: 2024, colour: 'Silver', contract_note_ar: null, contract_note_en: null,
      movements: [{ ...selected, id: 21, return_notes: 'Newer trip' }, selected, previous, earlier],
    })
    renderMovementsPage()
    await user.click(await screen.findByText('Salem Mohamed'))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('Rashid Salem')).toBeVisible()
    expect(dialog.getByText('G1042')).toBeVisible()
    expect(dialog.getByText('Silver')).toBeVisible()
    expect(dialog.getByText('Scuff below headlight')).toBeVisible()
    expect(dialog.getByText('21,980')).toBeVisible()
    expect(dialog.getByText('1')).toBeVisible()
    expect(dialog.queryByText(/Newer trip|Older trip/)).not.toBeInTheDocument()
  })

  it('keeps the check-out usable if the vehicle file fails and retries without treating missing history as a first trip', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicle).mockRejectedValueOnce(new Error('unavailable'))
    renderMovementsPage()
    await user.click(await screen.findByText('Ahmed Ali'))
    const dialog = within(await screen.findByRole('dialog'))
    const retry = await dialog.findByRole('button', { name: i18n.t('common.retry') })
    expect(dialog.queryByText(i18n.t('vehicles.movements.firstUse'))).not.toBeInTheDocument()
    expect(dialog.getByRole('button', { name: /Record return/i })).toBeEnabled()
    await user.click(retry)
    expect(await dialog.findByText(i18n.t('vehicles.movements.noPreviousReturn'))).toBeVisible()
    expect(dialog.getByText(i18n.t('vehicles.movements.firstUse'))).toBeVisible()
  })

  it.each([false, true])('opens the active record from its driver, then hands off to return (mobile=%s)', async (mobile) => {
    mobileViewport.value = mobile
    const user = userEvent.setup()
    renderMovementsPage()
    await user.click(await screen.findByText('Ahmed Ali'))
    const sheet = within(await screen.findByRole('dialog'))
    expect(sheet.getByText(OPEN_MOVEMENT.checkout_notes!)).toBeVisible()
    const startReturn = sheet.getByRole('button', { name: /Record return/i })
    await waitFor(() => expect(startReturn).toBeEnabled())
    await user.click(startReturn)
    expect(await screen.findByLabelText(/Return odometer/i)).toBeVisible()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(api.returnVehicleMovement).not.toHaveBeenCalled()
  })

  it('removes return when another operator has already returned the selected movement', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicleMovement).mockResolvedValue({
      ...OPEN_MOVEMENT, status: 'returned', returned_at: '2026-12-10T06:00:00Z',
      return_odometer_km: 15240, distance_km: 40, return_notes: 'Received by second operator',
    })
    renderMovementsPage()
    await user.click(await screen.findByRole('button', { name: /Details · 14/i }))
    const sheet = within(await screen.findByRole('dialog'))
    expect(await sheet.findByText('Received by second operator')).toBeVisible()
    expect(sheet.queryByRole('button', { name: /Record return/i })).not.toBeInTheDocument()
    await waitFor(() => expect(api.listVehicles).toHaveBeenCalledTimes(2))
  })

  it('fetches active movement by ID independently of filtered history, shows checkout fuel & notes, and reveals damage diagram only when damage is reported', async () => {
    const user = userEvent.setup()
    // History list is empty (e.g. filtered to another query), yet quick counter still returns the active vehicle by ID.
    vi.mocked(api.listVehicleMovements).mockResolvedValue([])
    vi.mocked(api.getVehicleMovement).mockResolvedValue(OPEN_MOVEMENT)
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

    const plateInput = await screen.findByLabelText(/Find vehicle by plate/i)
    // Match using Persian digits without separator (`۱۴۵۸۲۱۶`).
    await user.type(plateInput, '۱۴۵۸۲۱۶')
    const matchesList = await screen.findByRole('list', { name: /Matching vehicles/i })
    await user.click(
      within(matchesList).getByRole('button', { name: /Record return · 14 \\ 58216/i }),
    )

    const dialog = await screen.findByRole('dialog')
    await waitFor(() => {
      expect(api.getVehicleMovement).toHaveBeenCalledWith(11)
    })

    // Receiver summary shows departure odometer, departure fuel, and checkout notes.
    expect(within(dialog).getByText('15,200')).toBeInTheDocument()
    expect(within(dialog).getByText('Morning patrol — spare key in glovebox')).toBeInTheDocument()
    const summarySection = within(dialog).getByRole('region', { name: /Check-out details/i })
    expect(within(summarySection).getByText('Full')).toBeInTheDocument()

    // Diagram and textual zone selector are hidden by default (reduced common-path friction).
    expect(dialog.querySelector('[data-diagram-orientation="physical"]')).toBeNull()
    expect(within(dialog).queryByRole('group', { name: 'Right side' })).not.toBeInTheDocument()

    // Enter return odometer in Persian digits and verify live distance driven (125 km).
    const returnOdometer = within(dialog).getByLabelText(/Return odometer/i)
    await user.type(returnOdometer, '۱۵٬۳۲۵')
    expect(within(dialog).getByText('125')).toBeInTheDocument()

    // Choose fuel (with arrow-key navigation) and cleanliness, but omit condition -> explicit choice required.
    await user.click(within(dialog).getByRole('radio', { name: /^Quarter/i }))
    await user.keyboard('{ArrowRight}')
    expect(within(dialog).getByRole('radio', { name: /Half/i })).toBeChecked()
    await user.click(within(dialog).getByRole('radio', { name: /Acceptable/i }))
    await user.click(within(dialog).getByRole('button', { name: /Save return/i }))
    expect(within(dialog).getByRole('alert')).toHaveTextContent(/no damage or mark affected/i)

    // Selecting "No damage" keeps the diagram hidden.
    await user.click(within(dialog).getByRole('radio', { name: /No damage/i }))
    expect(dialog.querySelector('[data-diagram-orientation="physical"]')).toBeNull()

    // Selecting "Damage noted" reveals both diagram and accessible textual zone buttons.
    await user.click(within(dialog).getByRole('radio', { name: /Damage noted/i }))
    expect(dialog.querySelector('[data-diagram-orientation="physical"]')).not.toBeNull()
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
    // Damaged return now stays open on the post-return step suggesting an accident report;
    // clicking Done dismisses it, clears the plate search, and restores focus.
    const postReturnDialog = await screen.findByRole('dialog')
    expect(
      within(postReturnDialog).getByRole('button', { name: /Start accident report/i }),
    ).toBeInTheDocument()
    await user.click(within(postReturnDialog).getByRole('button', { name: /^Done$/i }))
    await waitFor(() => {
      expect(plateInput).toHaveValue('')
      expect(plateInput).toHaveFocus()
    })
  })

  it('displays both fuel readings and "Not recorded" for legacy trips in history, receiver summary, and details', async () => {
    const user = userEvent.setup()
    const legacyOpenMovement: VehicleMovementRead = {
      ...OPEN_MOVEMENT,
      checkout_fuel_level: null,
      checkout_notes: null,
    }
    vi.mocked(api.listVehicleMovements).mockResolvedValue([
      legacyOpenMovement,
      RETURNED_LEGACY_MOVEMENT,
    ])
    vi.mocked(api.getVehicleMovement).mockImplementation(async (id) =>
      id === legacyOpenMovement.id ? legacyOpenMovement : RETURNED_LEGACY_MOVEMENT,
    )

    renderMovementsPage()

    const table = await screen.findByRole('table')
    // Legacy rows show "Not recorded" for checkout fuel and recorded return fuel on returned row.
    expect(within(table).getAllByText('Not recorded').length).toBeGreaterThanOrEqual(2)
    expect(within(table).getByText(/Fuel in: Three quarters/i)).toBeInTheDocument()

    // Movement detail dialog shows "Not recorded" for checkout fuel and recorded return fuel.
    await user.click(within(table).getByRole('button', { name: /View · 10 \\ 36348/i }))
    const detailDialog = await screen.findByRole('dialog')
    expect(within(detailDialog).getByText('Not recorded')).toBeInTheDocument()
    expect(within(detailDialog).getByText('Three quarters (3/4)')).toBeInTheDocument()
    await user.click(within(detailDialog).getAllByRole('button', { name: 'Close' })[0])

    // Receiver summary in Return dialog shows "Not recorded" for legacy checkout fuel.
    await user.click(within(table).getByRole('button', { name: /Record return · 14 \\ 58216/i }))
    const returnDialog = await screen.findByRole('dialog')
    const summarySection = within(returnDialog).getByRole('region', { name: /Check-out details/i })
    expect(within(summarySection).getByText('Not recorded')).toBeInTheDocument()
  })

  it('handles concurrent already-returned conflict visibly on load by ID and refreshes status', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicleMovement).mockResolvedValue({
      ...OPEN_MOVEMENT,
      status: 'returned',
      returned_at: '2026-12-10T05:00:00Z',
      return_odometer_km: 15250,
    })

    renderMovementsPage()

    const plateInput = await screen.findByLabelText(/Find vehicle by plate/i)
    await user.type(plateInput, '14/58216')
    const matchesList = await screen.findByRole('list', { name: /Matching vehicles/i })
    await user.click(
      within(matchesList).getByRole('button', { name: /Record return · 14 \\ 58216/i }),
    )

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already been returned/i)
    expect(within(dialog).getByRole('button', { name: /Save return/i })).toBeDisabled()
    // Fleet & movements refresh triggered automatically on conflict
    await waitFor(() => {
      expect(vi.mocked(api.listVehicles).mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })

  it('keeps fixed vehicle identity on checkout conflict and never falls back to another vehicle on refetch', async () => {
    const user = userEvent.setup()
    vi.mocked(api.checkoutVehicle).mockRejectedValueOnce(
      new ApiError(409, 'VEHICLE_ALREADY_CHECKED_OUT', 'Already out'),
    )
    // After conflict refresh, vehicle 102 is now checked out while 103 & 104 remain available.
    vi.mocked(api.listVehicles)
      .mockResolvedValueOnce(VEHICLES)
      .mockResolvedValue(
        VEHICLES.map((v) =>
          v.id === 102 ? { ...v, availability_status: 'out', active_movement_id: 99 } : v,
        ),
      )

    renderMovementsPage()

    const plateInput = await screen.findByLabelText(/Find vehicle by plate/i)
    await user.type(plateInput, '36348')
    const matchesList = await screen.findByRole('list', { name: /Matching vehicles/i })
    await user.click(
      within(matchesList).getByRole('button', { name: /Check out · 10 \\ 36348/i }),
    )

    const dialog = await screen.findByRole('dialog')
    const employeeSearch = within(dialog).getByRole('combobox')
    await user.click(employeeSearch)
    await user.type(employeeSearch, 'Salem')
    await user.click(await screen.findByRole('option', { name: /Salem Mohamed/i }))
    await user.click(within(dialog).getByRole('radio', { name: /Full/i }))
    await user.click(within(dialog).getByRole('button', { name: /Record check-out/i }))

    // Conflict surfaces visibly, locked vehicle stays `10 \ 36348` (never falls back to `7 \ 58216`), and submit disables after refresh.
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/already checked out/i)
    expect(within(dialog).getByText('10 \\ 36348')).toBeInTheDocument()
    expect(within(dialog).queryByText('7 \\ 58216')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: /Record check-out/i })).toBeDisabled()
    })
  })

  it('prevents stale async getVehicleMovement results when switching return selection', async () => {
    const user = userEvent.setup()
    const secondOutVehicle: VehicleListItem = {
      ...VEHICLES[1],
      availability_status: 'out',
      active_movement_id: 22,
      active_movement_employee_id: 'G1002',
      active_movement_employee_name_en: 'Salem Mohamed',
      active_movement_employee_name_ar: 'سالم محمد',
      active_movement_checked_out_at: '2026-12-10T05:00:00Z',
      active_movement_odometer_km: 22100,
    }
    const secondOpenMovement: VehicleMovementRead = {
      ...OPEN_MOVEMENT,
      id: 22,
      vehicle_id: 102,
      employee_id: 'G1002',
      employee_name_en: 'Salem Mohamed',
      employee_name_ar: 'سالم محمد',
      checkout_odometer_km: 22100,
      checkout_fuel_level: 'quarter',
      checkout_notes: 'Second vehicle note',
      vehicle_plate_label: '10 \\ 36348',
      vehicle_type_en: 'Nissan Patrol',
      vehicle_type_ar: 'نيسان باترول',
    }
    vi.mocked(api.listVehicles).mockResolvedValue([VEHICLES[0], secondOutVehicle])

    let resolveFirst!: (value: VehicleMovementRead) => void
    vi.mocked(api.getVehicleMovement).mockImplementation((id) => {
      if (id === 11) {
        return new Promise<VehicleMovementRead>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve(secondOpenMovement)
    })

    renderMovementsPage()

    const plateInput = await screen.findByLabelText(/Find vehicle by plate/i)
    // Open Return for vehicle 101 (movement 11 — slow network)
    await user.type(plateInput, '14/58216')
    await user.click(
      within(await screen.findByRole('list', { name: /Matching vehicles/i })).getByRole('button', {
        name: /Record return · 14 \\ 58216/i,
      }),
    )
    const firstDialog = await screen.findByRole('dialog')
    expect(within(firstDialog).getByText('14 \\ 58216')).toBeInTheDocument()

    // Close and immediately open Return for vehicle 102 (movement 22 — resolves fast)
    await user.click(within(firstDialog).getByRole('button', { name: 'Cancel' }))
    await user.clear(plateInput)
    await user.type(plateInput, '36348')
    await user.click(
      within(await screen.findByRole('list', { name: /Matching vehicles/i })).getByRole('button', {
        name: /Record return · 10 \\ 36348/i,
      }),
    )
    const secondDialog = await screen.findByRole('dialog')
    expect(await within(secondDialog).findByText('Second vehicle note')).toBeInTheDocument()

    // Late resolution of movement 11 must not overwrite movement 22's dialog
    resolveFirst(OPEN_MOVEMENT)
    await waitFor(() => {
      expect(within(secondDialog).getByText('10 \\ 36348')).toBeInTheDocument()
      expect(within(secondDialog).getByText('Second vehicle note')).toBeInTheDocument()
      expect(
        within(secondDialog).queryByText('Morning patrol — spare key in glovebox'),
      ).not.toBeInTheDocument()
    })
  })

  it('supports Arabic UI with Arabic-Indic search, localized site/type, and legacy labels', async () => {
    await i18n.changeLanguage('ar')
    const user = userEvent.setup()

    renderMovementsPage()

    const plateInput = await screen.findByLabelText(/البحث عن مركبة برقم اللوحة/i)
    await user.type(plateInput, '٠٥/٤٢١')

    const matchesList = await screen.findByRole('list', { name: /المركبات المطابقة/i })
    expect(within(matchesList).getByText('05 \\ 00421')).toBeInTheDocument()
    expect(within(matchesList).getByText('فورد رينجر')).toBeInTheDocument()
    expect(within(matchesList).getByText(/مشروع مصفح/)).toBeInTheDocument()
    expect(
      within(matchesList).getByRole('button', { name: /تسليم مركبة · 05 \\ 00421/i }),
    ).toBeInTheDocument()

    // Legacy returned row shows Arabic "غير مسجل" for missing departure fuel
    const table = await screen.findByRole('table')
    expect(within(table).getByText('غير مسجل')).toBeInTheDocument()
  })

  it('hides quick handover counter and return actions for view-only users while preserving read-only inspection', async () => {
    capabilities.edit = false
    const user = userEvent.setup()

    renderMovementsPage()

    expect(await screen.findByText('10 \\ 36348')).toBeInTheDocument()
    expect(screen.queryByLabelText(/Find vehicle by plate/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Check out/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Record return/i })).not.toBeInTheDocument()

    // History search remains available to view-only users.
    expect(screen.getByLabelText(/Search by plate, vehicle, or employee/i)).toBeInTheDocument()

    // Inspect returned record and verify persisted damaged zones + read-only diagram.
    await user.click(screen.getByRole('button', { name: /View · 10 \\ 36348/i }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Light scratch on left door')).toBeInTheDocument()
    expect(within(dialog).getByText('Not recorded')).toBeInTheDocument()
    expect(dialog.querySelector('[data-zone="front_bumper"]')).toHaveAttribute(
      'data-selected',
      'true',
    )
    expect(dialog.querySelector('[data-zone="left_front_door"]')).toHaveAttribute(
      'data-selected',
      'true',
    )
  })

  it('renders mobile quick lookup and stacked cards, and surfaces server conflict errors cleanly', async () => {
    mobileViewport.value = true
    const user = userEvent.setup()
    vi.mocked(api.returnVehicleMovement).mockRejectedValue(
      new ApiError(409, 'VEHICLE_MOVEMENT_ALREADY_RETURNED', 'Already returned'),
    )

    renderMovementsPage()

    expect(await screen.findByText('14 \\ 58216')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    // Mobile cards show legacy "Not recorded" and departure fuel.
    expect(screen.getByText('Not recorded')).toBeInTheDocument()
    expect(screen.getAllByText(/Fuel out:/i)).toHaveLength(2)

    // Quick lookup works cleanly on mobile viewport too.
    const plateInput = screen.getByLabelText(/Find vehicle by plate/i)
    await user.type(plateInput, '36348')
    const matchesList = await screen.findByRole('list', { name: /Matching vehicles/i })
    expect(
      within(matchesList).getByRole('button', { name: /Check out · 10 \\ 36348/i }),
    ).toBeInTheDocument()

    // Record return from mobile card -> server 409 conflict surfaces visibly and refreshes status.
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
