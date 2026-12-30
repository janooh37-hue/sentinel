import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { describe, expect, it, vi, type Mock } from 'vitest'
import { toast } from '@/lib/toast'

import { api, ApiError, type PermitRead } from '@/lib/api'
import i18n from '@/lib/i18n'
import { PermitFormDialog } from './PermitFormDialog'
import { parsePastedVehicles } from './rosterRows'

const caps = vi.hoisted(() => ({ edit: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ isLoading: false, has: (cap: string) => cap !== 'permits.edit' || caps.edit }),
}))

const mobile = vi.hoisted(() => ({ value: false }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => mobile.value }))

// Silence toast in tests
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...mod,
    api: {
      ...mod.api,
      listManagers: vi.fn().mockResolvedValue([]),
      scanVehicleLicence: vi.fn(),
      scanEmiratesId: vi.fn(),
      createPermit: vi.fn(),
      updatePermit: vi.fn(),
      uploadPermitDocument: vi.fn(),
      uploadPersonDocument: vi.fn(),
      uploadVehicleDocument: vi.fn(),
    },
  }
})

let router: ReturnType<typeof createMemoryRouter>
/** In a data router, as in the app: the dialogs hold Back while something is unsaved. */
function render(ui: React.JSX.Element) {
  router = createMemoryRouter(
    [{ path: '/before', element: <p>Register</p> }, { path: '/', element: ui }],
    { initialEntries: ['/before', '/'] },
  )
  return rtlRender(<RouterProvider router={router} />)
}

function renderForm(permit?: PermitRead | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <PermitFormDialog
        open
        permit={permit}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
      />
    </QueryClientProvider>,
  )
}

const editPermit = (access_areas: PermitRead['access_areas'], zones: PermitRead['zones'] = ['green']): PermitRead =>
  ({
    id: 7,
    company: 'ACME',
    access_areas,
    zones,
    start_date: '2026-08-01',
    validity: { value: 1, unit: 'month' },
    end_date: '2026-08-31',
    status: 'active',
    created_at: '2026-08-01T00:00:00Z',
    derived_status: 'active',
    duration_days: 30,
    days_remaining: 25,
    people_count: 0,
    vehicle_count: 0,
    has_document: false,
    people: [],
    vehicles: [],
    purpose: null,
    notes: null,
    revoked_at: null,
    revoke_reason: null,
    updated_at: null,
    document_name: null,
    letter_missing: false,
    manager_id: null,
  }) as PermitRead


