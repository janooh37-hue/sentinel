import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import i18n from '@/lib/i18n'

import { ApiError, api } from '@/lib/api'
import { AuthProvider } from '@/lib/AuthProvider'
import { useAuth } from '@/lib/authContext'
import { toast } from '@/lib/toast'
import { PermitDetailDialog } from './PermitDetailDialog'

const caps = vi.hoisted(() => ({ edit: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ isLoading: false, has: (cap: string) => cap !== 'permits.edit' || caps.edit }),
}))

vi.mock('@/lib/toast', () => ({ toast: { loading: vi.fn(() => 'pending-upload'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const basePermit = {
  id: 99,
  permit_no: 'PMT-0099',
  company: 'Test Corp',
  zones: ['green', 'red'] as const,
  access_areas: { al_wathba_1: ['green'], al_wathba_2: ['red'], work_residence: false },
  start_date: '2026-08-06',
  validity: { value: 1, unit: 'month' },
  end_date: '2026-09-06',
  status: 'active' as const,
  created_at: '2026-07-01T00:00:00',
  derived_status: 'active' as const,
  duration_days: 31,
  days_remaining: 90,
  people_count: 1,
  vehicle_count: 1,
  has_document: false,
  purpose: null,
  notes: null,
  revoked_at: null,
  revoke_reason: null,
  updated_at: null,
  document_name: null,
  people: [],
  vehicles: [],
  manager_id: null,
}

vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...mod,
    api: {
      ...mod.api,
      getPermit: vi.fn(),
      getBook: vi.fn(),
      submitPermitApproval: vi.fn(),
      listManagers: vi.fn().mockResolvedValue([
        { id: 4, name_en: 'First Manager', active: true, user_id: 40 },
        { id: 5, name_en: 'Second Manager', active: true, user_id: 50 },
        { id: 6, name_en: 'No Account', active: true, user_id: null },
      ]),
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

let client: QueryClient
function renderDetail(permitOverrides: object = {}, onOpenPermit = vi.fn(), onOpenChange = vi.fn()) {
  vi.spyOn(api, 'getPermit').mockResolvedValue({ ...basePermit, ...permitOverrides } as never)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <PermitDetailDialog permitId={99} open onOpenChange={onOpenChange} onEdit={vi.fn()} onNotFound={vi.fn()} onOpenPermit={onOpenPermit} />
    </QueryClientProvider>,
  )
}


beforeEach(async () => {
  await i18n.changeLanguage('en')
})
describe('PermitDetailDialog', () => {
  it('shows 1/5 book ref and vehicle colour when present', async () => {
    renderDetail({
      book_ref: '1/5/GSSG/0042',
      book_id: 7,
      vehicles: [
        {
          id: 1,
          permit_id: 99,
          plate_no: 'A 1',
          plate_emirate: null,
          make_model: null,
          driver_name: null,
          licence_doc_name: null,
          created_at: '2026-07-01T00:00:00',
          removed_at: null,
          colour: 'White',
          reg_expiry: '2027-03-14',
        },
      ],
    })

    await waitFor(() => expect(screen.getByText('1/5/GSSG/0042')).toBeInTheDocument())
    expect(screen.getByText('White')).toBeInTheDocument()
    // Print button present when book_id is set
    expect(screen.getByRole('button', { name: /print permit/i })).toBeInTheDocument()
  })
  it('shows full structured access pairings', async () => {
    renderDetail()
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())
    expect(screen.getByText('Access areas')).toBeInTheDocument()
    expect(screen.getByText('Al Wathba 1 · Green zone')).toBeInTheDocument()
    expect(screen.getByText('Al Wathba 2 · Red zone')).toBeInTheDocument()
  })

  it('names what only the letter has, and updates the permit from it', async () => {
    const none = {
      people_added: [], people_changed: [], people_removed: [],
      vehicles_added: [], vehicles_changed: [], vehicles_removed: [], replaced: [], unread: [], token: '7-1',
    }
    vi.spyOn(api, 'getPermitLetterChanges')
      .mockResolvedValueOnce({ ...none, people_added: ['Khalid', 'Omar'], vehicles_added: ['67890'] })
      .mockResolvedValueOnce({
        ...none, token: '8-1',
        people_changed: [{ old: 'Khalid · Driver', new: 'Khalid · Electrician' }],
        replaced: [{ old: '12345 · Dubai', new: '99999 · Dubai' }],
      })
      .mockResolvedValue({ ...none, token: '' })
    const apply = vi.spyOn(api, 'applyPermitLetterChanges')
      .mockRejectedValueOnce(new ApiError(409, 'PERMIT_LETTER_MOVED', 'Moved'))
      .mockResolvedValue({ ...basePermit } as never)
    renderDetail({ book_id: 7 })
    const notice = await screen.findByRole('region', { name: /edited in word/i })
    expect(notice).toHaveTextContent('People only in the letter: Khalid, Omar')
    expect(notice).toHaveTextContent('Vehicles only in the letter: 67890')
    await userEvent.click(within(notice).getByRole('button', { name: /update permit from letter/i }))
    expect(apply).toHaveBeenLastCalledWith(99, '7-1')
    // The letter moved on, so the person sees what is there now before agreeing to it.
    await waitFor(() => expect(notice).toHaveTextContent('Other details in the letter: 12345 · Dubai becomes 99999 · Dubai'))
    expect(notice).toHaveTextContent('Other details in the letter: Khalid · Driver becomes Khalid · Electrician')
    await userEvent.click(within(notice).getByRole('button', { name: /update permit from letter/i }))
    expect(apply).toHaveBeenLastCalledWith(99, '8-1')
    await waitFor(() => expect(notice).not.toBeInTheDocument())
  })

  it('takes the letter notice away with the right to edit permits', async () => {
    const changes = {
      people_added: ['Khalid'], people_changed: [], people_removed: [],
      vehicles_added: [], vehicles_changed: [], vehicles_removed: [], replaced: [], unread: [], token: '7-1',
    }
    vi.spyOn(api, 'getPermitLetterChanges').mockResolvedValue(changes)
    const apply = vi.spyOn(api, 'applyPermitLetterChanges')
      .mockRejectedValueOnce(new ApiError(503, 'DOWN', 'Down'))
      .mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
    renderDetail({ book_id: 7 })
    const notice = await screen.findByRole('region', { name: /edited in word/i })
    const update = within(notice).getByRole('button', { name: /update permit from letter/i })
    await userEvent.click(update)
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(update).toBeEnabled())
    expect(notice).toHaveTextContent('Khalid')
    await userEvent.click(update)
    await waitFor(() => expect(notice).not.toBeInTheDocument())
    expect(screen.queryByText(/Khalid/)).not.toBeInTheDocument()
  })

  const onlyInLetter = {
    people_added: ['Khalid'], people_changed: [], people_removed: [],
    vehicles_added: [], vehicles_changed: [], vehicles_removed: [], replaced: [], unread: [], token: '7-1',
  }
  const withClient = (): { client: QueryClient; onNotFound: ReturnType<typeof vi.fn> } => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onNotFound = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <PermitDetailDialog permitId={99} open onOpenChange={vi.fn()} onEdit={vi.fn()} onNotFound={onNotFound} onOpenPermit={vi.fn()} />
      </QueryClientProvider>,
    )
    return { client, onNotFound }
  }

  it('asks who is signed in after an update from the letter gets 401', async () => {
    vi.spyOn(api, 'getPermit').mockResolvedValue({ ...basePermit, book_id: 7 } as never)
    vi.spyOn(api, 'getPermitLetterChanges').mockResolvedValue(onlyInLetter)
    vi.spyOn(api, 'applyPermitLetterChanges').mockRejectedValue(new ApiError(401, 'NOT_AUTHENTICATED', 'No'))
    const { client } = withClient()
    const refresh = vi.spyOn(client, 'invalidateQueries')
    await userEvent.click(await screen.findByRole('button', { name: /update permit from letter/i }))
    await waitFor(() => expect(refresh).toHaveBeenCalledWith({ queryKey: ['auth-me'] }))
  })

  it('drops a deleted permit at once, whether or not it can be read again', async () => {
    const read = vi.spyOn(api, 'getPermit').mockResolvedValueOnce({ ...basePermit, book_id: 7 } as never)
    vi.spyOn(api, 'getPermitLetterChanges').mockResolvedValueOnce(onlyInLetter).mockRejectedValue(new ApiError(503, 'DOWN', 'Down'))
    vi.spyOn(api, 'applyPermitLetterChanges').mockRejectedValue(new ApiError(404, 'PERMIT_NOT_FOUND', 'Gone'))
    const { client, onNotFound } = withClient()
    const update = await screen.findByRole('button', { name: /update permit from letter/i })
    read.mockRejectedValue(new ApiError(503, 'DOWN', 'Down'))
    await userEvent.click(update)
    await waitFor(() => expect(onNotFound).toHaveBeenCalled())
    expect(client.getQueryData(['permit', 99])).toBeNull()
    expect(client.getQueryData(['permit', 99, 'letter-changes'])).toBeNull()
    expect(screen.queryByText(/Khalid/)).not.toBeInTheDocument()
  })

  it.each([
    ['getPermit', 404, 'PERMIT_NOT_FOUND', null],
    ['getPermit', 403, 'FORBIDDEN', 'my-capabilities'],
    ['getPermit', 401, 'NOT_AUTHENTICATED', 'auth-me'],
    ['getPermitLetterChanges', 404, 'PERMIT_NOT_FOUND', null],
  ] as const)('leaves nothing behind when %s is refused later with %i', async (method, status, code, asked) => {
    vi.spyOn(api, 'getPermit').mockReset().mockResolvedValueOnce({ ...basePermit, book_id: 7 } as never)
      .mockRejectedValue(new ApiError(503, 'DOWN', 'Down'))
    vi.spyOn(api, 'getPermitLetterChanges').mockReset().mockResolvedValueOnce(onlyInLetter)
      .mockRejectedValue(new ApiError(503, 'DOWN', 'Down'))
    const { client, onNotFound } = withClient()
    await screen.findByRole('button', { name: /update permit from letter/i })
    const refresh = vi.spyOn(client, 'invalidateQueries')
    vi.mocked(api[method]).mockReset().mockRejectedValue(new ApiError(status, code, 'No'))
    await act(() => client.refetchQueries({ queryKey: ['permit', 99] }))
    // When the session is over, the page itself goes: see AuthProvider.
    if (status === 401) await waitFor(() => expect(client.getQueryData(['auth-me'])).toBeNull())
    else await waitFor(() => expect(onNotFound).toHaveBeenCalled())
    await waitFor(() => expect(client.getQueryData(['permit', 99, 'letter-changes']) ?? null).toBeNull())
    expect(client.getQueryData(['permit', 99]) ?? null).toBeNull()
    if (asked) expect(refresh).toHaveBeenCalledWith({ queryKey: [asked] })
  })

  it('drops what was being added with the right to edit, also when it comes back', async () => {
    vi.spyOn(api, 'getPermit').mockReset().mockImplementation(async () => ({ ...basePermit }) as never)
    vi.spyOn(api, 'scanEmiratesId').mockResolvedValue({ name: 'Read', uae_id: '784-9', nationality: null })
    const { client } = withClient()
    await screen.findByText('Test Corp')
    await userEvent.upload(screen.getByLabelText(/scan several ids/i), new File(['x'], 'id.jpg', { type: 'image/jpeg' }))
    await screen.findByDisplayValue('Read')
    const show = (company: string): Promise<unknown> => {
      act(() => client.setQueryData(['permit', 99], { ...basePermit, company }))
      return screen.findByText(company)
    }
    try {
      caps.edit = false
      await show('Without')
      expect(screen.queryByDisplayValue('Read')).not.toBeInTheDocument()
      caps.edit = true
      await show('With')
    } finally {
      caps.edit = true
    }
    expect(screen.getByLabelText(/scan several ids/i)).toBeInTheDocument()
    expect(screen.queryByDisplayValue('Read')).not.toBeInTheDocument()
    expect(screen.queryByText(/attached and read/i)).not.toBeInTheDocument()
  })

  it.each(['letter', 'permit'])('leaves the next account alone when a late answer refuses the old one (%s)', async (what) => {
    let refuse: (reason: unknown) => void = () => {}
    const late = (): Promise<never> => new Promise((_, reject) => { refuse = reject })
    vi.spyOn(api, 'getPermit').mockReset().mockResolvedValue({ ...basePermit, book_id: 7, manager_id: 4 } as never)
    vi.spyOn(api, 'getPermitLetterChanges').mockReset().mockResolvedValue(onlyInLetter)
    vi.spyOn(api, 'applyPermitLetterChanges').mockReset().mockImplementation(late)
    vi.spyOn(api, 'submitPermitApproval').mockReset().mockImplementation(late)
    vi.mocked(toast.error).mockClear()
    const { client } = withClient()
    client.setQueryData(['auth-me'], { id: 1 })
    await userEvent.click(await screen.findByRole('button', { name: what === 'letter' ? /update permit from letter/i : /send for approval/i }))
    if (what === 'permit') {
      await screen.findByRole('option', { name: 'First Manager' })
      await userEvent.click(screen.getByRole('button', { name: 'Send to manager' }))
      await waitFor(() => expect(api.submitPermitApproval).toHaveBeenCalled())
    }
    client.setQueryData(['auth-me'], { id: 2 })
    client.setQueryData(['other'], 'of account 2')
    await act(async () => refuse(new ApiError(401, 'NOT_AUTHENTICATED', 'No')))
    expect(client.getQueryData(['auth-me'])).toEqual({ id: 2 })
    expect(client.getQueryData(['other'])).toBe('of account 2')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('takes no right to edit away when only the letter is refused', async () => {
    vi.spyOn(api, 'getPermit').mockReset().mockResolvedValue({ ...basePermit, book_id: 7 } as never)
    vi.spyOn(api, 'getPermitLetterChanges').mockReset().mockResolvedValue({ ...onlyInLetter, people_added: [] })
    vi.spyOn(api, 'getBook').mockReset().mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'You do not have access to this revision.'))
    vi.mocked(toast.error).mockClear()
    const { client } = withClient()
    client.setQueryData(['my-capabilities'], ['permits.view', 'permits.edit'])
    await userEvent.type((await screen.findAllByLabelText('Full name'))[0], 'Omar')
    await userEvent.click(screen.getByRole('button', { name: /print permit/i }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(client.getQueryData(['my-capabilities'])).toEqual(['permits.view', 'permits.edit'])
    expect(screen.getAllByLabelText('Full name')[0]).toHaveValue('Omar')
  })

  it('opens a permit again as soon as the right to see it is back', async () => {
    vi.spyOn(api, 'getPermit').mockReset().mockResolvedValue({ ...basePermit } as never)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
    client.setQueryData(['permit', 99], null)
    const onNotFound = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <PermitDetailDialog permitId={99} open onOpenChange={vi.fn()} onEdit={vi.fn()} onNotFound={onNotFound} onOpenPermit={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(await screen.findByText('Test Corp')).toBeInTheDocument()
    expect(onNotFound).not.toHaveBeenCalled()
  })

  it('does not let an older read bring the letter names back after a refusal', async () => {
    let answer: (changes: typeof onlyInLetter) => void = () => {}
    vi.spyOn(api, 'getPermit').mockResolvedValue({ ...basePermit, book_id: 7 } as never)
    vi.spyOn(api, 'getPermitLetterChanges').mockResolvedValueOnce(onlyInLetter)
      .mockReturnValue(new Promise((resolve) => { answer = resolve }))
    vi.spyOn(api, 'applyPermitLetterChanges').mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
    const { client } = withClient()
    const update = await screen.findByRole('button', { name: /update permit from letter/i })
    void client.refetchQueries({ queryKey: ['permit', 99, 'letter-changes'] })
    await userEvent.click(update)
    await waitFor(() => expect(screen.queryByText(/Khalid/)).not.toBeInTheDocument())
    await act(async () => answer(onlyInLetter))
    expect(client.getQueryData(['permit', 99, 'letter-changes'])).toBeNull()
    expect(screen.queryByText(/Khalid/)).not.toBeInTheDocument()
  })

  it('replaces a scan for the version that is shown, and fills nothing in', async () => {
    const upload = vi.spyOn(api, 'uploadVehicleDocument').mockReset()
      .mockRejectedValueOnce(new ApiError(409, 'PERMIT_ROSTER_CHANGED', 'Moved'))
      .mockResolvedValue({ ...basePermit, updated_at: 'v2' } as never)
    const read = vi.spyOn(api, 'getPermit').mockReset().mockResolvedValue({
      ...basePermit, updated_at: 'v1', vehicles: [{ id: 5, permit_id: 99, plate_no: 'A 1', license_doc_name: null, removed_at: null }],
    } as never)
    withClient()
    await screen.findByText('Test Corp')
    const licence = new File(['x'], 'licence.jpg', { type: 'image/jpeg' })
    const picker = (await screen.findByText('A 1', { selector: 'span' })).closest('li')!.querySelector<HTMLInputElement>('input[type=file]')!
    const reads = read.mock.calls.length
    await userEvent.upload(picker, licence)
    await waitFor(() => expect(upload).toHaveBeenCalledWith(99, 5, licence, false, 'v1'))
    // Refused because it moved: what is shown is read again.
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(reads))
  })

  it('Add vehicle sends the chosen emirate', async () => {
    const addSpy = vi
      .spyOn(api, 'addPermitVehicle')
      .mockResolvedValue({ ...basePermit } as never)

    renderDetail()
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    await userEvent.type(screen.getByPlaceholderText('Plate no.'), 'A 5')
    await userEvent.selectOptions(screen.getByLabelText(/emirate/i), 'دبي')
    await userEvent.click(screen.getByRole('button', { name: /add vehicle/i }))

    await waitFor(() =>
      expect(addSpy).toHaveBeenCalledWith(99, expect.objectContaining({ plate_emirate: 'دبي' })),
    )
  })

  it('sets the emirate on a vehicle already on the permit', async () => {
    const patchSpy = vi
      .spyOn(api, 'updatePermitVehicle')
      .mockResolvedValue({ ...basePermit } as never)

    renderDetail({
      vehicles: [
        {
          id: 5,
          permit_id: 99,
          plate_no: 'A 1',
          plate_emirate: null,
          make_model: null,
          driver_name: null,
          licence_doc_name: null,
          created_at: '2026-07-01T00:00:00',
          removed_at: null,
          colour: null,
          reg_expiry: null,
        },
      ],
    })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    await userEvent.selectOptions(screen.getByLabelText(/emirate — a 1/i), 'دبي')
    await waitFor(() =>
      expect(patchSpy).toHaveBeenCalledWith(99, 5, expect.objectContaining({ plate_emirate: 'دبي' })),
    )
  })

  it('keeps generated document history inert when book_id is absent', async () => {
    vi.mocked(api.getBook).mockClear()
    renderDetail({ book_id: null, book_ref: null })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())
    expect(screen.queryByRole('region', { name: /generated permit documents/i })).not.toBeInTheDocument()
    expect(api.getBook).not.toHaveBeenCalled()
  })
  it('hides Print button when book_id is absent', async () => {
    renderDetail({ book_id: null, book_ref: null })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /print permit/i })).not.toBeInTheDocument()
  })
  it('refetches generated history after a structured permit mutation', async () => {
    const getBookSpy = vi.spyOn(api, 'getBook')
      .mockResolvedValueOnce({
        id: 7,
        versions: [{
          id: 1,
          version_no: 1,
          status: 'none',
          document_id: 1,
          docx_url: '/v1.docx',
          pdf_url: '/v1.pdf',
          signed_pdf_url: null,
          manager_sig_embedded: false,
        }],
      } as never)
      .mockResolvedValueOnce({
        id: 7,
        versions: [{
          id: 2,
          version_no: 2,
          status: 'none',
          document_id: 2,
          docx_url: '/v2.docx',
          pdf_url: '/v2.pdf',
          signed_pdf_url: null,
          manager_sig_embedded: false,
        }],
      } as never)
    vi.spyOn(api, 'addPermitVehicle').mockResolvedValue({ ...basePermit, book_id: 7 } as never)

    renderDetail({ book_id: 7, book_ref: '1/5/GSSG/0007' })
    await waitFor(() => expect(screen.getByText('v1')).toBeInTheDocument())
    await userEvent.type(screen.getByPlaceholderText('Plate no.'), 'A 5')
    await userEvent.click(screen.getByRole('button', { name: /add vehicle/i }))
    await waitFor(() => expect(getBookSpy).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('v2')).toBeInTheDocument()
  })

  it('calls getBook on Print click and opens the PDF URL', async () => {
    vi.spyOn(api, 'getBook').mockResolvedValue({
      id: 7,
      versions: [
        {
          id: 1,
          version_no: 1,
          document_id: 42,
          pdf_url: '/api/v1/documents/42/download?format=pdf',
          manager_sig_embedded: false,
          status: 'none',
        },
      ],
    } as never)

    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)

    renderDetail({ book_id: 7, book_ref: '1/5/GSSG/0042' })
    await waitFor(() => expect(screen.getByText('1/5/GSSG/0042')).toBeInTheDocument())

    screen.getByRole('button', { name: /print permit/i }).click()

    await waitFor(() => expect(openSpy).toHaveBeenCalledWith(
      '/api/v1/documents/42/download?format=pdf',
      '_blank',
      'noopener',
    ))

    openSpy.mockRestore()
  })

  it('draft letter shows Draft badge and Send for approval; clicking submits', async () => {
    const submitSpy = vi
      .spyOn(api, 'submitPermitApproval')
      .mockResolvedValue({ ...basePermit, book_id: 7, approval_state: 'pending' } as never)

    renderDetail({ book_id: 7, book_ref: '1/5/GSSG/0042', approval_state: 'none', manager_id: 4 })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    expect(screen.getByText('Draft')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /send for approval/i }))
    // The permit's own manager is offered first, and another one can be chosen.
    await screen.findByRole('option', { name: 'Second Manager' })
    const signer = screen.getByRole('combobox', { name: 'Signing manager' })
    expect(signer).toHaveValue('4')
    expect(submitSpy).not.toHaveBeenCalled()
    await userEvent.selectOptions(signer, '6')
    expect(screen.getByRole('button', { name: 'Send to manager' })).toBeDisabled()
    expect(screen.getByText('Choose a signing manager who has a login account.')).toBeVisible()
    await userEvent.selectOptions(signer, '5')
    await userEvent.click(screen.getByRole('button', { name: 'Send to manager' }))
    await waitFor(() => expect(submitSpy).toHaveBeenCalledWith(99, 5))
  })

  it('pending letter shows the Pending badge and hides the send button', async () => {
    renderDetail({ book_id: 7, book_ref: '1/5/GSSG/0042', approval_state: 'pending' })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    expect(screen.getByText('Pending approval')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /send for approval/i })).not.toBeInTheDocument()
  })

  it('rejected letter offers to re-send', async () => {
    renderDetail({ book_id: 7, book_ref: '1/5/GSSG/0042', approval_state: 'rejected' })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    expect(screen.getByText('Rejected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /send for approval/i })).toBeInTheDocument()
  })

  it('revoked permit hides the send button even while draft', async () => {
    renderDetail({
      book_id: 7,
      book_ref: '1/5/GSSG/0042',
      approval_state: 'none',
      status: 'revoked',
      derived_status: 'revoked',
    })
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /send for approval/i })).not.toBeInTheDocument()
  })
})
  it('renders start date and validity period and the last valid day', async () => {
    renderDetail()
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    const validityFact = screen.getByText('Starts 06 Aug 2026').closest('dd')
    expect(validityFact).toHaveTextContent('Starts 06 Aug 2026')
    expect(validityFact).toHaveTextContent('Permit time: 1 month')
    expect(screen.getByText('Permit time: 1 month')).toBeInTheDocument()
    expect(validityFact).toHaveTextContent(/Ends 06 Sept? 2026/)
  })

  it('pluralizes a six-month detail period in English', async () => {
    renderDetail({ validity: { value: 6, unit: 'month' } })
    await waitFor(() => expect(screen.getByText('Permit time: 6 months')).toBeInTheDocument())
  })

  it('renders Arabic detail period and localized date direction', async () => {
    await i18n.changeLanguage('ar')
    try {
      renderDetail({ validity: { value: 6, unit: 'month' } })
      await waitFor(() => expect(screen.getByText(/مدة التصريح: 6 أشهر/)).toBeInTheDocument())
      expect(document.documentElement.dir).toBe('rtl')
      expect(screen.getByText(/يبدأ في/)).toBeInTheDocument()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('renders Arabic one- and two-month detail periods', async () => {
    await i18n.changeLanguage('ar')
    try {
      const oneMonth = renderDetail({ validity: { value: 1, unit: 'month' } })
      await waitFor(() => expect(screen.getByText(/مدة التصريح: شهر واحد/)).toBeInTheDocument())
      oneMonth.unmount()

      const twoMonths = renderDetail({ validity: { value: 2, unit: 'month' } })
      await waitFor(() => expect(screen.getByText(/مدة التصريح: شهران/)).toBeInTheDocument())
      twoMonths.unmount()
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('exposes renewal validity choices as a named group', async () => {
    renderDetail()
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: /^renew$/i }))

    expect(screen.getByRole('group', { name: 'Permit validity' })).toBeInTheDocument()
  })

  it('adds several people in one request, attaches their scans, then resets the form', async () => {
    // Another operator's person (7) was added after this permit was loaded.
    const people = [
      { id: 7, name: 'Someone else', removed_at: null },
      { id: 8, name: 'Jane Doe', removed_at: null },
      { id: 9, name: 'Omar', removed_at: null },
    ]
    const addSpy = vi.spyOn(api, 'addPermitPeople').mockResolvedValue({ ...basePermit, people } as never)
    const uploadSpy = vi.spyOn(api, 'uploadPersonDocument').mockResolvedValue({ ...basePermit } as never)
    vi.spyOn(api, 'scanEmiratesId').mockResolvedValue({ name: 'Omar', uae_id: '784-2', nationality: null })
    renderDetail()
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    const addButton = screen.getByRole('button', { name: /^add person$/i })
    expect(addButton).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Full name'), '  Jane Doe  ')
    await userEvent.type(screen.getByLabelText('UAE ID'), ' 784-123 ')
    expect(addButton).toBeDisabled()
    await userEvent.type(screen.getByLabelText('Job / trade'), '  Electrician  ')
    expect(addButton).toBeEnabled()

    const scan = new File(['x'], 'omar.jpg', { type: 'image/jpeg' })
    await userEvent.upload(screen.getByLabelText(/scan several ids/i), scan)
    expect(await screen.findByDisplayValue('Omar')).toBeInTheDocument()
    await userEvent.type(screen.getAllByLabelText('Job / trade')[1], 'Driver')
    await userEvent.click(screen.getByRole('button', { name: /^add 2 people$/i }))

    await waitFor(() => expect(addSpy).toHaveBeenCalledWith(99, [
      { name: 'Jane Doe', uae_id: '784-123', nationality: null, role: 'Electrician' },
      { name: 'Omar', uae_id: '784-2', nationality: null, role: 'Driver' },
    ]))
    await waitFor(() => expect(uploadSpy).toHaveBeenCalledWith(99, 9, scan, false, basePermit.created_at))
    expect(uploadSpy).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByLabelText('Full name')).toHaveValue(''))
  })

  it('keeps the next person typed while the last ones are being saved', async () => {
    let finish = (): void => {}
    vi.spyOn(api, 'addPermitPeople').mockReturnValue(new Promise((resolve) => {
      finish = () => resolve({ ...basePermit, people: [{ id: 8, name: 'Jane', removed_at: null }] } as never)
    }))
    renderDetail()
    await userEvent.type(await screen.findByLabelText('Full name'), 'Jane')
    await userEvent.type(screen.getByLabelText('UAE ID'), '784-1')
    await userEvent.type(screen.getByLabelText('Job / trade'), 'Electrician')
    await userEvent.click(screen.getByRole('button', { name: /^add person$/i }))
    await userEvent.click(screen.getByRole('button', { name: /add another person/i }))
    await userEvent.type(screen.getAllByLabelText('Full name')[1], 'Omar')
    finish()
    await waitFor(() => expect(screen.getAllByLabelText('Full name')).toHaveLength(1))
    expect(screen.getByLabelText('Full name')).toHaveValue('Omar')
  })

  it('shows the scan waiting for a new vehicle, and clears it with the fields', async () => {
    vi.spyOn(api, 'scanVehicleLicence').mockResolvedValue({ plate_no: '14/58216', make_model: 'Hilux' } as never)
    const added = { ...basePermit, vehicles: [{ id: 7, plate_no: 'X' }, { id: 8, plate_no: 'B 2' }] }
    vi.spyOn(api, 'addPermitVehicle').mockResolvedValue(added as never)
    const upload = vi.spyOn(api, 'uploadVehicleDocument').mockResolvedValue(added as never)
    renderDetail()
    const first = new File(['a'], 'a.jpg', { type: 'image/jpeg' })
    await userEvent.upload(await screen.findByLabelText(/scan licence/i), first)
    expect(await screen.findByDisplayValue('14/58216')).toBeInTheDocument()
    expect(screen.getByText(/licence attached/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByText(/licence attached/i)).not.toBeInTheDocument()

    await userEvent.type(screen.getByPlaceholderText('Plate no.'), 'B 2')
    await userEvent.click(screen.getByRole('button', { name: /^add vehicle$/i }))
    await waitFor(() => expect(screen.getByPlaceholderText('Plate no.')).toHaveValue(''))
    expect(upload).not.toHaveBeenCalled()

    const second = new File(['b'], 'b.jpg', { type: 'image/jpeg' })
    await userEvent.upload(screen.getByLabelText(/scan licence/i), second)
    await screen.findByDisplayValue('14/58216')
    await userEvent.click(screen.getByRole('button', { name: /^add vehicle$/i }))
    await waitFor(() => expect(upload).toHaveBeenCalledWith(99, 8, second, false, basePermit.created_at))
  })

  it('asks before leaving with people who were not added', async () => {
    const onOpenPermit = vi.fn()
    const onOpenChange = vi.fn()
    renderDetail({ renewed_from_id: 5, renewed_from_no: 'PMT-0005' }, onOpenPermit, onOpenChange)
    await userEvent.type(await screen.findByLabelText('Full name'), 'Omar')
    await userEvent.keyboard('{Escape}')
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(await screen.findByText('Close without saving?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByLabelText('Full name')).toHaveValue('Omar')

    await userEvent.click(screen.getByRole('button', { name: 'PMT-0005' }))
    expect(onOpenPermit).not.toHaveBeenCalled()
    await userEvent.click(await screen.findByRole('button', { name: /close without saving/i }))
    expect(onOpenPermit).toHaveBeenCalledWith(5)
  })

  it('names the people and vehicles whose scans are missing', async () => {
    renderDetail({
      people: [
        { id: 1, name: 'Salem', id_doc_name: 'id.pdf', removed_at: null },
        { id: 2, name: 'Yousef', id_doc_name: null, removed_at: null },
      ],
      vehicles: [{ id: 5, plate_no: 'A 1', license_doc_name: null, removed_at: null }],
    })
    const notice = (await screen.findByText('Missing scans')).parentElement!
    expect(notice).toHaveTextContent('1 UAE ID missing: Yousef')
    expect(notice).toHaveTextContent('1 licence missing: A 1')
    expect(notice).not.toHaveTextContent('Salem')
  })

  it('links a renewal to its permit and does not offer to renew twice', async () => {
    const onOpenPermit = vi.fn()
    renderDetail({ renewed_by_id: 120, renewed_by_no: 'PMT-0120' }, onOpenPermit)
    await userEvent.click(await screen.findByRole('button', { name: 'PMT-0120' }))
    expect(onOpenPermit).toHaveBeenCalledWith(120)
    expect(screen.queryByRole('button', { name: /^renew$/i })).not.toBeInTheDocument()
  })

  it('asks for another manager when the permit\u2019s own no longer signs', async () => {
    const renewSpy = vi.spyOn(api, 'renewPermit').mockResolvedValue({ ...basePermit, id: 120 } as never)
    renderDetail({ manager_id: 77 })
    await userEvent.click(await screen.findByRole('button', { name: /^renew$/i }))
    const another = await screen.findByRole('option', { name: 'Second Manager' })
    const issue = screen.getByRole('button', { name: /issue the renewal/i })
    expect(issue).toBeDisabled()
    expect(screen.getByText('The manager filled in here can no longer sign this paper. Choose another manager.')).toBeVisible()

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Signing manager' }), another)
    await userEvent.click(issue)

    await waitFor(() => expect(renewSpy).toHaveBeenCalledWith(99, expect.objectContaining({ manager_id: 5 })))
  })

  it('does not bring the permit\u2019s manager back after the renewal\u2019s signer is cleared', async () => {
    const renewSpy = vi.spyOn(api, 'renewPermit').mockClear()
    renderDetail({ manager_id: 4 })
    await userEvent.click(await screen.findByRole('button', { name: /^renew$/i }))
    await screen.findByRole('option', { name: 'Second Manager' })
    const signer = screen.getByRole('combobox', { name: 'Signing manager' })
    expect(signer).toHaveValue('4')
    await userEvent.selectOptions(signer, '5')
    await userEvent.selectOptions(signer, '')

    expect(signer).toHaveValue('')
    expect(signer).toBeInvalid()
    expect(screen.getByText('Choose the signing manager.')).toBeVisible()
    expect(screen.getByRole('button', { name: /issue the renewal/i })).toBeDisabled()
    expect(renewSpy).not.toHaveBeenCalled()
  })

  it('sends for the manager an edit has just saved, not the one shown before', async () => {
    const submit = vi.mocked(api.submitPermitApproval).mockClear().mockResolvedValue(basePermit as never)
    const stored = { book_id: 7, book_ref: '1/5/GSSG/0042', approval_state: 'none', manager_id: 4 }
    renderDetail(stored)
    await userEvent.click(await screen.findByRole('button', { name: 'Send for approval' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Signing manager' })).toHaveValue('4'))
    await userEvent.click(screen.getByRole('button', { name: /^edit$/i }))
    expect(screen.queryByRole('button', { name: 'Send to manager' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Send for approval' }))
    vi.mocked(api.getPermit).mockResolvedValue({ ...basePermit, ...stored, manager_id: 5 } as never)
    await act(() => client.invalidateQueries({ queryKey: ['permit', 99] }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Signing manager' })).toHaveValue('5'))
    await userEvent.click(screen.getByRole('button', { name: 'Send to manager' }))
    await waitFor(() => expect(submit).toHaveBeenCalledWith(99, 5))
  })

  it.each([
    [401, 'closes', false],
    [503, 'keeps', true],
  ])('opening the send panel on a %i %s the permit', async (status, _, kept) => {
    vi.spyOn(api, 'authMe').mockResolvedValueOnce({ id: 7 } as never).mockRejectedValue(new ApiError(401, 'NOT_AUTHENTICATED', 'No'))
    vi.mocked(api.listManagers).mockRejectedValueOnce(new ApiError(status, 'REFUSED', 'No'))
    vi.spyOn(api, 'getPermit').mockResolvedValue({ ...basePermit, book_id: 7, approval_state: 'none', manager_id: 4 } as never)
    const App = (): React.JSX.Element => (useAuth().status === 'authed'
      ? <PermitDetailDialog permitId={99} open onOpenChange={vi.fn()} onEdit={vi.fn()} onNotFound={vi.fn()} onOpenPermit={vi.fn()} />
      : <p>Sign in</p>)
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AuthProvider><App /></AuthProvider></QueryClientProvider>)
    await userEvent.click(await screen.findByRole('button', { name: 'Send for approval' }))
    if (kept) {
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load list')
      expect(screen.getByText('Test Corp')).toBeVisible()
    } else {
      expect(await screen.findByText('Sign in')).toBeVisible()
      expect(screen.queryByText('Test Corp')).not.toBeInTheDocument()
    }
  })

  it('cannot send a letter to a manager who no longer signs', async () => {
    renderDetail({ book_id: 7, book_ref: '1/5/GSSG/0042', approval_state: 'none', manager_id: 77 })
    await userEvent.click(await screen.findByRole('button', { name: 'Send for approval' }))
    expect(await screen.findByText('The manager filled in here can no longer sign this paper. Choose another manager.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Send to manager' })).toBeDisabled()
  })

  it('renews with a duration validity payload and exposes the approved presets', async () => {
    const renewSpy = vi.spyOn(api, 'renewPermit').mockResolvedValue({ ...basePermit, id: 120, permit_no: 'PMT-0120' } as never)
    const onOpenPermit = vi.fn()
    renderDetail({}, onOpenPermit)
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: /^renew$/i }))
    const validityNames = ['1 day', '1 week', '1 month', '6 months', '1 year', 'Custom period']
    expect(screen.getAllByRole('button').filter((button) => button.hasAttribute('aria-pressed')).map((button) => button.textContent?.trim())).toEqual(validityNames)
    expect(screen.queryByLabelText(/new end date/i)).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /custom period/i }))
    await userEvent.clear(screen.getByLabelText('Duration'))
    await userEvent.type(screen.getByLabelText('Duration'), '2')
    await userEvent.type(screen.getByLabelText(/based on/i), 'Extended works')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Signing manager' }), await screen.findByRole('option', { name: 'Second Manager' }))
    await userEvent.click(screen.getByRole('button', { name: /issue the renewal/i }))

    await waitFor(() => expect(renewSpy).toHaveBeenCalledWith(99, {
      validity: { value: 2, unit: 'month' },
      reason: 'Extended works',
      manager_id: 5,
    }))
    // The renewal is a permit of its own, so the page moves on to it.
    await waitFor(() => expect(onOpenPermit).toHaveBeenCalledWith(120))
  })

  it('asks before removing a person and only calls the API after confirm', async () => {
    const removeSpy = vi.spyOn(api, 'removePermitPerson').mockResolvedValue({ ...basePermit } as never)
    renderDetail({
      people: [
        {
          id: 5,
          permit_id: 99,
          name: 'Ali Khan',
          uae_id: '784-1',
          nationality: null,
          role: 'Electrician',
          id_doc_name: null,
          created_at: '2026-07-01T00:00:00',
          removed_at: null,
        },
      ],
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    const title = await screen.findByText('Remove Ali Khan from this permit?')
    const confirm = title.closest('[role="dialog"]') as HTMLElement
    expect(confirm).not.toBeNull()
    expect(removeSpy).not.toHaveBeenCalled()

    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(removeSpy).toHaveBeenCalledWith(99, 5))
  })

  it('shows a retry action when the permit fails to load', async () => {
    const getSpy = vi.spyOn(api, 'getPermit').mockRejectedValueOnce(new Error('down'))
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={qc}>
        <PermitDetailDialog permitId={99} open onOpenChange={vi.fn()} onEdit={vi.fn()} onNotFound={vi.fn()} onOpenPermit={vi.fn()} />
      </QueryClientProvider>,
    )
    getSpy.mockResolvedValue({ ...basePermit } as never)
    await userEvent.click(await screen.findByRole('button', { name: /retry/i }))
    await waitFor(() => expect(screen.getByText('Test Corp')).toBeInTheDocument())
  })

describe('PermitDetailDialog unsaved work', () => {
  it('holds Back while a pasted list or a renewal reason is not saved', async () => {
    renderDetail()
    await userEvent.click(await screen.findByRole('button', { name: /paste from excel/i }))
    await userEvent.type(screen.getByLabelText(/copy the rows in excel/i), 'Omar')
    await act(() => router.navigate(-1))
    expect(await screen.findByText('Close without saving?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.clear(screen.getByLabelText(/copy the rows in excel/i))
    await userEvent.click(screen.getByRole('button', { name: /^renew$/i }))
    const reason = screen.getByLabelText(i18n.t('permits.renew.reason'))
    await userEvent.type(reason, 'New contract')
    await act(() => router.navigate(-1))
    expect(await screen.findByText('Close without saving?')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.clear(reason)
    await act(() => router.navigate(-1))
    expect(await screen.findByText('Register')).toBeInTheDocument()
  })

  it('stays open while a renewal is being issued', async () => {
    const onOpenChange = vi.fn()
    vi.spyOn(api, 'renewPermit').mockReturnValue(new Promise(() => {}))
    renderDetail({}, vi.fn(), onOpenChange)
    await userEvent.click(await screen.findByRole('button', { name: /^renew$/i }))
    const group = screen.getByRole('group', { name: 'Permit validity' })
    const panel = group.closest('.rounded-lg') as HTMLElement
    const buttons = within(panel).getAllByRole('button')
    await userEvent.click(buttons[buttons.length - 1])
    await waitFor(() => expect(api.renewPermit).toHaveBeenCalled())
    await userEvent.keyboard('{Escape}')
    await act(() => router.navigate(-1))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(router.state.location.pathname).toBe('/')
  })

  it('shows no missing scan on a revoked permit', async () => {
    const people = [{ id: 1, name: 'Ali', uae_id: '784-1', role: 'X', nationality: null, id_doc_name: null, removed_at: null }]
    renderDetail({ status: 'revoked', derived_status: 'revoked', people })
    expect(await screen.findByText('Ali')).toBeInTheDocument()
    expect(screen.queryByText(/missing/i)).not.toBeInTheDocument()
  })

  it.each([[true], [false]])('revokes the renewal too unless it is unticked (%s)', async (both) => {
    const revoke = vi.spyOn(api, 'revokePermit').mockResolvedValue({ ...basePermit } as never)
    renderDetail({ renewed_by_id: 100, renewed_by_no: 'PMT-0100' })
    await userEvent.click(await screen.findByRole('button', { name: /^revoke/i }))
    const box = screen.getByRole('checkbox', { name: 'Also revoke its renewal PMT-0100' })
    expect(box).toBeChecked()
    if (!both) await userEvent.click(box)
    const confirm = screen.getAllByRole('button', { name: /revoke permit/i })
    await userEvent.click(confirm[confirm.length - 1])
    await waitFor(() => expect(revoke).toHaveBeenCalledWith(99, { reason: undefined, include_renewal: both }))
  })

  it('shows what was saved when adding a vehicle fails after the save', async () => {
    let fail = (): void => {}
    vi.spyOn(api, 'addPermitVehicle').mockReturnValue(new Promise((_, reject) => {
      fail = () => reject(new ApiError(500, 'LETTER_FAILED', ''))
    }))
    renderDetail()
    await userEvent.type(await screen.findByPlaceholderText('Plate no.'), 'B 2')
    await userEvent.click(screen.getByRole('button', { name: /^add vehicle$/i }))
    expect(screen.getByPlaceholderText('Plate no.')).toBeDisabled()
    const loaded = vi.mocked(api.getPermit).mock.calls.length
    fail()
    await waitFor(() => expect(vi.mocked(api.getPermit).mock.calls.length).toBeGreaterThan(loaded))
    expect(screen.getByPlaceholderText('Plate no.')).toHaveValue('B 2')
    expect(screen.getByPlaceholderText('Plate no.')).toBeEnabled()
  })

  it('says a running permit without a letter is not approved, and keeps a typed revoke reason', async () => {
    renderDetail({ derived_status: 'active', book_id: null, letter_missing: true })
    expect(await screen.findByText('Not approved yet')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^revoke/i }))
    await userEvent.type(screen.getByLabelText(/reason \(optional\)/i), 'Site closed')
    await userEvent.keyboard('{Escape}')
    expect(await screen.findByText('Close without saving?')).toBeInTheDocument()
  })
})
