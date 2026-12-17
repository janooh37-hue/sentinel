import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api } from '@/lib/api'
import type {
  VehicleAccidentRead,
  VehicleFileRead,
  VehicleListItem,
  VehicleMovementRead,
  VehicleRead,
  VehicleSiteRead,
} from '@/lib/api'
import i18n from '@/lib/i18n'

const capabilityState = {
  caps: new Set<string>(['vehicles.view', 'vehicles.edit']),
}

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (cap: string) => capabilityState.caps.has(cap),
    isLoading: false,
  }),
}))

vi.mock('@/lib/useIsMobile', () => ({
  useIsMobile: () => false,
}))

import { AccidentDialog } from './components/AccidentDialog'
import { MovementDetailDialog } from './components/MovementDetailDialog'
import { ReturnVehicleDialog } from './components/ReturnVehicleDialog'
import { VehicleDetailPage } from './VehicleDetailPage'
import { VehicleMovementsPage } from './VehicleMovementsPage'

const SITE: VehicleSiteRead = {
  id: 1,
  name_ar: 'المقر الرئيسي',
  name_en: 'Main HQ',
  active: true,
  vehicle_count: 1,
}

const VEHICLE_OUT: VehicleListItem = {
  id: 101,
  plate_code: '14',
  plate_number: '58216',
  plate_label: '14 \\ 58216',
  traffic_code: '1180021637',
  type_ar: 'تويوتا كامري',
  type_en: 'Toyota Camry',
  class_ar: 'مركبة خفيفة',
  class_en: 'Light vehicle',
  vin: 'JTDBR32E720012345',
  site_id: 1,
  license_start: '2026-01-01',
  license_expiry: '2027-01-01',
  expiry_status: 'valid',
  days_to_expiry: 365,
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
  active_movement_checkout_fuel_level: 'full',
  last_movement_odometer_km: 15200,
}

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
  checkout_notes: 'Morning patrol',
  checked_out_by_actor: 'ops@test.ae',
  returned_at: null,
  return_odometer_km: null,
  distance_km: null,
  fuel_level: null,
  cleanliness: null,
  condition_status: null,
  damage_zones: [],
  damage_photos: [],
  accident_id: null,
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

const VEHICLE_DETAIL_OUT: VehicleRead = {
  ...VEHICLE_OUT,
  contract_note_ar: null,
  contract_note_en: null,
  fines: [],
  renewals: [],
  accidents: [],
  maintenance: [],
  photos: [],
  license_files: [],
  certificates: [],
  movements: [OPEN_MOVEMENT],
}

const PHOTO_1: VehicleFileRead = {
  id: 901,
  kind: 'damage',
  label_ar: null,
  label_en: null,
  original_name: 'bumper-scratch.png',
  media_type: 'image/png',
  url: '/api/v1/vehicles/101/files/901',
  expiry_date: null,
  is_historical: false,
  superseded_by_file_id: null,
}

const PHOTO_2: VehicleFileRead = {
  id: 902,
  kind: 'damage',
  label_ar: null,
  label_en: null,
  original_name: 'door-dent.jpg',
  media_type: 'image/jpeg',
  url: '/api/v1/vehicles/101/files/902',
  expiry_date: null,
  is_historical: false,
  superseded_by_file_id: null,
}

const DAMAGED_RETURNED_MOVEMENT: VehicleMovementRead = {
  ...OPEN_MOVEMENT,
  id: 12,
  status: 'returned',
  returned_at: '2026-12-10T06:30:00Z',
  return_odometer_km: 15340,
  distance_km: 140,
  fuel_level: 'three_quarters',
  cleanliness: 'acceptable',
  condition_status: 'damaged',
  damage_zones: ['front_bumper', 'right_front_door'],
  damage_photos: [PHOTO_1],
  accident_id: null,
  return_notes: 'Deep scratch along bumper edge',
  returned_by_actor: 'ops@test.ae',
}