describe('PermitFormDialog', () => {
  it('sends independent zones for both Al Wathba locations', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7 } as never)
    renderForm()
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    await userEvent.click(screen.getByRole('button', { name: /al wathba 2.*red/i }))
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          access_areas: {
            al_wathba_1: ['green'],
            al_wathba_2: ['red'],
            work_residence: false,
          },
        }),
      ),
    )
  })

  it('hydrates canonical access independently on edit', () => {
    renderForm(editPermit({
      al_wathba_1: ['red'],
      al_wathba_2: ['green'],
      work_residence: true,
    }))
    expect(screen.getByRole('button', { name: /al wathba 1.*red/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: /al wathba 2.*green/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: /work residence/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('keeps legacy locations unspecified until a site is selected', async () => {
    renderForm(editPermit(null, ['green', 'work_residence']))
    expect(screen.getByRole('button', { name: /work residence/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByText(/previously recorded/i)).toBeInTheDocument()
    const save = screen.getByRole('button', { name: /save/i })
    expect(save).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: /al wathba 2.*red/i }))
    expect(save).not.toBeDisabled()
  })

  it('does not warn for a work-residence-only legacy permit', () => {
    renderForm(editPermit(null, ['work_residence']))
    expect(screen.getByRole('button', { name: /work residence/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.queryByText(/previously recorded/i)).not.toBeInTheDocument()
  })

  it('scanning a licence pre-fills vehicle fields (editable)', async () => {
    vi.spyOn(api, 'scanVehicleLicence').mockResolvedValue({
      plate_no: 'A 1',
      colour: 'White',
      plate_emirate: 'دبي',
      reg_expiry: '2027-03-14',
    })

    renderForm()

    // Add a vehicle row so the scan input exists
    const addVehicle = screen.getByRole('button', { name: /add another vehicle/i })
    await userEvent.click(addVehicle)
    const emirate = screen.getByLabelText(/emirate/i)
    expect(within(emirate).getAllByRole('option')).toHaveLength(8)

    // Upload a file to the "Scan licence" hidden input (aria-label used in the component)
    const scanInput = screen.getByLabelText(/scan licence/i)
    await userEvent.upload(scanInput, new File(['x'], 'm.jpg', { type: 'image/jpeg' }))

    // The colour field should be pre-filled
    expect(await screen.findByDisplayValue('White')).toBeInTheDocument()
    expect(screen.getByDisplayValue('A 1')).toBeInTheDocument()
    expect(emirate).toHaveValue('دبي')
  })

  it('warns that the letter will stay a draft when no manager can receive it', async () => {
    // listManagers returns [] by default, so nothing is routable.
    renderForm()
    expect(screen.getByRole('switch', { name: /send for approval/i })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    expect(screen.getByText(/will stay a draft/i)).toBeInTheDocument()

    // Turning the switch off is a deliberate draft — no warning needed.
    await userEvent.click(screen.getByRole('switch', { name: /send for approval/i }))
    expect(screen.queryByText(/will stay a draft/i)).not.toBeInTheDocument()
  })

  it('drops the warning once a manager with a login account is picked', async () => {
    vi.spyOn(api, 'listManagers').mockResolvedValue([
      { id: 1, name_en: 'Linked Boss', active: true, user_id: 42 },
      { id: 2, name_en: 'No Account', active: true, user_id: null },
    ] as never)

    renderForm()
    const select = await screen.findByRole('combobox', { name: /signing manager/i })
    await screen.findByRole('option', { name: 'No Account' }) // wait for the list to load

    await userEvent.selectOptions(select, '2') // manager without a login account
    expect(screen.getByText(/will stay a draft/i)).toBeInTheDocument()

    await userEvent.selectOptions(select, '1') // linked manager — routable
    await waitFor(() =>
      expect(screen.queryByText(/will stay a draft/i)).not.toBeInTheDocument(),
    )
  })

  it('send-for-approval switch defaults ON and is sent with the permit', async () => {
    const created = { id: 7, people: [], vehicles: [] }
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue(created as never)

    renderForm()

    // Fill the minimum valid form: company + one person (name + UAE ID)
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    const toggle = screen.getByRole('switch', { name: /send for approval/i })
    expect(toggle).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ send_for_approval: true })),
    )

    // Turning it off holds the letter as a draft
    createSpy.mockClear()
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ send_for_approval: false })),
    )
  })
})
  it('requires a visitor job and submits it trimmed with the validity preset and no end date', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
    renderForm()
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    expect(screen.getByRole('group', { name: 'Permit validity' })).toBeInTheDocument()
    await userEvent.type(screen.getByLabelText('Full name'), 'Ali')
    await userEvent.type(screen.getByLabelText('UAE ID'), '784-1')
    expect(screen.getByLabelText('Nationality')).toHaveValue('')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    expect(screen.getByRole('button', { name: /issue permit/i })).toBeDisabled()
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), '  Electrician  ')
    await userEvent.click(screen.getByRole('button', { name: /^6 months$/i }))
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))

    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
        start_date: expect.any(String),
        validity: { value: 6, unit: 'month' },
        people: [expect.objectContaining({ uae_id: '784-1', role: 'Electrician' })],
      })),
    )
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('end_date')
  })

  it('renders the approved validity presets in order and has no three-month preset', () => {
    renderForm()
    const names = screen.getAllByRole('button').map((button) => button.textContent?.trim())
    const validityNames = ['1 day', '1 week', '1 month', '6 months', '1 year', 'Custom period']
    expect(names.filter((name) => validityNames.includes(name ?? ''))).toEqual(validityNames)
    expect(screen.queryByRole('button', { name: /3 months/i })).not.toBeInTheDocument()
  })

  it('opens custom validity controls and enables issue after a positive value and unit', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
    renderForm()
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    await userEvent.click(screen.getByRole('button', { name: /custom period/i }))
    await userEvent.clear(screen.getByLabelText(/duration/i))
    await userEvent.type(screen.getByLabelText(/duration/i), '2')
    await userEvent.selectOptions(screen.getByLabelText(/unit/i), 'month')
    expect(screen.getByRole('button', { name: /issue permit/i })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
    await waitFor(() => expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      validity: { value: 2, unit: 'month' },
    })))
  })

  it.each(['pending', 'approved'])('warns before replacing a %s letter and reports a failed restart', async (approval_state) => {
    const permit = {
      ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
      approval_state, book_ref: '1/5/7',
    }
    vi.mocked(api.updatePermit).mockResolvedValue({ ...permit, approval_state: 'none' })
    vi.mocked(toast.warning).mockClear()
    renderForm(permit)
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(i18n.t('permits.form.editRestart'))
    await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      i18n.t('permits.form.restartFailed'), { reference: permit.book_ref },
    ))
  })

  it('round-trips validity when editing a permit without writing an end date', async () => {
    const updateSpy = vi.spyOn(api, 'updatePermit').mockResolvedValue({ id: 7 } as never)
    renderForm(editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }))
    await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(7, expect.objectContaining({
        start_date: '2026-08-01',
        validity: { value: 1, unit: 'month' },
      })),
    )
    expect(updateSpy.mock.calls[0][1]).not.toHaveProperty('end_date')
  })

  it('keeps all vehicle fields in the create payload', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
    renderForm()
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    await userEvent.click(screen.getByRole('button', { name: /add another vehicle/i }))
    await userEvent.type(screen.getByPlaceholderText(/plate no/i), 'A 1')
    await userEvent.type(screen.getByPlaceholderText(/make \/ model/i), 'Sedan')
    await userEvent.type(screen.getByPlaceholderText(/colour/i), 'White')
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
    await waitFor(() =>
      expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
        vehicles: [expect.objectContaining({ plate_no: 'A 1', make_model: 'Sedan', colour: 'White' })],
      })),
    )
  })
  it('keeps Issue Permit disabled and sends no request until access is selected', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
    renderForm()
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    expect(screen.getByRole('button', { name: /al wathba 1.*green/i })).toHaveAttribute('aria-pressed', 'false')
    createSpy.mockClear()
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    expect(screen.getByRole('button', { name: /issue permit/i })).toBeDisabled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('uses a changed start date in the create payload', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
    renderForm()
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.clear(screen.getByLabelText(/start date/i))
    await userEvent.type(screen.getByLabelText(/start date/i), '2026-09-01')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
    await waitFor(() => expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      start_date: '2026-09-01',
    })))
  })

  it('uses a changed start date in the edit payload', async () => {
    const updateSpy = vi.spyOn(api, 'updatePermit').mockResolvedValue({ id: 7 } as never)
    renderForm(editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }))
    await userEvent.clear(screen.getByLabelText(/start date/i))
    await userEvent.type(screen.getByLabelText(/start date/i), '2026-09-03')
    await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(7, expect.objectContaining({
      start_date: '2026-09-03',
    })))
  })

  it('changes the signing manager in edit mode, and sends none when it is left alone', async () => {
    vi.spyOn(api, 'listManagers').mockResolvedValue([
      { id: 4, name_en: 'First Manager', active: true, user_id: 40 },
      { id: 5, name_en: 'Second Manager', active: true, user_id: 50 },
    ] as never)
    const updateSpy = vi.spyOn(api, 'updatePermit').mockResolvedValue({ id: 7 } as never)
    const permit = editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false })
    permit.manager_id = 4
    renderForm(permit)
    const signer = await screen.findByRole('combobox', { name: /signing manager/i })
    await waitFor(() => expect(signer).toHaveValue('4'))
    await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1))
    expect(updateSpy.mock.calls[0]![1]).not.toHaveProperty('manager_id')
    await userEvent.selectOptions(signer, '5')
    await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
    await waitFor(() => expect(updateSpy).toHaveBeenLastCalledWith(7, expect.objectContaining({ manager_id: 5 })))
  })

  it('asks for another manager before saving when the permit\u2019s own no longer signs', async () => {
    vi.spyOn(api, 'listManagers').mockResolvedValue([{ id: 5, name_en: 'Second Manager', active: true, user_id: 50 }] as never)
    const updateSpy = vi.spyOn(api, 'updatePermit').mockClear().mockResolvedValue({ id: 7 } as never)
    renderForm({ ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }), manager_id: 4 })
    const save = screen.getByRole('button', { name: /save permit/i })
    const signer = screen.getByRole('combobox', { name: /signing manager/i })
    await waitFor(() => expect(signer).toBeInvalid())
    expect(screen.getByText('The manager filled in here can no longer sign this paper. Choose another manager.')).toBeVisible()
    expect(save).toBeDisabled()

    await userEvent.selectOptions(signer, '5')
    expect(signer).toBeValid()
    await userEvent.click(save)
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(7, expect.objectContaining({ manager_id: 5 })))
  })

  it('hydrates and round-trips a stored custom validity period in edit mode', async () => {
    const updateSpy = vi.spyOn(api, 'updatePermit').mockResolvedValue({ id: 7 } as never)
    const permit = editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false })
    permit.validity = { value: 2, unit: 'month' }
    renderForm(permit)
    expect(screen.getByLabelText(/duration/i)).toHaveValue(2)
    expect(screen.getByLabelText(/unit/i)).toHaveValue('month')
    await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(7, expect.objectContaining({
      validity: { value: 2, unit: 'month' },
    })))
  })
  it('keeps Issue Permit disabled with a blank company and sends no request', async () => {
    const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
    renderForm()
    createSpy.mockClear()
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    expect(screen.getByRole('button', { name: /issue permit/i })).toBeDisabled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('keeps Save disabled with a blank company and sends no edit request', async () => {
    const updateSpy = vi.spyOn(api, 'updatePermit').mockResolvedValue({ id: 7 } as never)
    renderForm(editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }))
    updateSpy.mockClear()
    await userEvent.clear(screen.getByLabelText(/company/i))
    expect(screen.getByRole('button', { name: /save permit/i })).toBeDisabled()
    expect(updateSpy).not.toHaveBeenCalled()
  })

  it('warns (and still resolves) when the permit-paper scan fails to attach; create does not toast saved', async () => {
    vi.mocked(toast.success).mockClear()
    vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, created_at: 'new', permit_no: 'P-7', people: [], vehicles: [] } as never)
    const attach = vi.spyOn(api, 'uploadPermitDocument').mockRejectedValue(new Error('boom'))
    const onSaved = vi.fn()
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <PermitFormDialog open onOpenChange={vi.fn()} onSaved={onSaved} />
      </QueryClientProvider>,
    )
    await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
    await userEvent.type(screen.getByPlaceholderText('Full name'), 'Ali')
    await userEvent.type(screen.getByPlaceholderText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText(/job \/ trade/i), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
    const paper = document.querySelector('input[type="file"][accept="application/pdf,image/*"]') as HTMLInputElement
    await userEvent.upload(paper, new File(['x'], 'paper.pdf', { type: 'application/pdf' }))
    await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ id: 7 })))
    expect(attach).toHaveBeenCalledWith(7, expect.any(File), 'new')
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('1 scan could not be attached'), { reference: 'P-7' })
    expect(toast.success).not.toHaveBeenCalled()
  })

  describe('filling the form', () => {
    const openEdit = (permit: PermitRead | null): { onSaved: Mock; client: QueryClient } => {
      const onSaved = vi.fn()
      const client = new QueryClient()
      render(
        <QueryClientProvider client={client}>
          <PermitFormDialog open permit={permit} onOpenChange={vi.fn()} onSaved={onSaved} />
        </QueryClientProvider>,
      )
      return { onSaved, client }
    }

    const scan = (name = 'id.jpg'): File => new File(['x'], name, { type: 'image/jpeg' })

    it('keeps what was typed when a scan cannot read the name', async () => {
      vi.mocked(api.scanEmiratesId).mockResolvedValue({ name: null, uae_id: '784-1990-1234567-1', nationality: null })
      renderForm()
      await userEvent.type(screen.getByLabelText('Full name'), 'سالم')
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan())
      expect(await screen.findByDisplayValue('784-1990-1234567-1')).toBeInTheDocument()
      expect(screen.getByLabelText('Full name')).toHaveValue('سالم')
      expect(screen.getByText(/some details could not be read/i)).toBeInTheDocument()
    })

    it('says so when a scan cannot be read at all, and still attaches it', async () => {
      vi.mocked(api.scanEmiratesId).mockRejectedValue(new Error('boom'))
      renderForm()
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan())
      expect(await screen.findByText(/attached, but it could not be read/i)).toBeInTheDocument()
    })

    it('reads several IDs into a row each and counts the missing scans', async () => {
      vi.mocked(api.scanEmiratesId)
        .mockResolvedValueOnce({ name: 'محمد', uae_id: '784-1', nationality: 'مصر' })
        .mockResolvedValueOnce({ name: 'راكيش', uae_id: '784-2', nationality: 'الهند' })
      renderForm()
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), [scan('a.jpg'), scan('b.jpg')])
      expect(await screen.findByDisplayValue('راكيش')).toBeInTheDocument()
      expect(screen.getAllByLabelText('Full name')).toHaveLength(2)
      await userEvent.click(screen.getByRole('button', { name: /add another person/i }))
      await userEvent.type(screen.getAllByLabelText('Full name')[2], 'Ali')
      expect(screen.getByText('1 UAE ID missing')).toBeInTheDocument()
      expect(screen.getByText('UAE ID number of Ali')).toBeInTheDocument()
    })

    it('keeps scans that are still waiting when people are pasted', async () => {
      let first = (): void => {}
      vi.spyOn(api, 'scanEmiratesId')
        .mockReturnValueOnce(new Promise((resolve) => {
          first = () => resolve({ name: 'محمد', uae_id: '784-1', nationality: 'مصر' })
        }))
        .mockResolvedValueOnce({ name: 'راكيش', uae_id: '784-2', nationality: 'الهند' })
      renderForm()
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), [scan('a.jpg'), scan('b.jpg')])
      await userEvent.click(screen.getByRole('button', { name: /paste from excel/i }))
      await userEvent.click(screen.getByLabelText(/copy the rows in excel/i))
      await userEvent.paste('سالم خلفان\t784-1990-1234567-1\tالإمارات\tفني')
      await userEvent.click(screen.getByRole('button', { name: /add these people/i }))
      first()
      expect(await screen.findByDisplayValue('راكيش')).toBeInTheDocument()
      expect(screen.getAllByLabelText('Full name').map((input) => (input as HTMLInputElement).value))
        .toEqual(['محمد', 'راكيش', 'سالم خلفان'])
    })

    it('counts a vehicle with any field filled', async () => {
      renderForm()
      await userEvent.click(screen.getByRole('button', { name: /add another vehicle/i }))
      await userEvent.type(screen.getByLabelText('Traffic no.'), '50012345')
      expect(screen.getByText('1 vehicle')).toBeInTheDocument()
    })

    it('adds people pasted from a spreadsheet', async () => {
      renderForm()
      await userEvent.click(screen.getByRole('button', { name: /paste from excel/i }))
      await userEvent.click(screen.getByLabelText(/copy the rows in excel/i))
      await userEvent.paste('الاسم\tالهوية\tالجنسية\tالمهنة\n1\tسالم خلفان\t784-1990-1234567-1\tالإمارات\tفني')
      await userEvent.click(screen.getByRole('button', { name: /add these people/i }))
      expect(screen.getByLabelText('Full name')).toHaveValue('سالم خلفان')
      expect(screen.getByLabelText('UAE ID')).toHaveValue('784-1990-1234567-1')
      expect(screen.getByLabelText('Job / trade')).toHaveValue('فني')
      expect(screen.getByLabelText('Nationality')).toHaveValue('الإمارات')
    })

    it('copies people, vehicles and scans from the company\'s latest permit', async () => {
      vi.spyOn(api, 'listPermits').mockResolvedValue({
        items: [{ id: 3, permit_no: 'PMT-0003', company: 'ACME', people_count: 1, vehicle_count: 1 }],
        total: 1, limit: 20, offset: 0,
      } as never)
      vi.spyOn(api, 'getPermit').mockResolvedValue({
        ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
        people: [{ id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: 'مصر', id_doc_name: 'ali.pdf' }],
        vehicles: [{ id: 21, plate_no: 'A 1', make_model: 'Hilux', license_doc_name: null }],
      } as never)
      vi.spyOn(api, 'fetchPersonDocumentBlob').mockResolvedValue(new Blob(['scan']))
      vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, created_at: 'new', people: [{ id: 70 }], vehicles: [{ id: 80 }] } as never)
      const upload = vi.mocked(api.uploadPersonDocument).mockResolvedValue({ id: 7 } as never)
      renderForm()
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      await userEvent.click(await screen.findByRole('button', { name: /copy its details/i }))
      expect(await screen.findByDisplayValue('Ali')).toBeInTheDocument()
      expect(screen.getByDisplayValue('Hilux')).toBeInTheDocument()
      expect(screen.getByText('1 licence missing')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
      await waitFor(() => expect(upload).toHaveBeenCalledWith(7, 70, expect.objectContaining({ name: 'ali.pdf' }), false, 'new'))
    })

    it('copies no scans for someone who may not attach them', async () => {
      caps.edit = false
      try {
        vi.spyOn(api, 'listPermits').mockResolvedValue({
          items: [{ id: 3, permit_no: 'PMT-0003', company: 'ACME', people_count: 1, vehicle_count: 0 }],
          total: 1, limit: 20, offset: 0,
        } as never)
        vi.spyOn(api, 'getPermit').mockResolvedValue({
          ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
          people: [{ id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: null, id_doc_name: 'ali.pdf' }],
        } as never)
        const read = vi.spyOn(api, 'fetchPersonDocumentBlob').mockClear()
        vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [{ id: 70 }], vehicles: [] } as never)
        const upload = vi.mocked(api.uploadPersonDocument).mockClear()
        vi.mocked(toast.warning).mockClear()
        const { onSaved } = openEdit(null)
        await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
        await userEvent.click(await screen.findByRole('button', { name: /copy its details/i }))
        await screen.findByDisplayValue('Ali')
        await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
        await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
        expect(read).not.toHaveBeenCalled()
        expect(upload).not.toHaveBeenCalled()
        expect(toast.warning).not.toHaveBeenCalled()
      } finally {
        caps.edit = true
      }
    })

    it.each(['before', 'after'])('drops copied scans whose right to be attached went, and came back %s they arrived', async (when) => {
      let answer: (scan: Blob) => void = () => {}
      vi.spyOn(api, 'listPermits').mockResolvedValue({
        items: [{ id: 3, permit_no: 'PMT-0003', company: 'ACME', people_count: 1, vehicle_count: 0 }], total: 1, limit: 20, offset: 0,
      } as never)
      vi.spyOn(api, 'getPermit').mockResolvedValue({
        ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
        people: [{ id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: null, id_doc_name: 'ali.pdf' }],
        vehicles: [{ id: 21, plate_no: 'A 1', make_model: 'Hilux', license_doc_name: 'a1.pdf' }],
      } as never)
      const read = vi.spyOn(api, 'fetchPersonDocumentBlob').mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve }))
      vi.mocked(api.createPermit).mockReset().mockResolvedValue({ id: 7, created_at: 'new', people: [{ id: 70 }], vehicles: [{ id: 80 }] } as never)
      vi.spyOn(api, 'fetchVehicleDocumentBlob').mockReset().mockResolvedValue(new Blob(['scan']))
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
      const licence = vi.mocked(api.uploadVehicleDocument).mockReset()
      const { onSaved, client } = openEdit(null)
      const allow = async (edit: boolean): Promise<void> => {
        caps.edit = edit
        act(() => { client.setQueryData(['my-capabilities'], edit ? ['permits.create', 'permits.edit'] : ['permits.create']) })
        await userEvent.type(screen.getByLabelText(/purpose/i), 'x')
      }
      await allow(true)
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      await userEvent.click(await screen.findByRole('button', { name: /copy its details/i }))
      await waitFor(() => expect(read).toHaveBeenCalled())
      try {
        await allow(false)
        if (when === 'before') await allow(true)
        await act(async () => answer(new Blob(['scan'])))
        await screen.findByDisplayValue('Ali')
        await allow(true)
      } finally {
        caps.edit = true
      }
      await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(upload).not.toHaveBeenCalled()
      expect(licence).not.toHaveBeenCalled()
    })

    it('shows the last valid day', async () => {
      const createSpy = vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
      renderForm()
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      await userEvent.type(screen.getByLabelText('Full name'), 'Ali')
      await userEvent.type(screen.getByLabelText('UAE ID'), '784-1')
      await userEvent.type(screen.getByLabelText('Job / trade'), 'Electrician')
      await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
      await userEvent.clear(screen.getByLabelText(/start date/i))
      await userEvent.type(screen.getByLabelText(/start date/i), '2026-12-24')
      expect(screen.getAllByText('23 Jan 2027').length).toBeGreaterThan(0)
      await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
      await waitFor(() => expect(createSpy).toHaveBeenCalled())
    })

    it("asks only for the columns of the letter's two tables", async () => {
      vi.spyOn(api, 'createPermit').mockResolvedValue({ id: 7, people: [], vehicles: [] } as never)
      renderForm()
      await userEvent.click(screen.getByRole('button', { name: /add another vehicle/i }))
      const labels = (list: HTMLElement): (string | null)[] =>
        [...list.querySelectorAll('.grid label > span')].map((label) => label.textContent)
      const [people, vehicles] = screen.getAllByRole('list').filter((list) => list.querySelector('.grid'))
      expect(labels(people)).toEqual(['Full name', 'UAE ID', 'Nationality', 'Job / trade'])
      expect(labels(vehicles)).toEqual([
        'Plate no.', 'Emirate', 'Category', 'Traffic no.', 'Make / model', 'Colour', 'Reg. expiry',
      ])
      expect(screen.queryByLabelText(/notes/i)).not.toBeInTheDocument()
    })

    it('copies again for another company, keeps chosen zones, and passes over a revoked permit', async () => {
      const item = (id: number, company: string, derived_status: string): object =>
        ({ id, permit_no: `PMT-${id}`, company, derived_status, people_count: 1, vehicle_count: 0 })
      vi.spyOn(api, 'listPermits').mockImplementation(({ company = '' } = {}) => Promise.resolve({
        items: company === 'ACME' ? [item(4, 'ACME', 'revoked'), item(3, 'ACME', 'expired')] : [item(5, 'Beta', 'active')],
        total: 1, limit: 20, offset: 0,
      } as never))
      let arrive = (): void => {}
      const previous = {
        ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
        company: 'ACME',
        people: [{ id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: null, id_doc_name: null }],
        vehicles: [],
      }
      const get = vi.spyOn(api, 'getPermit').mockReturnValue(new Promise((resolve) => {
        arrive = () => resolve(previous as never)
      }))
      renderForm()
      await userEvent.click(screen.getByRole('button', { name: /al wathba 2.*red/i }))
      await userEvent.type(screen.getByLabelText('Full name'), 'Omar')
      await userEvent.type(screen.getByLabelText('UAE ID'), '784-2')
      await userEvent.type(screen.getByLabelText('Job / trade'), 'Driver')
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      await userEvent.click(await screen.findByRole('button', { name: /copy its details/i }))
      expect(get).toHaveBeenCalledWith(3)
      expect(screen.getByRole('button', { name: /issue permit/i })).toBeDisabled()
      expect(screen.getByLabelText(/company/i)).toBeDisabled()
      arrive()
      expect(await screen.findByDisplayValue('Ali')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /issue permit/i })).toBeEnabled()
      expect(screen.getByRole('button', { name: /al wathba 2.*red/i })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: /al wathba 1.*green/i })).toHaveAttribute('aria-pressed', 'false')
      expect(screen.getByRole('button', { name: /^copied$/i })).toBeDisabled()

      await userEvent.clear(screen.getByLabelText(/company/i))
      await userEvent.type(screen.getByLabelText(/company/i), 'Beta')
      expect(await screen.findByText(/copied from ACME are still on this permit/i)).toBeInTheDocument()

      // The second copy takes the place of the first one's rows; what was typed stays.
      get.mockResolvedValue({
        ...previous, company: 'Beta', people: [{ ...previous.people[0], id: 12, name: 'Bashir' }],
      } as never)
      await userEvent.click(await screen.findByRole('button', { name: /copy its details/i }))
      expect(await screen.findByDisplayValue('Bashir')).toBeInTheDocument()
      expect(screen.queryByDisplayValue('Ali')).not.toBeInTheDocument()
      expect(screen.getByDisplayValue('Omar')).toBeInTheDocument()

      await userEvent.type(screen.getByLabelText(/company/i), ' Two')
      await userEvent.click(await screen.findByRole('button', { name: 'Remove them' }))
      expect(screen.queryByDisplayValue('Bashir')).not.toBeInTheDocument()
      expect(screen.getByDisplayValue('Omar')).toBeInTheDocument()
    })

    it('does not offer to close while the permit is being issued', async () => {
      vi.spyOn(api, 'createPermit').mockReturnValue(new Promise(() => {}))
      renderForm()
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      await userEvent.type(screen.getByLabelText('Full name'), 'Ali')
      await userEvent.type(screen.getByLabelText('UAE ID'), '784-1')
      await userEvent.type(screen.getByLabelText('Job / trade'), 'Electrician')
      await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
      await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
      await userEvent.keyboard('{Escape}')
      expect(screen.getByRole('button', { name: /^cancel$/i })).toBeDisabled()
      expect(screen.queryByText('Close without saving?')).not.toBeInTheDocument()
    })

    it('edits, adds and removes people and vehicles in one save, then attaches the new scans', async () => {
      const permit = {
        ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
        updated_at: 'v1',
        people: [
          { id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: null, id_doc_name: 'ali.pdf' },
          { id: 12, name: 'Omar', uae_id: '784-2', role: 'Driver', nationality: null, id_doc_name: null },
          { id: 13, name: 'Zaid', uae_id: null, role: null, nationality: null, id_doc_name: null },
        ],
        vehicles: [{ id: 21, plate_no: 'A 1', make_model: 'Hilux', license_doc_name: null }],
      } as unknown as PermitRead
      const update = vi.mocked(api.updatePermit).mockResolvedValue({
        ...permit, updated_at: 'v2', people: [permit.people[0], permit.people[2], { id: 14, name: 'New', uae_id: '784-4', role: 'Welder', nationality: null }],
      } as never)
      const personScan = vi.mocked(api.uploadPersonDocument).mockResolvedValue({ id: 7, updated_at: 'v3' } as never)
      const licence = vi.mocked(api.uploadVehicleDocument).mockResolvedValue({ id: 7 } as never)
      vi.mocked(api.scanEmiratesId).mockResolvedValue({ name: 'New', uae_id: '784-4', nationality: null })
      vi.mocked(api.scanVehicleLicence).mockRejectedValue(new Error('boom'))
      update.mockClear(); personScan.mockClear(); licence.mockClear()
      renderForm(permit)

      expect(screen.getAllByLabelText('Full name')).toHaveLength(3)
      expect(screen.getByText('2 UAE IDs missing')).toBeInTheDocument()
      await userEvent.type(screen.getAllByLabelText('Job / trade')[0], ' lead')
      await userEvent.click(screen.getAllByRole('button', { name: 'Remove this row' })[1])
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), scan('new.jpg'))
      await screen.findByDisplayValue('New')
      expect(screen.getByRole('button', { name: /save permit/i })).toBeDisabled()
      await userEvent.type(screen.getAllByLabelText('Job / trade')[2], 'Welder')
      await userEvent.upload(screen.getByLabelText('Scan licence'), scan('licence.jpg'))
      await screen.findByText(/licence attached, but it could not be read/i)
      await userEvent.click(screen.getByRole('button', { name: /save permit/i }))

      await waitFor(() => expect(licence).toHaveBeenCalledWith(7, 21, expect.objectContaining({ name: 'licence.jpg' }), false, 'v3'))
      expect(update).toHaveBeenCalledTimes(1)
      expect(update).toHaveBeenCalledWith(7, expect.objectContaining({
        people: [
          { id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician lead', nationality: null },
          { id: undefined, name: 'New', uae_id: '784-4', role: 'Welder', nationality: null },
        ],
        vehicles: [],
        remove_people: [12],
        remove_vehicles: [],
        seen_at: 'v1',
      }))
      expect(personScan).toHaveBeenCalledTimes(1)
      expect(personScan).toHaveBeenCalledWith(7, 14, expect.objectContaining({ name: 'new.jpg' }), false, 'v2')
    })

    it('attaches a missing scan without making the letter again', async () => {
      const permit = {
        ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
        created_at: '2026-08-01T00:00:00Z',
        updated_at: null,
        approval_state: 'approved',
        people: [{ id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: null, id_doc_name: null }],
      } as unknown as PermitRead
      const update = vi.mocked(api.updatePermit)
      const upload = vi.mocked(api.uploadPersonDocument).mockResolvedValue({ id: 7 } as never)
      vi.mocked(api.scanEmiratesId).mockResolvedValue({ name: 'Read', uae_id: '784-1', nationality: 'India' })
      update.mockClear(); upload.mockClear()
      renderForm(permit)
      expect(screen.getByText(i18n.t('permits.form.editRestart'))).toBeInTheDocument()
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      expect(await screen.findByText(i18n.t('permits.form.editScansOnly'))).toBeInTheDocument()
      const save = screen.getByRole('button', { name: /save permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      await waitFor(() => expect(upload).toHaveBeenCalledWith(
        7, 11, expect.objectContaining({ name: 'id.jpg' }), false, '2026-08-01T00:00:00Z',
      ))
      expect(update).not.toHaveBeenCalled()
    })

    const withAli = (extra: object = {}): PermitRead => ({
      ...editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }),
      updated_at: '2026-08-01T00:00:00Z',
      people: [{ id: 11, name: 'Ali', uae_id: '784-1', role: 'Electrician', nationality: null, id_doc_name: null }],
      ...extra,
    }) as unknown as PermitRead
    const omar = { id: 12, name: 'Omar', uae_id: '784-2', role: 'Driver', nationality: null, id_doc_name: null }
    const addOmar = async (): Promise<void> => {
      await userEvent.click(screen.getByRole('button', { name: /add another person/i }))
      await userEvent.type(screen.getAllByLabelText('Full name')[1], 'Omar')
      await userEvent.type(screen.getAllByLabelText('UAE ID')[1], '784-2')
      await userEvent.type(screen.getAllByLabelText('Job / trade')[1], 'Driver')
    }

    it('sends an unanswered edit again for the same version of the permit, which is then refused', async () => {
      const update = vi.mocked(api.updatePermit).mockReset()
        .mockRejectedValueOnce(new TypeError('offline'))
        .mockRejectedValueOnce(new ApiError(409, 'PERMIT_ROSTER_CHANGED', 'Moved'))
      const { onSaved, client } = openEdit(withAli())
      const refresh = vi.spyOn(client, 'invalidateQueries')
      await addOmar()
      vi.mocked(toast.error).mockClear()
      const save = screen.getByRole('button', { name: /save permit/i })
      for (const tries of [1, 2]) {
        await userEvent.click(save)
        await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(tries))
        await waitFor(() => expect(save).toBeEnabled())
        expect(update).toHaveBeenLastCalledWith(7, expect.objectContaining({ seen_at: '2026-08-01T00:00:00Z' }))
      }
      expect(toast.error).toHaveBeenLastCalledWith(i18n.t('permits.form.rosterChanged'))
      expect(refresh).toHaveBeenCalledWith({ queryKey: ['permit', 7] })
      expect(onSaved).not.toHaveBeenCalled()
    })

    it('attaches the scans and closes when the edit is saved without its letter', async () => {
      const permit = withAli()
      vi.mocked(api.updatePermit).mockReset().mockResolvedValue({
        ...withAli({ people: [permit.people[0], omar] }),
        letter_error: { code: 'BOOK_NOT_FOUND', message: 'Book 9 not found' },
      })
      const upload = vi.mocked(api.uploadPersonDocument).mockReset().mockResolvedValue({ id: 7 } as never)
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: 'Omar', uae_id: '784-2', nationality: null })
      vi.mocked(toast.error).mockClear()
      const { onSaved } = openEdit(permit)
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), scan('omar.jpg'))
      await screen.findByDisplayValue('Omar')
      await userEvent.type(screen.getAllByLabelText('Job / trade')[1], 'Driver')
      await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(upload).toHaveBeenCalledWith(7, 12, expect.objectContaining({ name: 'omar.jpg' }), false, '2026-08-01T00:00:00Z')
      expect(vi.mocked(toast.error).mock.calls[0][0]).toMatch(/was saved, but its letter/)
    })

    it('fills a saved row from its scan only when asked, because that makes the letter again', async () => {
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: 'Read', uae_id: '784-1', nationality: 'India' })
      renderForm(withAli({ approval_state: 'approved' }))
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      const fill = await screen.findByRole('button', { name: 'Fill in' })
      expect(screen.getByText('India')).toBeInTheDocument()
      expect(screen.getByLabelText('Nationality')).toHaveValue('')
      expect(screen.getByText(i18n.t('permits.form.editScansOnly'))).toBeInTheDocument()
      await userEvent.click(fill)
      expect(screen.getByLabelText('Nationality')).toHaveValue('India')
      expect(screen.getByLabelText('Full name')).toHaveValue('Ali')
      expect(screen.getByText(i18n.t('permits.form.editRestart'))).toBeInTheDocument()
      expect(fill).not.toBeInTheDocument()
      // A clearer scan that cannot be read does not take the chosen detail away.
      vi.mocked(api.scanEmiratesId).mockRejectedValue(new Error('unreadable'))
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('clearer.jpg'))
      expect(await screen.findByText(/attached, but it could not be read/i)).toBeInTheDocument()
      expect(screen.getByLabelText('Nationality')).toHaveValue('India')
    })

    it.each([[['work_residence']], [['green', 'work_residence']]])(
      'attaches only the scan to an older permit that has zones %j and no sites', async (zones) => {
        const upload = vi.mocked(api.uploadPersonDocument).mockReset().mockResolvedValue({ id: 7 } as never)
        const update = vi.mocked(api.updatePermit).mockReset()
        vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
        vi.mocked(api.scanVehicleLicence).mockReset().mockResolvedValue({})
        const licence = vi.mocked(api.uploadVehicleDocument).mockReset().mockResolvedValue({ id: 7 } as never)
        const { onSaved } = openEdit(withAli({
          access_areas: null, zones, approval_state: 'approved', vehicles: [{ id: 21, plate_no: 'A 1', license_doc_name: null }],
        }))
        await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
        expect(await screen.findByText(i18n.t('permits.form.editScansOnly'))).toBeInTheDocument()
        const site = screen.getByRole('button', { name: /al wathba 2.*red/i })
        await userEvent.click(site)
        expect(screen.getByText(i18n.t('permits.form.editRestart'))).toBeInTheDocument()
        await userEvent.click(site)
        await userEvent.upload(screen.getByLabelText('Scan licence'), scan('licence.jpg'))
        const save = screen.getByRole('button', { name: /save permit/i })
        await waitFor(() => expect(save).toBeEnabled())
        await userEvent.click(save)
        await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
        expect(upload).toHaveBeenCalledTimes(1)
        expect(licence).toHaveBeenCalledTimes(1)
        expect(update).not.toHaveBeenCalled()
      },
    )

    const twoScans = async (): Promise<HTMLElement> => {
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
      const pickers = screen.getAllByLabelText('Scan ID')
      await userEvent.upload(pickers[0], scan('ali.jpg'))
      await userEvent.upload(pickers[1], scan('omar.jpg'))
      await userEvent.type(screen.getByLabelText(/company/i), ' Two')
      const save = screen.getByRole('button', { name: /save permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      return save
    }

    it('sends no more scans once one is refused, although the edit is saved', async () => {
      const permit = withAli({ people: [withAli().people[0], omar] })
      vi.mocked(api.updatePermit).mockReset().mockResolvedValue({ ...permit })
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
        .mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No', { capability: 'permits.edit' }))
      vi.mocked(toast.warning).mockClear()
      const { onSaved, client } = openEdit(permit)
      client.setQueryData(['my-capabilities'], ['permits.view', 'permits.edit'])
      await userEvent.click(await twoScans())
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(upload).toHaveBeenCalledTimes(1)
      // At once: the refresh may fail.
      expect(client.getQueryData(['my-capabilities'])).toEqual(['permits.view'])
      expect(toast.warning).toHaveBeenCalledWith(i18n.t('permits.attachFailed', { count: 2 }), expect.anything())
    })

    it.each(['a new permit', 'an edit'])('opens nothing of %s after the session ended between the save and a scan', async (what) => {
      const permit = withAli()
      vi.mocked(api.updatePermit).mockReset().mockResolvedValue({ ...permit })
      vi.mocked(api.createPermit).mockReset().mockResolvedValue({ ...permit })
      const upload = vi.mocked(api.uploadPersonDocument).mockReset().mockRejectedValue(new ApiError(401, 'NOT_AUTHENTICATED', 'No'))
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
      const { onSaved, client } = openEdit(what === 'an edit' ? permit : null)
      client.setQueryData(['auth-me'], { id: 1 })
      client.setQueryData(['permit', 7], permit)
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      await userEvent.type(screen.getByLabelText(/company/i), ' Two')
      if (what !== 'an edit') {
        await userEvent.type(screen.getByLabelText('Full name'), 'Ali')
        await userEvent.type(screen.getByLabelText('UAE ID'), '784-1')
        await userEvent.type(screen.getByLabelText('Job / trade'), 'Electrician')
        await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
      }
      for (const kind of ['success', 'error', 'warning'] as const) vi.mocked(toast[kind]).mockClear()
      const save = screen.getByRole('button', { name: /save permit|issue permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(client.getQueryData(['auth-me'])).toBeNull())
      expect(client.getQueryData(['permit', 7])).toBeUndefined()
      expect(onSaved).not.toHaveBeenCalled()
      for (const kind of ['success', 'error', 'warning'] as const) expect(toast[kind]).not.toHaveBeenCalled()
    })

    it('leaves the next account alone when a scan it did not send is refused', async () => {
      let refuse: (reason: unknown) => void = () => {}
      vi.mocked(api.scanEmiratesId).mockReset().mockReturnValue(new Promise((_, reject) => { refuse = reject }))
      const { client } = openEdit(withAli())
      client.setQueryData(['auth-me'], { id: 1 })
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      client.setQueryData(['auth-me'], { id: 2 })
      await act(async () => refuse(new ApiError(401, 'NOT_AUTHENTICATED', 'No')))
      expect(await screen.findByText(/attached, but it could not be read/i)).toBeInTheDocument()
      expect(client.getQueryData(['auth-me'])).toEqual({ id: 2 })
    })

    it.each([[null], [{ id: 2 }]])('drops what is left of a save once the account is %j', async (next) => {
      const permit = withAli({ people: [withAli().people[0], omar] })
      let answer: (saved: PermitRead) => void = () => {}
      vi.mocked(api.updatePermit).mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve }))
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
      const { onSaved, client } = openEdit(permit)
      client.setQueryData(['auth-me'], { id: 1 })
      const save = await twoScans()
      await userEvent.click(save)
      for (const kind of ['success', 'error', 'warning'] as const) vi.mocked(toast[kind]).mockClear()
      client.setQueryData(['auth-me'], next)
      await act(async () => answer(permit))
      await waitFor(() => expect(save).toBeEnabled())
      expect(upload).not.toHaveBeenCalled()
      expect(onSaved).not.toHaveBeenCalled()
      for (const kind of ['success', 'error', 'warning'] as const) expect(toast[kind]).not.toHaveBeenCalled()
    })

    it('reads no more waiting scans once that is refused, but does after a server error', async () => {
      const read = vi.mocked(api.scanVehicleLicence).mockReset()
        .mockRejectedValueOnce(new ApiError(503, 'DOWN', 'Down')).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
      openEdit(null)
      await userEvent.upload(screen.getByLabelText(/scan several licences/i), ['1.jpg', '2.jpg', '3.jpg', '4.jpg'].map(scan))
      await waitFor(() => expect(screen.getAllByText(/attached, but it could not be read/i)).toHaveLength(4))
      expect(read).toHaveBeenCalledTimes(2)
    })

    it.each([[401, 'NOT_AUTHENTICATED'], [403, 'FORBIDDEN']])('reads no more IDs once a licence is refused with %i', async (status, code) => {
      let answer: (read: object) => void = () => {}
      const ids = vi.mocked(api.scanEmiratesId).mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve as never }))
      vi.mocked(api.scanVehicleLicence).mockReset().mockRejectedValue(new ApiError(status, code, 'No', status === 403 ? { capability: 'permits.edit' } : {}))
      openEdit(null)
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), ['1.jpg', '2.jpg', '3.jpg'].map(scan))
      await userEvent.upload(screen.getByLabelText(/scan several licences/i), ['4.jpg', '5.jpg'].map(scan))
      await waitFor(() => expect(screen.getAllByText(/licence attached, but it could not be read/i)).toHaveLength(2))
      await act(async () => answer({ name: 'Ali', uae_id: '784-1', nationality: null }))
      await waitFor(() => expect(screen.queryByText(/reading the scan/i)).not.toBeInTheDocument())
      expect(ids).toHaveBeenCalledTimes(1)
      expect(api.scanVehicleLicence).toHaveBeenCalledTimes(1)
    })

    it('drops chosen scans with the right to attach them, also when it comes back', async () => {
      let answer: (read: object) => void = () => {}
      const ids = vi.mocked(api.scanEmiratesId).mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve as never }))
      vi.mocked(api.createPermit).mockReset().mockResolvedValue({ id: 7, created_at: 'new', people: [{ id: 70 }], vehicles: [] } as never)
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
      const paper = vi.spyOn(api, 'uploadPermitDocument').mockReset()
      const { onSaved } = openEdit(null)
      await userEvent.type(screen.getByLabelText('Full name'), 'Ali')
      await userEvent.type(screen.getByLabelText('UAE ID'), '784-1')
      await userEvent.type(screen.getByLabelText('Job / trade'), 'Electrician')
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), ['1.jpg', '2.jpg', '3.jpg'].map(scan))
      await userEvent.upload(document.querySelector<HTMLInputElement>('input[accept="application/pdf,image/*"]')!, scan('paper.jpg'))
      try {
        caps.edit = false
        await userEvent.type(screen.getByLabelText(/company/i), 'AC')
        caps.edit = true
        await userEvent.type(screen.getByLabelText(/company/i), 'ME')
      } finally {
        caps.edit = true
      }
      await act(async () => answer({ name: 'Read', uae_id: '784-9', nationality: null }))
      expect(ids).toHaveBeenCalledTimes(1)
      // What was typed is still there, and is all that is issued.
      expect(screen.getAllByLabelText('Full name')[0]).toHaveValue('Ali')
      await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
      await userEvent.click(screen.getByRole('button', { name: /issue permit/i }))
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(upload).not.toHaveBeenCalled()
      expect(paper).not.toHaveBeenCalled()
    })

    it('says nothing about a scan that fails after another account signed in', async () => {
      const permit = withAli()
      let fail: (reason: unknown) => void = () => {}
      vi.mocked(api.uploadPersonDocument).mockReset().mockReturnValue(new Promise((_, reject) => { fail = reject }))
      vi.mocked(api.updatePermit).mockReset().mockResolvedValue({ ...permit })
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
      const { client, onSaved } = openEdit(permit)
      client.setQueryData(['auth-me'], { id: 1 })
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      await userEvent.type(screen.getByLabelText(/company/i), ' Two')
      const save = screen.getByRole('button', { name: /save permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      await waitFor(() => expect(api.uploadPersonDocument).toHaveBeenCalled())
      for (const kind of ['error', 'warning'] as const) vi.mocked(toast[kind]).mockClear()
      client.setQueryData(['auth-me'], { id: 2 })
      await act(async () => fail(new ApiError(503, 'DOWN', 'Down')))
      await waitFor(() => expect(save).toBeEnabled())
      for (const kind of ['error', 'warning'] as const) expect(toast[kind]).not.toHaveBeenCalled()
      expect(onSaved).not.toHaveBeenCalled()
    })

    it.each([false, true])('sends no scans when the right to edit went away during the save (back again: %s)', async (back) => {
      const permit = withAli({ people: [withAli().people[0], omar] })
      let answer: (saved: PermitRead) => void = () => {}
      vi.mocked(api.updatePermit).mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve }))
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
      const { onSaved, client } = openEdit(permit)
      client.setQueryData(['my-capabilities'], ['permits.edit'])
      await userEvent.click(await twoScans())
      client.setQueryData(['my-capabilities'], ['permits.view'])
      if (back) client.setQueryData(['my-capabilities'], ['permits.edit'])
      await act(async () => answer({ ...permit }))
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(upload).not.toHaveBeenCalled()
    })

    it('does not say saved when the permit was deleted between two scans', async () => {
      const permit = withAli({ people: [withAli().people[0], omar] })
      vi.mocked(api.updatePermit).mockReset().mockResolvedValue({ ...permit })
      vi.mocked(api.uploadPersonDocument).mockReset().mockResolvedValueOnce({ ...permit })
        .mockRejectedValue(new ApiError(404, 'PERMIT_NOT_FOUND', 'Gone'))
      const { onSaved, client } = openEdit(permit)
      client.setQueryData(['permit', 7], permit)
      vi.mocked(toast.success).mockClear()
      await userEvent.click(await twoScans())
      await waitFor(() => expect(client.getQueryData(['permit', 7])).toBeNull())
      expect(onSaved).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('takes spaces around stored text for no change', async () => {
      const update = vi.mocked(api.updatePermit).mockReset()
      vi.mocked(api.uploadPersonDocument).mockReset().mockResolvedValue({ id: 7 } as never)
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
      const { onSaved } = openEdit(withAli({ company: 'ACME ', purpose: 'Service ', approval_state: 'approved' }))
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      const save = screen.getByRole('button', { name: /save permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(update).not.toHaveBeenCalled()
    })

    it('asks who is signed in when reading a scan is refused', async () => {
      vi.mocked(api.scanEmiratesId).mockReset().mockRejectedValue(new ApiError(401, 'NOT_AUTHENTICATED', 'No'))
      const { client } = openEdit(withAli())
      const refresh = vi.spyOn(client, 'invalidateQueries')
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      await waitFor(() => expect(refresh).toHaveBeenCalledWith({ queryKey: ['auth-me'] }))
    })

    it('keeps the form and its scan when nothing could be saved', async () => {
      const permit = withAli()
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
        .mockRejectedValueOnce(new ApiError(503, 'DOWN', 'Down')).mockResolvedValue(permit)
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
      const { onSaved } = openEdit(permit)
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      const save = screen.getByRole('button', { name: /save permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      vi.mocked(toast.error).mockClear()
      vi.mocked(toast.success).mockClear()
      await userEvent.click(save)
      await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
      expect(onSaved).not.toHaveBeenCalled()
      expect(toast.success).not.toHaveBeenCalled()
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
      expect(upload).toHaveBeenLastCalledWith(7, 11, expect.objectContaining({ name: 'id.jpg' }), false, '2026-08-01T00:00:00Z')
    })

    it('attaches no scan to a permit that moved, and says so', async () => {
      const upload = vi.mocked(api.uploadPersonDocument).mockReset()
        .mockRejectedValue(new ApiError(409, 'PERMIT_ROSTER_CHANGED', 'Moved'))
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: null, uae_id: null, nationality: null })
      vi.mocked(toast.error).mockClear()
      const { onSaved } = openEdit(withAli())
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      const save = screen.getByRole('button', { name: /save permit/i })
      await waitFor(() => expect(save).toBeEnabled())
      await userEvent.click(save)
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t('permits.form.rosterChanged')))
      expect(upload).toHaveBeenLastCalledWith(7, 11, expect.anything(), false, '2026-08-01T00:00:00Z')
      expect(onSaved).not.toHaveBeenCalled()
    })

    it.each([[403, 'FORBIDDEN'], [404, 'PERMIT_NOT_FOUND']])('closes without asking when a save gets %i %s', async (status, code) => {
      vi.mocked(api.updatePermit).mockReset().mockRejectedValue(new ApiError(status, code, 'No'))
      const onOpenChange = vi.fn()
      render(
        <QueryClientProvider client={new QueryClient()}>
          <PermitFormDialog open permit={withAli()} onOpenChange={onOpenChange} onSaved={vi.fn()} />
        </QueryClientProvider>,
      )
      await userEvent.type(screen.getByLabelText('Job / trade'), ' lead')
      await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    })

    it('offers no scanning to someone who may issue a permit but not edit one', () => {
      caps.edit = false
      try {
        renderForm(null)
        expect(screen.getByRole('button', { name: /add another person/i })).toBeInTheDocument()
        expect(screen.queryByLabelText(/scan/i)).not.toBeInTheDocument()
      } finally {
        caps.edit = true
      }
    })

    it('keeps a pasted vehicle of which nothing was understood until someone deals with it', async () => {
      const update = vi.mocked(api.updatePermit).mockReset()
      renderForm(withAli())
      const paste = async (text: string): Promise<void> => {
        await userEvent.click(screen.getByRole('button', { name: /paste vehicles|paste.*vehicle/i }))
        fireEvent.change(screen.getAllByRole('textbox', { name: /plate/i }).find((field) => field.tagName === 'TEXTAREA')!, { target: { value: text } })
        await userEvent.click(screen.getByRole('button', { name: /add these vehicles/i }))
      }
      await paste('\tDubay\t\t\t\t\t03/14/2027')
      await paste('111\tDubai\tB\t888\tHilux\tWhite\t2027/03/14')
      expect(screen.getByDisplayValue('Hilux')).toBeInTheDocument()
      expect(screen.getAllByText(/Dubay, 03\/14\/2027/).length).toBeGreaterThan(0)
      expect(screen.getByRole('button', { name: /save permit/i })).toBeDisabled()
      expect(update).not.toHaveBeenCalled()
      await userEvent.click(screen.getAllByRole('button', { name: 'Remove this row' })[1])
      expect(screen.queryByText(/Dubay/)).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /save permit/i })).toBeEnabled()
    })

    it('keeps saying what it could not read in a pasted list', async () => {
      renderForm(withAli())
      await userEvent.click(screen.getByRole('button', { name: /paste vehicles|paste.*vehicle/i }))
      fireEvent.change(screen.getByRole('textbox', { name: /plate/i }), {
        target: { value: '111\tDubay\tB\t888\tHilux\tWhite\t03/14/2027' },
      })
      await userEvent.click(screen.getByRole('button', { name: /add these vehicles/i }))
      const note = screen.getByText(/not understood in the pasted list/i)
      expect(note).toHaveTextContent('Dubay, 03/14/2027')
      fireEvent.change(screen.getByLabelText(/registration expiry|expiry/i), { target: { value: '2027-03-14' } })
      expect(note).toHaveTextContent(/Dubay$/)
    })

    it('takes no more changes while it is being saved', async () => {
      vi.mocked(api.updatePermit).mockReset().mockReturnValue(new Promise(() => {}))
      renderForm(withAli())
      const job = screen.getByLabelText('Job / trade')
      await userEvent.type(job, ' lead')
      expect(job.closest('[inert]')).toBeNull()
      await userEvent.click(screen.getByRole('button', { name: /save permit/i }))
      expect(job.closest('[inert]')).not.toBeNull()
    })

    it('asks before closing when the only change is a dropped scan', async () => {
      vi.mocked(api.scanEmiratesId).mockReset().mockResolvedValue({ name: 'Dropped', uae_id: '784-3', nationality: null })
      renderForm(withAli())
      fireEvent.drop(screen.getByRole('button', { name: /add another person/i }), {
        dataTransfer: { types: ['Files'], files: [scan('dropped.jpg')] },
      })
      expect(await screen.findByDisplayValue('Dropped')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
      expect(await screen.findByText('Close without saving?')).toBeInTheDocument()
    })

    it.each([['الشارقه', 'الشارقة'], ['ام القيوين', 'أم القيوين'], ['Ras al-Khaimah', 'رأس الخيمة'], ['DXB', 'دبي']])(
      'reads the pasted emirate %s', (typed, emirate) => {
        expect(parsePastedVehicles(`1\t${typed}`)[0].plate_emirate).toBe(emirate)
      },
    )

    it('reads several licences, and adds vehicles pasted from a spreadsheet', async () => {
      vi.mocked(api.scanVehicleLicence)
        .mockReset()
        .mockResolvedValueOnce({ plate_no: '111', make_model: 'Hilux' })
        .mockResolvedValueOnce({ plate_no: '222', make_model: 'Patrol' })
      renderForm()
      await userEvent.upload(screen.getByLabelText(/scan several licences/i), [scan('a.jpg'), scan('b.jpg')])
      expect(await screen.findByDisplayValue('222')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /paste vehicles from excel/i }))
      await userEvent.click(screen.getByLabelText(/plate no\., emirate/i))
      await userEvent.paste('اللوحة\tالإمارة\n٣٣٣\tابوظبي\tB\t888\tنيسان\tأسود\t31/01/2028')
      expect(screen.getByText('Add or clear the pasted list')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /add these vehicles/i }))
      expect(screen.getAllByLabelText('Plate no.').map((input) => (input as HTMLInputElement).value)).toEqual(['111', '222', '333'])
      expect(screen.getAllByLabelText('Emirate')[2]).toHaveValue('أبوظبي')
      expect(screen.getAllByLabelText('Reg. expiry')[2]).toHaveValue('2028-01-31')
    })

    it('says why an edit cannot be saved', async () => {
      renderForm(editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false }))
      expect(screen.queryByText('At least one zone')).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: /al wathba 1.*green/i }))
      expect(screen.getByRole('button', { name: /save/i })).toBeDisabled()
      expect(screen.getByText('At least one zone')).toBeInTheDocument()
    })

    it('ignores the answer for a scan that was replaced', async () => {
      const answers: ((name: string) => void)[] = []
      vi.spyOn(api, 'scanEmiratesId').mockImplementation(() => new Promise((resolve) => {
        answers.push((name) => resolve({ name, uae_id: '784-1', nationality: null }))
      }))
      renderForm()
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('wrong.jpg'))
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('right.jpg'))
      expect(screen.getByText('The scan to finish reading')).toBeInTheDocument()
      answers[0]('Wrong')
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
      expect(screen.getByLabelText('Full name')).toHaveValue('')
      answers[1]('Right')
      expect(await screen.findByDisplayValue('Right')).toBeInTheDocument()
    })

    it('asks before closing with unsaved details, but not when nothing was entered', async () => {
      const onOpenChange = vi.fn()
      const form = (
        <QueryClientProvider client={new QueryClient()}>
          <PermitFormDialog open onOpenChange={onOpenChange} onSaved={vi.fn()} />
        </QueryClientProvider>
      )
      const first = render(form)
      await userEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      first.unmount()
      onOpenChange.mockClear()

      render(form)
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      await userEvent.keyboard('{Escape}')
      expect(onOpenChange).not.toHaveBeenCalled()
      await userEvent.click(await screen.findByRole('button', { name: /close without saving/i }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })

    it('asks before Back or a reload drops what was entered', async () => {
      renderForm()
      await userEvent.type(screen.getByLabelText(/company/i), 'ACME')
      const reload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(reload)
      expect(reload.defaultPrevented).toBe(true)
      await act(() => router.navigate(-1))
      expect(await screen.findByText('Close without saving?')).toBeInTheDocument()
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.getByLabelText(/company/i)).toHaveValue('ACME')
      expect(router.state.location.pathname).toBe('/')

      await act(() => router.navigate(-1))
      await userEvent.click(await screen.findByRole('button', { name: /close without saving/i }))
      expect(await screen.findByText('Register')).toBeInTheDocument()
    })

    it('does not issue the permit while a pasted list is not added', async () => {
      renderForm()
      await userEvent.click(screen.getByRole('button', { name: /paste from excel/i }))
      await userEvent.type(screen.getByLabelText(/copy the rows in excel/i), 'Omar')
      expect(screen.getByText('Add or clear the pasted list')).toBeInTheDocument()
      await userEvent.clear(screen.getByLabelText(/copy the rows in excel/i))
      expect(screen.queryByText('Add or clear the pasted list')).not.toBeInTheDocument()
    })

    it('keeps what was typed while the scan was being read', async () => {
      let answer = (): void => {}
      vi.spyOn(api, 'scanEmiratesId').mockReturnValue(new Promise((resolve) => {
        answer = () => resolve({ name: 'Read name', uae_id: '784-1', nationality: null })
      }))
      renderForm()
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('id.jpg'))
      await userEvent.type(screen.getByLabelText('Full name'), 'Typed name')
      answer()
      expect(await screen.findByDisplayValue('784-1')).toBeInTheDocument()
      expect(screen.getByLabelText('Full name')).toHaveValue('Typed name')
    })

    it('drops what the replaced scan filled and keeps what was typed', async () => {
      vi.spyOn(api, 'scanEmiratesId')
        .mockResolvedValueOnce({ name: 'First', uae_id: '784-1', nationality: 'Nepal' })
        .mockResolvedValueOnce({ name: null, uae_id: '784-2', nationality: null })
      renderForm()
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('first.jpg'))
      await screen.findByDisplayValue('First')
      await userEvent.type(screen.getByLabelText('Job / trade'), 'Driver')
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('second.jpg'))
      expect(await screen.findByDisplayValue('784-2')).toBeInTheDocument()
      expect(screen.getByLabelText('Full name')).toHaveValue('')
      expect(screen.getByLabelText('Job / trade')).toHaveValue('Driver')
    })

    it('keeps a corrected name when a clearer scan is read', async () => {
      vi.spyOn(api, 'scanEmiratesId').mockResolvedValue({ name: 'Misread', uae_id: '784-1', nationality: null })
      renderForm()
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('blurred.jpg'))
      const name = await screen.findByDisplayValue('Misread')
      await userEvent.clear(name)
      await userEvent.type(name, 'Corrected')
      await userEvent.upload(screen.getByLabelText('Scan ID'), scan('clear.jpg'))
      await waitFor(() => expect(api.scanEmiratesId).toHaveBeenCalledTimes(2))
      expect(await screen.findByDisplayValue('784-1')).toBeInTheDocument()
      expect(screen.getByLabelText('Full name')).toHaveValue('Corrected')
    })

    it('closes an edit on Back and stays on the page, asking only when it changed', async () => {
      const onOpenChange = vi.fn()
      const permit = editPermit({ al_wathba_1: ['green'], al_wathba_2: [], work_residence: false })
      render(
        <QueryClientProvider client={new QueryClient()}>
          <PermitFormDialog open permit={permit} onOpenChange={onOpenChange} onSaved={vi.fn()} />
        </QueryClientProvider>,
      )
      await act(() => router.navigate(-1))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      onOpenChange.mockClear()

      await userEvent.type(screen.getByLabelText(/company/i), ' LLC')
      await act(() => router.navigate(-1))
      expect(onOpenChange).not.toHaveBeenCalled()
      await userEvent.click(await screen.findByRole('button', { name: /close without saving/i }))
      expect(onOpenChange).toHaveBeenCalledWith(false)
      expect(router.state.location.pathname).toBe('/')
    })

    it('finds the last permit of a company spelled with another hamza', async () => {
      vi.spyOn(api, 'listPermits').mockResolvedValue({
        items: [{ id: 3, permit_no: 'PMT-3', company: 'شركة الأمانة', derived_status: 'expired', people_count: 1, vehicle_count: 0 }],
        total: 1, limit: 20, offset: 0,
      } as never)
      renderForm()
      await userEvent.type(screen.getByLabelText(/company/i), 'شركه الامانه')
      expect(await screen.findByRole('button', { name: /copy its details/i })).toBeEnabled()
    })

    it('does not read a waiting scan whose row was removed', async () => {
      let first = (): void => {}
      const read = vi.spyOn(api, 'scanEmiratesId')
        .mockReturnValueOnce(new Promise((resolve) => {
          first = () => resolve({ name: 'One', uae_id: '784-1', nationality: null })
        }))
        .mockResolvedValue({ name: 'Three', uae_id: '784-3', nationality: null })
      renderForm()
      const third = scan('3.jpg')
      await userEvent.upload(screen.getByLabelText(/scan several ids/i), [scan('1.jpg'), scan('2.jpg'), third])
      await userEvent.click(screen.getAllByRole('button', { name: 'Remove this row' })[1])
      first()
      expect(await screen.findByDisplayValue('Three')).toBeInTheDocument()
      expect(read).toHaveBeenCalledTimes(2)
      expect(read).toHaveBeenLastCalledWith(third)
    })

    it('walks through steps on a phone and leads back to what is missing', async () => {
      mobile.value = true
      try {
        renderForm()
        expect(screen.getByText('Step 1 of 5: Company')).toBeInTheDocument()
        expect(screen.getByLabelText('Full name')).not.toBeVisible()
        for (let step = 0; step < 4; step += 1) await userEvent.click(screen.getByRole('button', { name: 'Next' }))
        expect(screen.getByRole('button', { name: /issue permit/i })).toBeDisabled()
        await userEvent.click(screen.getByRole('button', { name: 'At least one person' }))
        expect(screen.getByLabelText('Full name')).toBeVisible()
        await userEvent.click(screen.getByRole('button', { name: /paste from excel/i }))
        await userEvent.type(screen.getByLabelText(/copy the rows in excel/i), 'Omar')
        await userEvent.click(screen.getByRole('button', { name: 'Next' }))
        await userEvent.click(screen.getByRole('button', { name: 'Back' }))
        expect(screen.getByLabelText(/copy the rows in excel/i)).toHaveValue('Omar')
      } finally {
        mobile.value = false
      }
    })
  })
