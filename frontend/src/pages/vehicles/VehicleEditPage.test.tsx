import { StrictMode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError, api } from '@/lib/api'
import type {
  VehicleFileRead,
  VehiclePhotoRead,
  VehicleRead,
  VehicleSiteRead,
  VehicleUpdate,
} from '@/lib/api'
import i18n from '@/lib/i18n'

import { VehicleEditPage } from './VehicleEditPage'

const testState = { canDeleteFiles: true }

vi.mock('@/lib/authContext', async (load) => ({ ...(await load<object>()), useAuth: () => ({ status: 'authed', user: null }) }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    isLoading: false,
    has: (capability: string) =>
      capability === 'vehicles.view' ||
      capability === 'vehicles.edit' ||
      (capability === 'vehicles.delete' && testState.canDeleteFiles),
  }),
}))

type ApiModule = { api: typeof api } & Record<string, unknown>

vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<ApiModule>()
  return {
    ...mod,
    api: {
      ...mod.api,
      createVehicle: vi.fn(),
      getVehicle: vi.fn(),
      listVehicleSites: vi.fn(),
      updateVehicle: vi.fn(),
      uploadVehicleFile: vi.fn(),
      deleteVehicleFile: vi.fn(),
      listVehicles: vi.fn(),
      listVehiclePhotos: vi.fn(),
      uploadVehiclePhoto: vi.fn(),
      promoteVehiclePhoto: vi.fn(),
    },
  }
})

const SITES: VehicleSiteRead[] = [
  { id: 1, name_ar: 'مشروع الوثبة', name_en: 'Al Wathba', active: true, vehicle_count: 1 },
]

function vehicleFile(
  id: number,
  kind: VehicleFileRead['kind'],
  name: string,
): VehicleFileRead {
  return {
    id,
    kind,
    label_ar: null,
    label_en: null,
    original_name: name,
    media_type: 'image/jpeg',
    url: `/api/v1/vehicles/101/files/${id}`,
    is_historical: false,
  }
}

function baseVehicle(overrides: Partial<VehicleRead> = {}): VehicleRead {
  return {
    id: 101,
    plate_code: '14',
    plate_number: '58216',
    plate_label: '14 \\ 58216',
    traffic_code: '1180021637',
    type_ar: 'تويوتا كوستر',
    type_en: 'Toyota Coaster',
    class_ar: 'باص خفيف',
    class_en: 'Light bus',
    vin: null,
    site_id: 1,
    license_start: '2026-01-01',
    license_expiry: '2027-01-01',
    expiry_status: 'valid',
    days_to_expiry: 100,
    fines_count: 0,
    fines_amount: 0,
    black_points: 0,
    photo_asset_id: null,
    photo_url: null,
    photo_thumbnail_url: null,
    photo_full_url: null,
    make: null,
    model: null,
    model_year: null,
    colour: null,
    insurance_expiry: null,
    insurance_status: null,
    days_to_insurance_expiry: null,
    archived_at: null,
    contract_note_ar: null,
    contract_note_en: null,
    license_url: null,
    fines: [],
    renewals: [],
    accidents: [],
    maintenance: [],
    photos: [],
    inmate_capacity: null,
    passenger_capacity: null,
    accessories_ar: null,
    accessories_en: null,
    notes_ar: null,
    notes_en: null,
    license_file_id: null,
    license_files: [],
    ...overrides,
  } as VehicleRead
}
function photoAsset(id: number, name = 'Vehicle composite'): VehiclePhotoRead {
  return {
    id,
    label_ar: 'صورة مركبة',
    label_en: name,
    original_name: `${name}.webp`,
    thumbnail_url: `/api/v1/vehicles/photo-library/${id}/image/thumbnail`,
    preview_url: `/api/v1/vehicles/photo-library/${id}/image/preview`,
    full_url: `/api/v1/vehicles/photo-library/${id}/image/full`,
    width: 1448,
    height: 1086,
    usage_count: 0,
  }
}


function renderEditor(vehicleId = 101, strict = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const editor = (
    <QueryClientProvider client={client}>
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={[`/vehicles/edit/${vehicleId}`]}>
          <Routes>
            <Route path="/vehicles/edit/:id" element={<VehicleEditPage />} />
            <Route path="/vehicles/:id" element={<div>DETAIL PAGE</div>} />
          </Routes>
        </MemoryRouter>
      </I18nextProvider>
    </QueryClientProvider>
  )
  const result = render(strict ? <StrictMode>{editor}</StrictMode> : editor)
  return { ...result, client }
}