function makeWrapper(initialEntry = '/vehicles/movements') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return {
    client,
    Wrapper({ children }: { children: React.ReactNode }) {
      return (
        <QueryClientProvider client={client}>
          <I18nextProvider i18n={i18n}>
            <MemoryRouter initialEntries={[initialEntry]}>{children}</MemoryRouter>
          </I18nextProvider>
        </QueryClientProvider>
      )
    },
  }
}

beforeEach(async () => {
  vi.restoreAllMocks()
  capabilityState.caps = new Set(['vehicles.view', 'vehicles.edit'])
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'listVehicles').mockResolvedValue([VEHICLE_OUT])
  vi.spyOn(api, 'getVehicle').mockResolvedValue(VEHICLE_DETAIL_OUT)
  vi.spyOn(api, 'listVehicleSites').mockResolvedValue([SITE])
  vi.spyOn(api, 'listVehicleMovements').mockResolvedValue([OPEN_MOVEMENT])
  vi.spyOn(api, 'getVehicleMovement').mockResolvedValue(OPEN_MOVEMENT)
  vi.spyOn(api, 'getVehicleEmployee').mockResolvedValue({
    id: 'G1001',
    name_en: 'Ahmed Ali',
    name_ar: 'أحمد علي',
  })
  vi.spyOn(api, 'searchVehicleEmployees').mockResolvedValue({
    items: [{ id: 'G1001', name_en: 'Ahmed Ali', name_ar: 'أحمد علي' }],
    total: 1,
    limit: 50,
    offset: 0,
  })
  vi.spyOn(api, 'vehiclesSummary').mockResolvedValue({
    vehicles: 1,
    fines_count: 0,
    fines_amount_fils: 0,
    black_points: 0,
    license_attention: 0,
    insurance_attention: 0,
    open_accidents: 0,
    maintenance_due: 0,
    active_sites: 1,
    notify_days: 30,
    maintenance_contractor_id: null,
    maintenance_contractor_name: null,
    vehicles_out: 1,
  })
})