beforeEach(async () => {
  vi.resetAllMocks()
  testState.canDeleteFiles = true
  URL.createObjectURL = vi.fn(
    (file: Blob) => `blob:${(file as File).name}`,
  ) as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn()
  await i18n.changeLanguage('en')
  vi.mocked(api.listVehicleSites).mockResolvedValue(SITES)
  vi.mocked(api.listVehiclePhotos).mockResolvedValue([])
})

describe('VehicleEditPage', () => {
  it('offers other pages and retries a failed site lookup without reloading the vehicle', async () => {
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle())
    vi.mocked(api.listVehicleSites).mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'))
    renderEditor()
    expect(await screen.findByRole('heading', { level: 1, name: i18n.t('pageError.title') })).toBeVisible()
    expect(screen.getByRole('navigation', { name: i18n.t('helpPage.pages') })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    expect(await screen.findByLabelText('Make')).toBeInTheDocument()
    expect(api.getVehicle).toHaveBeenCalledOnce()
    expect(api.listVehicleSites).toHaveBeenCalledTimes(2)
  })

  it('renders an archived vehicle read-only with a link back to its file', async () => {
    vi.mocked(api.getVehicle).mockResolvedValue(
      baseVehicle({ archived_at: '2026-09-07T00:00:00' }),
    )
    renderEditor()

    await screen.findByText('Archived')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Back to Vehicle Services/ })).toBeInTheDocument()
  })

  it('sends only the changed fields on save, then returns to the vehicle file', async () => {
    const user = userEvent.setup()
    const vehicle = baseVehicle()
    vi.mocked(api.getVehicle).mockResolvedValue(vehicle)
    vi.mocked(api.updateVehicle).mockResolvedValue({ ...vehicle, make: 'Toyota' })
    renderEditor()

    const makeInput = await screen.findByLabelText('Make')
    await user.type(makeInput, 'Toyota')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.updateVehicle).toHaveBeenCalledTimes(1))
    const [calledId, patch] = vi.mocked(api.updateVehicle).mock.calls[0] as [number, VehicleUpdate]
    expect(calledId).toBe(101)
    expect(patch).toEqual({ make: 'Toyota' })
    expect(await screen.findByText('DETAIL PAGE')).toBeInTheDocument()
  })

  it('confirms before discarding unsaved changes on Cancel', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle())
    renderEditor()

    const makeInput = await screen.findByLabelText('Make')
    await user.type(makeInput, 'Toyota')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.queryByText('DETAIL PAGE')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Discard changes' }))
    await screen.findByText('DETAIL PAGE')
  })

  it('leaves immediately on Cancel with no unsaved changes', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle())
    renderEditor()

    await screen.findByLabelText('Make')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await screen.findByText('DETAIL PAGE')
  })

  it('stages multiple gallery files and retries only the failed upload after saving the profile', async () => {
    const user = userEvent.setup()
    const vehicle = baseVehicle()
    const attemptedFiles: string[] = []
    let failedOnce = false
    vi.mocked(api.getVehicle).mockResolvedValue(vehicle)
    vi.mocked(api.updateVehicle).mockResolvedValue({ ...vehicle, make: 'Toyota' })
    vi.mocked(api.uploadVehicleFile).mockImplementation(
      async (_vehicleId, kind, file): Promise<VehicleFileRead> => {
        attemptedFiles.push(file.name)
        if (file.name === 'failed.jpg' && !failedOnce) {
          failedOnce = true
          throw new Error('Upload failed')
        }
        return {
          id: file.name === 'saved.jpg' ? 501 : 502,
          kind,
          label_ar: null,
          label_en: null,
          original_name: file.name,
          media_type: file.type,
          url: `/api/vehicles/101/files/${file.name}`,
          is_historical: false,
        }
      },
    )
    renderEditor()

    const makeInput = await screen.findByLabelText('Make')
    await user.type(makeInput, 'Toyota')
    const galleryInput = screen.getByLabelText('Upload gallery photos')
    const savedFile = new File(['saved'], 'saved.jpg', { type: 'image/jpeg' })
    const failedFile = new File(['failed'], 'failed.jpg', { type: 'image/jpeg' })
    await user.upload(galleryInput, [savedFile, failedFile])

    expect(screen.getByText('saved.jpg')).toBeInTheDocument()
    expect(screen.getByText('failed.jpg')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.uploadVehicleFile).toHaveBeenCalledTimes(2))
    expect(api.updateVehicle).toHaveBeenCalledTimes(1)
    expect(api.updateVehicle).toHaveBeenCalledWith(101, { make: 'Toyota' })
    expect(screen.queryByAltText(/Preview of .*saved\.jpg/)).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'saved.jpg' })).toBeInTheDocument()
    expect(screen.getByText('failed.jpg')).toBeInTheDocument()
    expect(screen.queryByText('DETAIL PAGE')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('DETAIL PAGE')
    expect(api.updateVehicle).toHaveBeenCalledTimes(1)
    expect(api.uploadVehicleFile).toHaveBeenCalledTimes(3)
    expect(attemptedFiles).toEqual(['saved.jpg', 'failed.jpg', 'failed.jpg'])
  })

  it('retries only a failed licence attachment', async () => {
    const user = userEvent.setup()
    const vehicle = baseVehicle()
    const replacement = new File(['replacement'], 'replacement-license.pdf', {
      type: 'application/pdf',
    })
    const uploaded: VehicleFileRead = {
      id: 601,
      kind: 'license',
      label_ar: null,
      label_en: null,
      original_name: replacement.name,
      media_type: replacement.type,
      url: '/api/vehicles/101/files/601',
      is_historical: false,
    }
    const updatedVehicle = { ...vehicle, type_en: 'Toyota Hiace' }
    vi.mocked(api.getVehicle).mockResolvedValue(vehicle)
    vi.mocked(api.uploadVehicleFile).mockResolvedValue(uploaded)
    vi.mocked(api.updateVehicle)
      .mockResolvedValueOnce(updatedVehicle)
      .mockRejectedValueOnce(new Error('Attachment interrupted'))
      .mockResolvedValueOnce({
        ...updatedVehicle,
        license_file_id: uploaded.id,
        license_url: uploaded.url,
        license_files: [uploaded],
      })
    renderEditor()

    const uploadZone = await screen.findByRole('button', {
      name: 'Upload new license scan',
    })
    const uploadInput = uploadZone.querySelector('input[type="file"]')
    expect(uploadInput).not.toBeNull()
    await user.upload(uploadInput as HTMLInputElement, replacement)
    expect(api.uploadVehicleFile).not.toHaveBeenCalled()
    expect(api.updateVehicle).not.toHaveBeenCalled()
    const typeInput = screen.getByRole('textbox', { name: /Vehicle type in English/ })
    await user.clear(typeInput)
    await user.type(typeInput, 'Toyota Hiace')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Profile saved;.*1 file failed/,
    )
    expect(screen.queryByText('DETAIL PAGE')).not.toBeInTheDocument()
    expect(api.updateVehicle).toHaveBeenCalledTimes(2)
    expect(api.updateVehicle).toHaveBeenNthCalledWith(1, 101, {
      type_en: 'Toyota Hiace',
    })
    expect(api.updateVehicle).toHaveBeenNthCalledWith(2, 101, {
      license_file_id: uploaded.id,
    })
    expect(api.uploadVehicleFile).toHaveBeenCalledTimes(1)
    expect(api.uploadVehicleFile).toHaveBeenCalledWith(
      101,
      'license',
      replacement,
    )
    expect(api.createVehicle).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('DETAIL PAGE')
    expect(api.updateVehicle).toHaveBeenCalledTimes(3)
    expect(api.updateVehicle).toHaveBeenNthCalledWith(3, 101, {
      license_file_id: uploaded.id,
    })
    expect(api.uploadVehicleFile).toHaveBeenCalledTimes(1)
    expect(api.createVehicle).not.toHaveBeenCalled()
  })

  it('confirms before leaving when a gallery file is staged', async () => {
    const user = userEvent.setup()
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle())
    renderEditor()

    await screen.findByLabelText('Make')
    const galleryInput = screen.getByLabelText('Upload gallery photos')
    await user.upload(
      galleryInput,
      new File(['pending'], 'pending.jpg', { type: 'image/jpeg' }),
    )
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.queryByText('DETAIL PAGE')).not.toBeInTheDocument()
  })

  it('previews each pending gallery file and revokes every object URL in StrictMode', async () => {
    const user = userEvent.setup()
    const createdUrls: string[] = []
    vi.mocked(URL.createObjectURL).mockImplementation((file) => {
      const url = `blob:${(file as File).name}-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle())
    const first = new File(['first'], 'first.jpg', { type: 'image/jpeg' })
    const second = new File(['second'], 'second.jpg', { type: 'image/jpeg' })
    const { unmount } = renderEditor(101, true)

    await user.upload(await screen.findByLabelText('Upload gallery photos'), [first, second])

    const firstPreview = screen.getByAltText(/first\.jpg/)
    const secondPreview = screen.getByAltText(/second\.jpg/)
    const firstUrl = firstPreview.getAttribute('src')
    const secondUrl = secondPreview.getAttribute('src')
    expect(firstUrl).toMatch(/^blob:first\.jpg-/)
    expect(secondUrl).toMatch(/^blob:second\.jpg-/)

    await user.click(screen.getByRole('button', { name: /Remove .*first\.jpg/ }))

    expect(screen.queryByAltText(/first\.jpg/)).not.toBeInTheDocument()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(firstUrl)

    unmount()

    expect(URL.revokeObjectURL).toHaveBeenCalledWith(secondUrl)
    expect(
      vi.mocked(URL.revokeObjectURL).mock.calls.map(([url]) => url).sort(),
    ).toEqual([...createdUrls].sort())
  })

  it('promotes the chosen gallery photo and saves only the independent asset pointer', async () => {
    const user = userEvent.setup()
    const gallery = vehicleFile(3, 'gallery', 'gallery.jpg')
    const asset = photoAsset(21)
    const vehicle = baseVehicle({
      photo_asset_id: 1,
      photo_url: '/api/v1/vehicles/photo-library/1/image/preview',
      photos: [gallery],
    })
    vi.mocked(api.getVehicle).mockResolvedValue(vehicle)
    vi.mocked(api.promoteVehiclePhoto).mockResolvedValue(asset)
    vi.mocked(api.updateVehicle).mockResolvedValue({
      ...vehicle,
      photo_asset_id: asset.id,
      photo_url: asset.preview_url,
    })
    renderEditor()

    await user.click(
      await screen.findByRole('button', { name: /Use .*gallery\.jpg.* as main photo/ }),
    )
    await waitFor(() => expect(api.promoteVehiclePhoto).toHaveBeenCalledWith(101, gallery.id))

    expect(api.updateVehicle).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.updateVehicle).toHaveBeenCalledWith(101, { photo_asset_id: asset.id }),
    )
    expect(api.updateVehicle).toHaveBeenCalledTimes(1)
  })

  it('keeps a promoted draft valid after its gallery original is deleted', async () => {
    const user = userEvent.setup()
    const gallery = vehicleFile(3, 'gallery', 'gallery.jpg')
    const asset = photoAsset(22)
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle({ photos: [gallery] }))
    vi.mocked(api.promoteVehiclePhoto).mockResolvedValue(asset)
    vi.mocked(api.deleteVehicleFile).mockResolvedValue(undefined)
    vi.mocked(api.updateVehicle).mockResolvedValue(
      baseVehicle({ photo_asset_id: asset.id, photo_url: asset.preview_url }),
    )
    renderEditor()

    await user.click(
      await screen.findByRole('button', { name: /Use .*gallery\.jpg.* as main photo/ }),
    )
    expect(
      await screen.findByRole('button', { name: /gallery\.jpg.* selected as main photo/ }),
    ).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: /Delete .*gallery\.jpg/ }))
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: 'Delete photo',
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole('img', { name: 'gallery.jpg' })).not.toBeInTheDocument(),
    )

    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(api.updateVehicle).toHaveBeenCalledWith(101, { photo_asset_id: asset.id }),
    )
  })

  it('retries only a failed main-photo pointer after the scalar profile has landed', async () => {
    const user = userEvent.setup()
    const gallery = vehicleFile(3, 'gallery', 'gallery.jpg')
    const asset = photoAsset(23)
    const vehicle = baseVehicle({ photos: [gallery] })
    const scalarSaved = { ...vehicle, make: 'Toyota' }
    vi.mocked(api.getVehicle).mockResolvedValue(vehicle)
    vi.mocked(api.promoteVehiclePhoto).mockResolvedValue(asset)
    vi.mocked(api.updateVehicle)
      .mockResolvedValueOnce(scalarSaved)
      .mockRejectedValueOnce(new Error('Pointer update interrupted'))
      .mockResolvedValueOnce({
        ...scalarSaved,
        photo_asset_id: asset.id,
        photo_url: asset.preview_url,
      })
    renderEditor()

    await user.type(await screen.findByLabelText('Make'), 'Toyota')
    await user.click(screen.getByRole('button', { name: /Use .*gallery\.jpg.* as main photo/ }))
    await waitFor(() => expect(api.promoteVehiclePhoto).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/Profile saved;.*1 file failed/)
    expect(api.updateVehicle).toHaveBeenNthCalledWith(1, 101, { make: 'Toyota' })
    expect(api.updateVehicle).toHaveBeenNthCalledWith(2, 101, { photo_asset_id: asset.id })

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await screen.findByText('DETAIL PAGE')
    expect(api.promoteVehiclePhoto).toHaveBeenCalledTimes(1)
    expect(api.updateVehicle).toHaveBeenCalledTimes(3)
    expect(api.updateVehicle).toHaveBeenNthCalledWith(3, 101, { photo_asset_id: asset.id })
  })

  it('saves an explicit null asset pointer without deleting any file', async () => {
    const user = userEvent.setup()
    const current = photoAsset(1)
    const vehicle = baseVehicle({
      photo_asset_id: current.id,
      photo_url: current.preview_url,
      photo_thumbnail_url: current.thumbnail_url,
      photo_full_url: current.full_url,
    })
    vi.mocked(api.getVehicle).mockResolvedValue(vehicle)
    vi.mocked(api.listVehiclePhotos).mockResolvedValue([current])
    vi.mocked(api.updateVehicle).mockResolvedValue({
      ...vehicle,
      photo_asset_id: null,
      photo_url: null,
      photo_thumbnail_url: null,
      photo_full_url: null,
    })
    renderEditor()

    await user.click(await screen.findByRole('button', { name: 'Choose from library' }))
    const picker = await screen.findByRole('dialog', { name: 'Choose main photo' })
    await user.click(within(picker).getByRole('button', { name: 'Remove main photo' }))
    await user.click(within(picker).getByRole('button', { name: 'Save selection' }))

    expect(api.updateVehicle).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(api.updateVehicle).toHaveBeenCalledWith(101, { photo_asset_id: null }),
    )
    expect(api.deleteVehicleFile).not.toHaveBeenCalled()
  })

  it('confirms gallery deletion, localizes an in-use denial, and hides delete without access', async () => {
    const user = userEvent.setup()
    const gallery = vehicleFile(3, 'gallery', 'gallery.jpg')
    vi.mocked(api.getVehicle).mockResolvedValue(baseVehicle({ photos: [gallery] }))
    vi.mocked(api.deleteVehicleFile).mockRejectedValue(
      new ApiError(409, 'VEHICLE_FILE_IN_USE', 'Vehicle file is in use.'),
    )
    const firstRender = renderEditor()

    const deleteButton = await screen.findByRole('button', { name: /Delete .*gallery\.jpg/ })
    await user.click(deleteButton)

    expect(api.deleteVehicleFile).not.toHaveBeenCalled()
    let dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('Delete gallery photo?')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(deleteButton).toHaveFocus())

    await user.click(deleteButton)
    dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: 'Delete photo' }))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(api.deleteVehicleFile).toHaveBeenCalledWith(101, 3)
    expect(screen.getByRole('img', { name: 'gallery.jpg' })).toBeInTheDocument()

    firstRender.unmount()
    testState.canDeleteFiles = false
    renderEditor()

    expect(await screen.findByRole('img', { name: 'gallery.jpg' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Delete .*gallery\.jpg/ })).not.toBeInTheDocument()
  })

  it('keeps licence files in server newest-first order and marks the current scan', async () => {
    const current = vehicleFile(8, 'license', 'current-license.jpg')
    const previous = vehicleFile(4, 'license', 'previous-license.jpg')
    vi.mocked(api.getVehicle).mockResolvedValue(
      baseVehicle({
        license_file_id: current.id,
        license_url: current.url,
        license_files: [current, previous],
      }),
    )
    renderEditor()

    const files = await screen.findByRole('list', { name: 'Licence scans' })
    expect(within(files).getAllByRole('img').map((image) => image.getAttribute('alt'))).toEqual([
      'current-license.jpg',
      'previous-license.jpg',
    ])
    expect(within(files).getByText('Current scan')).toBeInTheDocument()
  })
})