describe('Vehicle movement damage photos & accident report handoff', () => {
  it('keeps the quick no-damage return path unchanged without photo controls or post-return handoff', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const onReturned = vi.fn()
    const returnSpy = vi.spyOn(api, 'returnVehicleMovement').mockResolvedValue({
      ...OPEN_MOVEMENT,
      status: 'returned',
      returned_at: '2026-12-10T06:00:00Z',
      return_odometer_km: 15250,
      distance_km: 50,
      fuel_level: 'full',
      cleanliness: 'clean',
      condition_status: 'no_damage',
      damage_zones: [],
      damage_photos: [],
    })
    const uploadSpy = vi.spyOn(api, 'uploadVehicleMovementPhoto')

    const { Wrapper } = makeWrapper()
    render(
      <Wrapper>
        <ReturnVehicleDialog
          open
          onOpenChange={onOpenChange}
          movementId={11}
          movement={OPEN_MOVEMENT}
          vehicle={VEHICLE_OUT}
          onReturned={onReturned}
          onStartAccidentReport={vi.fn()}
        />
      </Wrapper>,
    )

    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/Return odometer/i), '15250')
    await user.click(within(dialog).getByRole('radio', { name: /^Full$/i }))
    await user.click(within(dialog).getByRole('radio', { name: /^Clean$/i }))
    await user.click(within(dialog).getByRole('radio', { name: /No damage/i }))

    expect(within(dialog).queryByRole('button', { name: /Take photo/i })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: /Choose photos/i })).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /Save return/i }))

    await waitFor(() => {
      expect(returnSpy).toHaveBeenCalledTimes(1)
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(onReturned).toHaveBeenCalledTimes(1)
    })
    expect(uploadSpy).not.toHaveBeenCalled()
  })

  it('keeps a deep-linked checkout draft visible when another operator takes the vehicle', async () => {
    const user = userEvent.setup()
    const vehicle = VEHICLE_DETAIL_OUT
    vi.spyOn(api, 'getVehicle')
      .mockResolvedValueOnce({ ...vehicle, availability_status: 'available', active_movement_id: null, movements: [] })
      .mockResolvedValue(vehicle)
    vi.spyOn(api, 'checkoutVehicle').mockRejectedValue(
      new ApiError(409, 'VEHICLE_ALREADY_CHECKED_OUT', 'Already out'),
    )
    const { Wrapper } = makeWrapper('/vehicles/101?action=checkout')
    render(
      <Wrapper>
        <Routes>
          <Route path="/vehicles/:id" element={<VehicleDetailPage />} />
        </Routes>
      </Wrapper>,
    )
    const dialog = within(await screen.findByRole('dialog'))
    await user.type(dialog.getByRole('combobox'), 'Ahmed')
    await user.click(await screen.findByRole('option', { name: /Ahmed Ali/i }))
    await user.click(dialog.getByRole('radio', { name: /^Full$/i }))
    await user.type(dialog.getByLabelText(/Check-out note/i), 'Spare key')
    await user.click(dialog.getByRole('button', { name: /Record check-out/i }))

    expect(await screen.findByText(/^Record return$/i)).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(dialog.getByRole('alert')).toHaveTextContent(/already checked out/i)
    expect(dialog.getByLabelText(/Check-out note/i)).toHaveValue('Spare key')
    expect(dialog.getByRole('button', { name: /Record check-out/i })).toBeDisabled()
  })

  it('keeps a deep-linked return open after fleet refresh and retries only failed photos without replaying return', async () => {
    const user = userEvent.setup()
    const returnedDamaged: VehicleMovementRead = {
      ...DAMAGED_RETURNED_MOVEMENT,
      id: 11,
      damage_photos: [],
    }
    const vehicle = VEHICLE_DETAIL_OUT
    const getVehicle = vi.spyOn(api, 'getVehicle').mockResolvedValue(vehicle)
    const returnSpy = vi.spyOn(api, 'returnVehicleMovement').mockImplementation(async () => {
      getVehicle.mockResolvedValue({
        ...vehicle, availability_status: 'available', active_movement_id: null, movements: [returnedDamaged],
      })
      vi.mocked(api.getVehicleMovement).mockResolvedValue(returnedDamaged)
      return returnedDamaged
    })
    let secondAttempts = 0
    const uploadSpy = vi
      .spyOn(api, 'uploadVehicleMovementPhoto')
      .mockImplementation(async (_movementId, file) => {
        if (file.name === 'bumper-scratch.png') return PHOTO_1
        secondAttempts += 1
        if (secondAttempts === 1) {
          throw new ApiError(422, 'VEHICLE_PHOTO_INVALID', 'Invalid image')
        }
        return PHOTO_2
      })

    const { Wrapper } = makeWrapper('/vehicles/101?action=return')
    render(
      <Wrapper>
        <Routes>
          <Route path="/vehicles/:id" element={<VehicleDetailPage />} />
        </Routes>
      </Wrapper>,
    )

    const dialog = await screen.findByRole('dialog')
    await user.type(within(dialog).getByLabelText(/Return odometer/i), '15340')
    await user.click(within(dialog).getByRole('radio', { name: /Three quarters/i }))
    await user.click(within(dialog).getByRole('radio', { name: /Acceptable/i }))
    await user.click(within(dialog).getByRole('radio', { name: /Damage noted/i }))

    const centerGroup = within(dialog).getByRole('group', { name: /Front, roof/i })
    await user.click(within(centerGroup).getByRole('button', { name: 'Front bumper' }))

    // Verify phone-friendly camera capture input + multi-select library input exist.
    const fileInputs = dialog.querySelectorAll('input[type="file"]')
    expect(fileInputs).toHaveLength(2)
    expect(fileInputs[0]).toHaveAttribute('capture', 'environment')
    expect(fileInputs[1]).toHaveAttribute('multiple')

    const file1 = new File(['png-1'], 'bumper-scratch.png', { type: 'image/png' })
    const file2 = new File(['jpg-2'], 'door-dent.jpg', { type: 'image/jpeg' })
    fireEvent.change(fileInputs[1], { target: { files: [file1, file2] } })

    expect(within(dialog).getByText('bumper-scratch.png')).toBeInTheDocument()
    expect(within(dialog).getByText('door-dent.jpg')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /Save return/i }))

    // Clearly distinguishes saved return from failed photo #2, while photo #1 is persisted.
    expect(await screen.findByText(/^Check out$/i)).toBeInTheDocument()
    expect(await within(dialog).findByText(/Vehicle return recorded\./i)).toBeInTheDocument()
    expect(
      await within(dialog).findByText(/Return saved, but some photographs failed to upload/i),
    ).toBeInTheDocument()
    expect(within(dialog).getByAltText('bumper-scratch.png')).toBeInTheDocument()

    const retryBtn = await within(dialog).findByRole('button', { name: /Retry failed upload \(1\)/i })
    await user.click(retryBtn)

    await waitFor(() => {
      expect(within(dialog).getByAltText('door-dent.jpg')).toBeInTheDocument()
      expect(
        within(dialog).queryByText(/Return saved, but some photographs failed to upload/i),
      ).not.toBeInTheDocument()
    })

    // Return endpoint was NEVER replayed; upload called once for file1 and twice for file2.
    expect(returnSpy).toHaveBeenCalledTimes(1)
    expect(uploadSpy).toHaveBeenCalledTimes(3)
    expect(uploadSpy).toHaveBeenNthCalledWith(3, 11, file2)
  })

  it.each(['matching', 'different'] as const)('checks a %s saved return after a lost response before attaching retained photos', async (result) => {
    const user = userEvent.setup()
    const save = vi.spyOn(api, 'returnVehicleMovement').mockImplementation(async (id, body) => {
      vi.mocked(api.getVehicleMovement).mockResolvedValue({
        ...OPEN_MOVEMENT,
        ...body,
        id,
        status: 'returned',
        damage_zones: result === 'matching' ? body.damage_zones : ['roof'],
      })
      throw new TypeError('Connection lost')
    })
    const upload = vi.spyOn(api, 'uploadVehicleMovementPhoto')
      .mockResolvedValueOnce(PHOTO_1)
      .mockResolvedValueOnce(PHOTO_2)
    const { Wrapper } = makeWrapper()
    render(
      <Wrapper>
        <ReturnVehicleDialog open movement={OPEN_MOVEMENT} vehicle={VEHICLE_OUT} onOpenChange={vi.fn()} />
      </Wrapper>,
    )
    const dialog = await screen.findByRole('dialog')
    const form = within(dialog)
    await user.type(form.getByLabelText(/Return odometer/i), '15340')
    for (const name of ['Full', 'Clean', 'Damage noted']) {
      await user.click(form.getByRole('radio', { name }))
    }
    await user.click(form.getByRole('button', { name: 'Front bumper' }))
    const files = [new File(['a'], 'a.png', { type: 'image/png' }), new File(['b'], 'b.png', { type: 'image/png' })]
    await user.upload(dialog.querySelector('input[type=file][multiple]')!, files)
    await user.click(form.getByRole('button', { name: /Save return/i }))
    const attach = { name: /Attach photos to return/i }
    if (result === 'different') {
      await form.findByText(/already been returned|already returned/i)
      expect(form.queryByRole('button', attach)).not.toBeInTheDocument()
      expect(form.getByRole('button', { name: /Save return/i })).toBeDisabled()
      expect(upload).not.toHaveBeenCalled()
      return
    }
    const confirm = await form.findByRole('button', attach)
    expect(upload).not.toHaveBeenCalled()
    await user.click(confirm)
    expect(await form.findByAltText('door-dent.jpg')).toBeVisible()
    expect(upload).toHaveBeenCalledWith(11, files[0])
    expect(upload).toHaveBeenCalledWith(11, files[1])
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('supports delayed photo append and persistence across close/reopen, and hides edit/report actions for viewers and archived vehicles', async () => {
    const user = userEvent.setup()
    let currentPhotos: VehicleFileRead[] = []
    vi.spyOn(api, 'getVehicleMovement').mockImplementation(async () => ({
      ...DAMAGED_RETURNED_MOVEMENT,
      damage_photos: currentPhotos,
    }))
    const uploadSpy = vi
      .spyOn(api, 'uploadVehicleMovementPhoto')
      .mockImplementation(async () => {
        currentPhotos = [PHOTO_1]
        return PHOTO_1
      })

    const { Wrapper } = makeWrapper()
    const { unmount } = render(
      <Wrapper>
        <MovementDetailDialog
          open
          onOpenChange={vi.fn()}
          movement={{ ...DAMAGED_RETURNED_MOVEMENT, damage_photos: [] }}
          canEdit
          onStartAccidentReport={vi.fn()}
        />
      </Wrapper>,
    )

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/No damage photographs attached yet/i)).toBeInTheDocument()
    const libraryInput = dialog.querySelector('input[type="file"][multiple]') as HTMLInputElement
    fireEvent.change(libraryInput, {
      target: { files: [new File(['png'], 'bumper-scratch.png', { type: 'image/png' })] },
    })

    await waitFor(() => {
      expect(uploadSpy).toHaveBeenCalledWith(12, expect.any(File))
      expect(within(dialog).getByAltText('bumper-scratch.png')).toBeInTheDocument()
    })

    // Reopen fresh MovementDetailDialog as a viewer: sees persisted photo, no edit controls.
    unmount()
    const { Wrapper: ViewerWrapper } = makeWrapper()
    const { unmount: unmountViewer } = render(
      <ViewerWrapper>
        <MovementDetailDialog
          open
          onOpenChange={vi.fn()}
          movement={{ ...DAMAGED_RETURNED_MOVEMENT, damage_photos: [] }}
          canEdit={false}
          onStartAccidentReport={vi.fn()}
        />
      </ViewerWrapper>,
    )

    const viewerDialog = await screen.findByRole('dialog')
    expect(await within(viewerDialog).findByAltText('bumper-scratch.png')).toBeInTheDocument()
    expect(within(viewerDialog).queryByRole('button', { name: /Take photo/i })).not.toBeInTheDocument()
    expect(within(viewerDialog).queryByRole('button', { name: /Choose photos/i })).not.toBeInTheDocument()
    expect(
      within(viewerDialog).queryByRole('button', { name: /Start accident report/i }),
    ).not.toBeInTheDocument()

    // Archived vehicle with editor capability: read-only photos + linked accident visible, write actions hidden.
    unmountViewer()
    const archivedMovement: VehicleMovementRead = {
      ...DAMAGED_RETURNED_MOVEMENT,
      vehicle_archived: true,
      damage_photos: [PHOTO_1],
      accident_id: 55,
    }
    vi.spyOn(api, 'getVehicleMovement').mockResolvedValue(archivedMovement)
    const { Wrapper: ArchivedWrapper } = makeWrapper()
    render(
      <ArchivedWrapper>
        <MovementDetailDialog
          open
          onOpenChange={vi.fn()}
          movement={archivedMovement}
          canEdit
          onStartAccidentReport={vi.fn()}
        />
      </ArchivedWrapper>,
    )
    const archDialog = await screen.findByRole('dialog')
    expect(within(archDialog).getByAltText('bumper-scratch.png')).toBeInTheDocument()
    expect(within(archDialog).getByRole('link', { name: /View accident report/i })).toHaveAttribute(
      'href',
      '/vehicles/101?tab=accidents&accident=55',
    )
    expect(within(archDialog).queryByRole('button', { name: /Take photo/i })).not.toBeInTheDocument()
    expect(
      within(archDialog).queryByRole('button', { name: /Start accident report/i }),
    ).not.toBeInTheDocument()
    void user
  })

  it('reuses an upload only for the same vehicle when retrying a failed standalone accident report', async () => {
    const user = userEvent.setup()
    vi.mocked(api.listVehicles).mockResolvedValue([
      VEHICLE_OUT,
      { ...VEHICLE_OUT, id: 102, plate_number: '90210', plate_label: '14 \\ 90210' },
    ])
    const upload = vi.spyOn(api, 'uploadVehicleFile')
      .mockResolvedValueOnce({ ...PHOTO_1, kind: 'accident' })
      .mockResolvedValueOnce({ ...PHOTO_2, kind: 'accident' })
    const create = vi.spyOn(api, 'createVehicleAccident')
      .mockRejectedValue(new ApiError(422, 'VALIDATION_ERROR', 'Invalid report'))
    const { Wrapper } = makeWrapper()
    render(<Wrapper><AccidentDialog open vehicle={null} onOpenChange={vi.fn()} /></Wrapper>)
    const dialog = await screen.findByRole('dialog')
    await user.type(await within(dialog).findByLabelText(/^Location/i), 'West Yard')
    await user.type(within(dialog).getByLabelText(/^Description/i), 'Bumper scratch')
    const file = new File(['png'], 'scene.png', { type: 'image/png' })
    await user.upload(dialog.querySelector('input[type="file"]')!, file)
    const save = within(dialog).getByRole('button', { name: /^Save$/i })
    await user.click(save)
    await waitFor(() => expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ vehicle_id: 101, photo_file_ids: [901] }),
    ))
    await user.click(save)
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2))
    expect(upload).toHaveBeenCalledTimes(1)

    await user.click(within(dialog).getByRole('combobox', { name: /Vehicle/i }))
    await user.click(await screen.findByRole('option', { name: /90210/ }))
    await user.click(save)
    await waitFor(() => expect(create).toHaveBeenCalledTimes(3))
    expect(upload).toHaveBeenNthCalledWith(2, 102, 'accident', file)
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ vehicle_id: 102, photo_file_ids: [902] }),
    )

    await user.click(within(dialog).getByRole('combobox', { name: /Vehicle/i }))
    await user.click(await screen.findByRole('option', { name: /58216/ }))
    await user.click(save)
    await waitFor(() => expect(create).toHaveBeenCalledTimes(4))
    expect(upload).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenLastCalledWith(
      expect.objectContaining({ vehicle_id: 101, photo_file_ids: [901] }),
    )
  })

  it('opens AccidentDialog in one step from movement with prefilled facts, requires incident confirmation, reuses photos by reference, and handles duplicate 409', async () => {
    const user = userEvent.setup()
    vi.spyOn(api, 'listVehicleMovements').mockResolvedValue([DAMAGED_RETURNED_MOVEMENT])
    vi.spyOn(api, 'getVehicleMovement').mockResolvedValue(DAMAGED_RETURNED_MOVEMENT)
    const uploadVehicleFileSpy = vi.spyOn(api, 'uploadVehicleFile')
    const createAccidentSpy = vi.spyOn(api, 'createVehicleAccident').mockResolvedValue({
      id: 77,
      vehicle_id: 101,
      employee_id: 'G1001',
      employee_name_ar: 'أحمد علي',
      employee_name_en: 'Ahmed Ali',
      date: '2026-12-10',
      time: '08:15',
      location_ar: null,
      location_en: 'North Gate',
      description_ar: null,
      description_en: 'Confirmed description',
      police_ref: null,
      status: 'open',
      photo_file_ids: [901],
      photos: [PHOTO_1],
      letter_book_id: null,
      movement_id: 12,
      created_at: '2026-12-10T07:00:00Z',
      updated_at: null,
      vehicle_plate_label: '14 \\ 58216',
      vehicle_type_ar: 'تويوتا كامري',
      vehicle_type_en: 'Toyota Camry',
      vehicle_vin: 'JTDBR32E720012345',
      vehicle_site_id: 1,
    })

    const { Wrapper } = makeWrapper('/vehicles/movements')
    render(
      <Wrapper>
        <VehicleMovementsPage />
      </Wrapper>,
    )

    // Open saved damaged movement detail and click "Start accident report" in one step.
    await user.click(await screen.findByRole('button', { name: /View · 14 \\ 58216/i }))
    const detailDialog = await screen.findByRole('dialog')
    await user.click(within(detailDialog).getByRole('button', { name: /Start accident report/i }))

    const accidentDialog = await screen.findByRole('dialog')
    // Return inspection reference distinguishes observed return time from incident facts.
    expect(within(accidentDialog).getByText(/Return inspection reference/i)).toBeInTheDocument()
    expect(within(accidentDialog).getByText(/Observed at return/i)).toBeInTheDocument()
    expect(within(accidentDialog).getByText(/Custodian during trip/i)).toBeInTheDocument()

    // Vehicle is locked, existing damage photo is pre-attached by reference.
    expect(within(accidentDialog).getByRole('group', { name: /Vehicle/i })).toHaveTextContent(
      '14 \\ 58216',
    )
    expect(within(accidentDialog).queryByRole('combobox', { name: /Vehicle/i })).not.toBeInTheDocument()
    expect(within(accidentDialog).getByText('bumper-scratch.png')).toBeInTheDocument()
    expect(within(accidentDialog).getByText(/Attached from return inspection/i)).toBeInTheDocument()

    // Incident date, time, and location start BLANK; description is prefilled and editable.
    const dateInput = within(accidentDialog).getByLabelText(/^Date/i) as HTMLInputElement
    const timeInput = within(accidentDialog).getByLabelText(/^Time/i) as HTMLInputElement
    const locationInput = within(accidentDialog).getByLabelText(/^Location/i) as HTMLInputElement
    const descInput = within(accidentDialog).getByLabelText(/^Description/i) as HTMLTextAreaElement

    expect(dateInput.value).toBe('')
    expect(timeInput.value).toBe('')
    expect(locationInput.value).toBe('')
    expect(descInput.value).toContain('Front bumper')
    expect(descInput.value).toContain('Deep scratch along bumper edge')
    expect(descInput.value).toContain('15,200')
    expect(descInput.value).toContain('15,340')

    // Submitting before confirming incident facts is blocked.
    await user.click(within(accidentDialog).getByRole('button', { name: /^Save$/i }))
    expect(await within(accidentDialog).findByRole('alert')).toBeInTheDocument()
    expect(createAccidentSpy).not.toHaveBeenCalled()

    // Enter confirmed incident facts and submit -> reuses existing photo ID without re-uploading.
    fireEvent.change(dateInput, { target: { value: '2026-12-10' } })
    fireEvent.change(timeInput, { target: { value: '08:15' } })
    await user.type(locationInput, 'North Gate')
    await user.click(within(accidentDialog).getByRole('button', { name: /^Save$/i }))

    await waitFor(() => {
      expect(createAccidentSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          vehicle_id: 101,
          employee_id: 'G1001',
          movement_id: 12,
          date: '2026-12-10',
          time: '08:15',
          location_en: 'North Gate',
          photo_file_ids: [901],
        }),
      )
    })
    expect(uploadVehicleFileSpy).not.toHaveBeenCalled()
  })

  it('prefills Arabic localized description in RTL and surfaces existing report link on 409 duplicate conflict', async () => {
    const user = userEvent.setup()
    await i18n.changeLanguage('ar')
    vi.spyOn(api, 'createVehicleAccident').mockRejectedValue(
      new ApiError(409, 'VEHICLE_MOVEMENT_ACCIDENT_EXISTS', 'Already linked', {
        movement_id: 12,
        accident_id: 77,
      }),
    )

    const { Wrapper } = makeWrapper('/vehicles/movements')
    render(
      <Wrapper>
        <AccidentDialog
          open
          onOpenChange={vi.fn()}
          sourceMovement={DAMAGED_RETURNED_MOVEMENT}
        />
      </Wrapper>,
    )

    const dialog = await screen.findByRole('dialog')
    const descInput = within(dialog).getByLabelText(/الوصف/i) as HTMLTextAreaElement
    expect(descInput.dir).toBe('rtl')
    expect(descInput.value).toContain('الصدام الأمامي')
    expect(descInput.value).toContain('⁦+140⁩')

    fireEvent.change(within(dialog).getByLabelText(/التاريخ/i), {
      target: { value: '2026-12-10' },
    })
    fireEvent.change(within(dialog).getByLabelText(/الوقت/i), {
      target: { value: '09:00' },
    })
    await user.type(within(dialog).getByLabelText(/الموقع/i), 'البوابة الشمالية')
    await user.click(within(dialog).getByRole('button', { name: /^حفظ$/i }))

    const existingLink = await within(dialog).findByRole('link', { name: /عرض تقرير الحادث/i })
    expect(existingLink).toHaveAttribute('href', '/vehicles/101?tab=accidents&accident=77')
    expect(within(dialog).getByRole('button', { name: /^حفظ$/i })).toBeDisabled()
  })

  it('navigates from VehicleDetailPage movement detail to the linked accident report and highlights it', async () => {
    const user = userEvent.setup()
    const linkedAccident: VehicleAccidentRead = {
      id: 88,
      vehicle_id: 101,
      employee_id: 'G1001',
      employee_name_ar: 'أحمد علي',
      employee_name_en: 'Ahmed Ali',
      date: '2026-12-10',
      time: '08:30',
      location_ar: null,
      location_en: 'West Yard',
      description_ar: null,
      description_en: 'Linked incident report',
      police_ref: null,
      status: 'open',
      photo_file_ids: [901],
      photos: [PHOTO_1],
      letter_book_id: null,
      movement_id: 12,
      created_at: '2026-12-10T07:15:00Z',
      updated_at: null,
      vehicle_plate_label: '14 \\ 58216',
      vehicle_type_ar: 'تويوتا كامري',
      vehicle_type_en: 'Toyota Camry',
      vehicle_vin: 'JTDBR32E720012345',
      vehicle_site_id: 1,
    }
    const linkedMovement: VehicleMovementRead = {
      ...DAMAGED_RETURNED_MOVEMENT,
      accident_id: 88,
    }
    const vehicleRead: VehicleRead = {
      ...VEHICLE_OUT,
      availability_status: 'available',
      active_movement_id: null,
      contract_note_ar: null,
      contract_note_en: null,
      fines: [],
      renewals: [],
      accidents: [linkedAccident],
      maintenance: [],
      movements: [linkedMovement],
      photos: [],
      license_files: [],
      certificates: [],
    }
    vi.spyOn(api, 'getVehicle').mockResolvedValue(vehicleRead)
    vi.spyOn(api, 'getVehicleMovement').mockResolvedValue(linkedMovement)

    const { Wrapper } = makeWrapper('/vehicles/101?tab=movements')
    render(
      <Wrapper>
        <Routes>
          <Route path="/vehicles/:id" element={<VehicleDetailPage />} />
        </Routes>
      </Wrapper>,
    )

    expect(await screen.findByText(/1 photo/i)).toBeInTheDocument()
    expect(screen.getByText(/Report #88/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /View · 14 \\ 58216/i }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByAltText('bumper-scratch.png')).toBeInTheDocument()
    expect(
      within(dialog).queryByRole('button', { name: /Start accident report/i }),
    ).not.toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /View accident report/i }))

    await waitFor(() => {
      const card = document.getElementById('accident-88')
      expect(card).not.toBeNull()
      expect(card).toHaveAttribute('data-highlighted', 'true')
      expect(card).toHaveTextContent('From movement #12')
    })
  })
})
