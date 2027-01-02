import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createContext } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ApiModule from '@/lib/api'
import i18n from '@/lib/i18n'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof ApiModule>()),
  api: {
    listAuthUsers: vi.fn(),
    listCapabilities: vi.fn(),
    getUserPermissions: vi.fn(),
    listTemplates: vi.fn(),
    listPermissionRequests: vi.fn(),
    setUserPermission: vi.fn(),
    setUserPermissionsBulk: vi.fn(),
    decidePermissionRequest: vi.fn(),
    getUserWorkforceScopes: vi.fn(),
    replaceUserWorkforceScopes: vi.fn(),
    lookupEmployees: vi.fn(),
    listPlacesOfWork: vi.fn(),
    setEmployeePlaces: vi.fn(),
  },
}))

vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => false }))

const viewer = vi.hoisted(() => ({ id: 1 }))
vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ status: 'authed', user: { id: viewer.id } }),
}))

// Write failures surface through the toast adapter; mocking it lets the rollback test
// assert the toast without mounting a Toaster.
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { toast } from '@/lib/toast'

import { createQueryCache } from '@/lib/deviceCache'

import { PermissionsPage } from './PermissionsPage'
import {
  api,
  ApiError,
  type AdminUserRead,
  type CapabilityRead,
  type PermissionRequestRead,
  type UserPermissionRead,
} from '@/lib/api'

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

const operator: AdminUserRead = {
  id: 42,
  email: 'operator@example.com',
  employee_id: 'G-0042',
  display_name: 'Mariam Hassan',
  name_en: 'Mariam Hassan',
  role: 'operator',
  status: 'active',
  failed_attempts: 0,
  last_login_at: null,
  created_at: null,
  is_default_manager: false,
  password_change_required: false,
  line_manager_user_id: null,
  employee_places: null,
}

const admin: AdminUserRead = {
  ...operator,
  id: 1,
  email: 'admin@example.com',
  display_name: 'System Admin',
  name_en: 'System Admin',
  role: 'admin',
}

const pageCaps = [
  'employees.view',
  'books.ledger',
  'ledger.view',
  'ledger.send',
  'leaves.view',
  'documents.generate',
  'books.view',
  'permits.view',
  'vehicles.view',
  'store.view',
  'settings.view',
  'expiry.view',
]

const secondOperator: AdminUserRead = {
  ...operator,
  id: 43,
  email: 'second@example.com',
  display_name: 'Second User',
  name_en: 'Second User',
}

function permissionFixture(over: Partial<UserPermissionRead> = {}): UserPermissionRead {
  // A service on "Full" holds both halves of its capability pair: creation
  // (`books.service.*`) and record visibility (`books.servicerecords.*`).
  const defaults = [
    ...pageCaps,
    'books.service.General Book',
    'books.servicerecords.General Book',
    'books.category.1/1',
    'books.writecategory.1/1',
    'documents.duty_transfer',
  ]
  return {
    user_id: operator.id,
    role: 'operator',
    is_admin: false,
    effective: defaults,
    role_defaults: defaults,
    overrides: {},
    temporary: [],
    ceiling: null,
    ...over,
  }
}

/** Someone who may start papers, so the preview offers General Book. */
const creatorFixture = (): UserPermissionRead =>
  permissionFixture({ effective: [...permissionFixture().effective, 'books.create'], overrides: { 'books.create': 'grant' } })

const pendingRequest: PermissionRequestRead = {
  id: 90,
  user_id: operator.id,
  requester_name: operator.display_name,
  capability: 'employees.view',
  status: 'pending',
  decision: null,
  created_at: '2026-08-27T08:00:00Z',
}

function catalogEntry(
  id: string,
  domain: string,
  labelEn: string,
  descriptionEn: string,
): CapabilityRead {
  return {
    id,
    domain,
    label_en: labelEn,
    label_ar: null,
    description_en: descriptionEn,
    description_ar: null,
    sensitive: false,
    requestable: true,
    default_roles: ['operator', 'manager', 'admin'],
  }
}

const categoryCapabilities = [
  ...Array.from({ length: 15 }, (_, index) =>
    catalogEntry(
      `books.category.${index + 1}/1`,
      'books',
      `Classification ${index + 1}`,
      'General Book classification',
    ),
  ),
]

const capabilities: CapabilityRead[] = [
  catalogEntry('books.view', 'books', 'View records', 'Browse record books.'),
  catalogEntry('books.ledger', 'books_ledger', 'Use Books Ledger', 'Send correspondence.'),
  catalogEntry('ledger.view', 'ledger', 'Open Email', 'Read email.'),
  catalogEntry('ledger.send', 'ledger', 'Hand off email', 'Send email.'),
  catalogEntry('employees.view', 'employees', 'View employees', 'Browse employee profiles.'),
  catalogEntry('leaves.view', 'leaves', 'View leaves', 'See absences.'),
  catalogEntry('documents.generate', 'documents', 'Generate documents', 'Create documents.'),
  catalogEntry('friday_duty.view', 'friday_duty', 'View Friday rosters', 'See rosters.'),
  catalogEntry('friday_duty.manage', 'friday_duty', 'Manage Friday duty', 'Edit rosters.'),
  ...['General Book', 'Report', 'other'].flatMap((id) => [
    catalogEntry(`books.service.${id}`, 'services', id, `Create ${id}.`),
    catalogEntry(`books.servicerecords.${id}`, 'books', `Records: ${id}`, `See ${id}.`),
  ]),
  catalogEntry('books.writecategory.1/1', 'write_categories', 'Write in Classification 1', 'Write there.'),
  catalogEntry('documents.duty_transfer', 'documents', 'Transfer duty locations', 'Move employees.'),
  ...categoryCapabilities,
]

function configure(
  perms = permissionFixture(),
  options: {
    users?: AdminUserRead[]
    requests?: PermissionRequestRead[]
    usersError?: Error
    capabilities?: CapabilityRead[]
    extraTemplates?: Array<{ id: string; name_en: string; name_ar: string }>
  } = {},
) {
  if (options.usersError) {
    vi.mocked(api.listAuthUsers).mockRejectedValue(options.usersError)
  } else {
    vi.mocked(api.listAuthUsers).mockResolvedValue(options.users ?? [operator, admin])
  }
  vi.mocked(api.listCapabilities).mockResolvedValue(options.capabilities ?? capabilities)
  vi.mocked(api.getUserPermissions).mockResolvedValue(perms)
  vi.mocked(api.listTemplates).mockResolvedValue({
    items: [
      {
        id: 'General Book',
        name_en: 'General Book',
        name_ar: 'الكتاب العام',
        form_number: '1',
        category: 'admin',
        signing_path: 'auto',
        has_code: false,
        notifies_employee: false,
        feature_minted: false,
      },
      {
        id: 'Report',
        name_en: 'Report',
        name_ar: 'تقرير',
        form_number: '2',
        category: 'admin',
        signing_path: 'auto',
        has_code: false,
        notifies_employee: false,
        feature_minted: false,
      },
      ...(options.extraTemplates ?? []).map((template) => ({
        ...template,
        form_number: '',
        category: 'personnel' as const,
        signing_path: 'auto' as const,
        has_code: false,
        notifies_employee: false,
        feature_minted: false,
      })),
    ],
  })
  vi.mocked(api.listPermissionRequests).mockResolvedValue(options.requests ?? [pendingRequest])
  vi.mocked(api.setUserPermissionsBulk).mockResolvedValue(perms)
  vi.mocked(api.decidePermissionRequest).mockResolvedValue(undefined)
  vi.mocked(api.getUserWorkforceScopes).mockResolvedValue({ data: { scopes: [] }, etag: '"scope-1"' })
  vi.mocked(api.lookupEmployees).mockResolvedValue({ items: [], total: 0, limit: 500, offset: 0 })
}

/** Renders the page again from outside the router, as a new sign-in does. */
const Tick = createContext(0)

function renderPage(
  perms = permissionFixture(),
  options: {
    users?: AdminUserRead[]
    requests?: PermissionRequestRead[]
    usersError?: Error
    entry?: string
    capabilities?: CapabilityRead[]
    extraTemplates?: Array<{ id: string; name_en: string; name_ar: string }>
  } = {},
) {
  configure(perms, options)
  const client = new QueryClient({
    queryCache: createQueryCache(),
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const router = createMemoryRouter([
    { path: '/permissions', element: <Tick.Consumer>{() => <PermissionsPage />}</Tick.Consumer> },
    { path: '*', element: <p>Elsewhere</p> },
  ], { initialEntries: [options.entry ?? '/permissions?user=42'] })
  let ticks = 0
  const tree = () => (
    <QueryClientProvider client={client}>
      <Tick.Provider value={ticks++}><RouterProvider router={router} /></Tick.Provider>
    </QueryClientProvider>
  )
  const view = render(tree())
  return { client, tree, router, ...view }
}

// The desktop mirror is no longer mounted with the workspace: it only appears
// after the person editing opens the preview strip at the bottom of the card.
async function openDesktopPreview(): Promise<HTMLElement> {
  const toggle = await screen.findByRole('button', { name: 'Open preview' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByTestId('mirror-device')).not.toBeInTheDocument()
  await userEvent.click(toggle)
  return screen.getByTestId('mirror-device')
}

async function findPeopleRail(): Promise<HTMLElement> {
  return await screen.findByRole('complementary', { name: 'People' })
}

function studioGrid(rail: HTMLElement): HTMLElement {
  const grid = rail.parentElement
  if (grid == null) throw new Error('People rail is not a child of the studio grid')
  return grid
}

async function openGroup(name: string): Promise<HTMLElement> {
  const group = await screen.findByRole('region', { name })
  const toggle = within(group).getByRole('button', { name: new RegExp(`^${name}`) })
  if (toggle.getAttribute('aria-expanded') === 'false') await userEvent.click(toggle)
  return group
}

function choice(group: HTMLElement, service: string, state: string): HTMLElement {
  return within(within(group).getByRole('radiogroup', { name: service })).getByRole('radio', { name: state })
}

const saved = () => vi.mocked(api.setUserPermissionsBulk).mock.calls

describe('PermissionsPage', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.restoreAllMocks())

  it('puts Books Ledger, Records and Email under separate switches', async () => {
    renderPage(permissionFixture(), { requests: [] })
    const email = await screen.findByRole('region', { name: 'Email tab' })
    await userEvent.click(within(email).getByRole('switch', { name: 'Open Email' }))
    // Everything inside Email goes with it; the role still decides Books Ledger and Records.
    await waitFor(() => expect(saved()).toEqual([[operator.id, [
      { capability: 'ledger.view', effect: 'deny' },
      { capability: 'ledger.send', effect: 'deny' },
    ]]]))
    expect(within(screen.getByRole('region', { name: 'Books Ledger' })).getByRole('switch')).toBeChecked()
    expect(within(screen.getByRole('region', { name: 'Records' })).getByRole('switch', { name: 'View records' })).toBeChecked()
  })

  it('leaves the permissions inside a service alone when Records is turned off', async () => {
    renderPage(permissionFixture(), { requests: [] })
    const records = await screen.findByRole('region', { name: 'Records' })
    await userEvent.click(within(records).getByRole('switch', { name: 'View records' }))
    await waitFor(() => expect(saved()).toEqual([[operator.id, [{ capability: 'books.view', effect: 'deny' }]]]))
  })

  it('writes both halves of a service in one save and clears what the role already gives', async () => {
    renderPage(permissionFixture(), { requests: [] })
    const group = await openGroup('General Book & Reports')
    expect(choice(group, 'General Book', 'Create & see')).toBeChecked()
    await userEvent.click(choice(group, 'General Book', 'See only'))
    await waitFor(() => expect(saved()[0]).toEqual([operator.id, [
      { capability: 'books.service.General Book', effect: 'deny' },
      { capability: 'books.servicerecords.General Book', effect: null },
    ]]))
    // Report is not in this role, so choosing it is an explicit grant.
    await waitFor(() => expect(choice(group, 'Report', 'Create & see')).toHaveAttribute('aria-disabled', 'false'))
    await userEvent.click(choice(group, 'Report', 'Create & see'))
    await waitFor(() => expect(saved()[1]).toEqual([operator.id, [
      { capability: 'books.service.Report', effect: 'grant' },
      { capability: 'books.servicerecords.Report', effect: 'grant' },
    ]]))
  })

  it('limits the categories a person can write without touching what they can see', async () => {
    renderPage(permissionFixture(), { requests: [] })
    const group = await openGroup('General Book & Reports')
    const write = within(group).getByRole('group', { name: 'General Book categories this person can write' })
    await userEvent.click(within(write).getByRole('checkbox', { name: '1/1 Classification 1' }))
    await waitFor(() => expect(saved()).toEqual([[operator.id, [{ capability: 'books.writecategory.1/1', effect: 'deny' }]]]))
  })

  it('lets a person write in a category hidden from them in Records', async () => {
    const base = permissionFixture()
    renderPage(permissionFixture({
      effective: base.effective.filter((id) => !['books.category.1/1', 'books.writecategory.1/1'].includes(id)),
      overrides: { 'books.category.1/1': 'deny', 'books.writecategory.1/1': 'deny' },
    }), { requests: [] })
    const group = await openGroup('General Book & Reports')
    const write = within(group).getByRole('group', { name: 'General Book categories this person can write' })
    const box = within(write).getByRole('checkbox', { name: '1/1 Classification 1' })
    expect(box).not.toBeChecked()
    await userEvent.click(box)
    await waitFor(() => expect(saved()).toEqual([[operator.id, [{ capability: 'books.writecategory.1/1', effect: null }]]]))
  })

  it.each(['1/1', '١/١', 'books.writecategory.1/1'])('finds a category by %s', async (text) => {
    renderPage(permissionFixture(), { requests: [] })
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search permissions…' }), text)
    const group = screen.getByRole('region', { name: 'General Book & Reports' })
    expect(within(group).getByRole('checkbox', { name: '1/1 Classification 1' })).toBeVisible()
  })

  it.each([
    ['books.servicerecords.General Book', 'General Book & Reports'],
    ['books.service.Report', 'General Book & Reports'],
    ['See General Book.', 'General Book & Reports'],
    ['friday_duty.manage', 'Duty & attendance'],
  ])('finds the service control for %s', async (text, group) => {
    renderPage(permissionFixture(), { requests: [] })
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search permissions…' }), text)
    expect(screen.getAllByRole('region', { name: group })).toHaveLength(1)
  })

  it('finds a permission typed without its hamza', async () => {
    renderPage(permissionFixture(), {
      requests: [],
      capabilities: [...capabilities, catalogEntry('custom.add', 'custom', 'إضافة موظفين', 'Add.')],
    })
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search permissions…' }), 'اضافة موظفين')
    expect(screen.getByRole('switch', { name: 'إضافة موظفين' })).toBeVisible()
  })

  it('says when General Book cannot work without Books Ledger or Records', async () => {
    const base = permissionFixture()
    const without = (...ids: string[]) => permissionFixture({ effective: base.effective.filter((id) => !ids.includes(id)) })
    const first = renderPage(without('books.view'), { requests: [] })
    await openGroup('General Book & Reports')
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
    first.unmount()
    renderPage(without('books.view', 'books.ledger'), { requests: [] })
    await openGroup('General Book & Reports')
    expect(screen.getByRole('note')).toHaveTextContent('Turn on Books Ledger or Records')
  })

  it('never offers a role-only permission the person does not hold', async () => {
    const admins: CapabilityRead = { ...catalogEntry('users.manage', 'users', 'Manage users', 'Admin only.'), sensitive: true, requestable: false }
    renderPage(permissionFixture(), { requests: [], capabilities: [...capabilities, admins] })
    await screen.findByRole('region', { name: 'Records' })
    expect(screen.queryByRole('region', { name: 'Application' })).not.toBeInTheDocument()
  })

  it('offers a fixed-scope account only what its role can hold', async () => {
    renderPage(
      permissionFixture({ role: 'fleet_reporter', ceiling: ['books.view', 'vehicles.view'] }),
      { users: [{ ...operator, role: 'fleet_reporter' }], requests: [] },
    )
    expect(await screen.findByRole('region', { name: 'Records' })).toBeVisible()
    for (const name of ['Books Ledger', 'Email tab', 'General Book & Reports', 'Duty & attendance']) {
      expect(screen.queryByRole('region', { name })).not.toBeInTheDocument()
    }
  })

  it('finds a permission by name inside a closed service and keeps unknown ones reachable', async () => {
    renderPage(permissionFixture(), {
      requests: [],
      capabilities: [...capabilities, catalogEntry('custom.export', 'custom', 'Export case register', 'Download it.')],
    })
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search permissions…' }), 'case reg')
    expect(screen.getByRole('switch', { name: 'Export case register' })).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Records' })).not.toBeInTheDocument()
  })

  it('rolls back a failed save and blocks other changes until it settles', async () => {
    const deferred = createDeferred<UserPermissionRead>()
    renderPage(creatorFixture(), { requests: [] })
    vi.mocked(api.setUserPermissionsBulk).mockReturnValue(deferred.promise)
    const mirror = await openDesktopPreview()
    expect(within(mirror).getAllByText('General Book').length).toBeGreaterThan(0)
    const group = await openGroup('General Book & Reports')
    const only = choice(group, 'General Book', 'See only')
    await userEvent.click(only)
    await waitFor(() => expect(only).toBeChecked())
    expect(within(mirror).queryByText('General Book')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(only)
    const email = within(screen.getByRole('region', { name: 'Email tab' })).getByRole('switch', { name: 'Open Email' })
    expect(email).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(email)
    expect(saved()).toHaveLength(1)

    deferred.reject(new Error('save failed'))
    await waitFor(() => expect(choice(group, 'General Book', 'Create & see')).toBeChecked())
    expect(email).toHaveAttribute('aria-disabled', 'false')
    expect(toast.error).toHaveBeenCalledWith("Couldn't update the permission.")
  })

  it('keeps vehicle papers reachable while the Vehicles page is off', async () => {
    renderPage(permissionFixture({ effective: ['books.view', 'books.servicerecords.Vehicle Fines'] }), {
      requests: [],
      capabilities: [
        ...capabilities,
        catalogEntry('vehicles.view', 'vehicles', 'View vehicles', 'See the fleet.'),
        catalogEntry('vehicles.edit', 'vehicles', 'Manage vehicles', 'Edit the fleet.'),
        catalogEntry('books.service.Vehicle Fines', 'services', 'Vehicle Fines', 'Create.'),
        catalogEntry('books.servicerecords.Vehicle Fines', 'books', 'Records: Vehicle Fines', 'See.'),
      ],
    })
    const group = await openGroup('Vehicles')
    expect(choice(group, 'Vehicle Fines', 'See only')).toBeChecked()
    expect(within(group).queryByRole('switch', { name: 'Manage vehicles' })).not.toBeInTheDocument()
  })

  it('shows that creating records brings editing own papers, and switches it off by denying it', async () => {
    const creator = creatorFixture()
    renderPage(creator, {
      requests: [],
      capabilities: [
        ...capabilities,
        catalogEntry('books.create', 'books', 'Create records', 'Start new records.'),
        catalogEntry('books.author', 'books', 'Edit own papers', 'Only the papers the person created.'),
      ],
    })
    const group = await openGroup('General Book & Reports')
    const own = within(group).getByRole('switch', { name: 'Edit own papers' })
    expect(own).toBeChecked()
    vi.mocked(api.setUserPermissionsBulk).mockResolvedValueOnce({ ...creator, overrides: { ...creator.overrides, 'books.author': 'deny' } })
    await userEvent.click(own)
    await waitFor(() => expect(saved()).toEqual([[operator.id, [{ capability: 'books.author', effect: 'deny' }]]]))
    await waitFor(() => expect(own).not.toBeChecked())
    await waitFor(() => expect(own).toHaveAttribute('aria-disabled', 'false'))
    await userEvent.click(own)
    await waitFor(() => expect(saved()[1]).toEqual([operator.id, [{ capability: 'books.author', effect: null }]]))
  })

  it('resets a service to the role', async () => {
    const base = permissionFixture()
    renderPage(permissionFixture({
      effective: base.effective.filter((id) => id !== 'ledger.send'),
      overrides: { 'ledger.send': 'deny' },
    }), { requests: [] })
    const group = await openGroup('Email tab')
    await userEvent.click(within(group).getByRole('button', { name: 'Reset to the role' }))
    await waitFor(() => expect(saved()).toEqual([[operator.id, [{ capability: 'ledger.send', effect: null }]]]))
  })

  it('offers Friday duty as hidden, view or manage', async () => {
    renderPage(permissionFixture(), { requests: [] })
    const group = await openGroup('Duty & attendance')
    expect(choice(group, 'Friday Duty', 'Hidden')).toBeChecked()
    await userEvent.click(choice(group, 'Friday Duty', 'View'))
    await waitFor(() => expect(saved()).toEqual([[operator.id, [
      { capability: 'friday_duty.view', effect: 'grant' },
      { capability: 'friday_duty.manage', effect: null },
    ]]]))
  })

  it('limits an existing person to places of work and saves it on its own', async () => {
    const messengers = { site: 'al_wathba_2', duty_unit: 'الدوام الرسمي', duty_post: 'فرع الأمن والحراسة - إرساليات' } as const
    vi.mocked(api.listPlacesOfWork).mockResolvedValue([{ ...messengers, employee_ids: ['G-1', 'G-2'] }])
    vi.mocked(api.setEmployeePlaces).mockResolvedValue({ ...operator, employee_places: [messengers] })
    const user = userEvent.setup()
    renderPage()
    const section = await screen.findByRole('region', { name: 'Employees this person can choose' })
    expect(within(section).queryByRole('button', { name: 'Save places' })).not.toBeInTheDocument()
    await user.click(within(section).getByRole('radio', { name: 'Only employees from chosen places of work' }))
    await user.type(await within(section).findByRole('searchbox'), 'ارساليات')
    await user.click(within(section).getByRole('checkbox', { name: /إرساليات/ }))
    // The two of them, and the person the account belongs to.
    expect(within(section).getByRole('status')).toHaveTextContent('3 employees will be listed')
    await user.click(screen.getByRole('button', { name: 'Save places' }))
    await waitFor(() => expect(api.setEmployeePlaces).toHaveBeenCalledWith(operator.id, [messengers]))
    expect(api.setUserPermissionsBulk).not.toHaveBeenCalled()
  })

  describe.each([
    ['accounts', ['auth-users'], () => vi.mocked(api.listAuthUsers)],
    ['permissions', ['user-permissions'], () => vi.mocked(api.getUserPermissions)],
    ['permission catalog', ['capability-catalog'], () => vi.mocked(api.listCapabilities)],
  ] as const)('when the %s cannot be refreshed', (source, queryKey, read) => {
    const places = () => screen.findByRole('region', { name: 'Employees this person can choose' })
    const limited = 'Only employees from chosen places of work'

    it('keeps the unsaved choices of an outage, and removes the editors on a refusal', async () => {
      vi.mocked(api.listPlacesOfWork).mockResolvedValue([])
      const user = userEvent.setup()
      const { client } = renderPage()
      const refresh = (status: number) => {
        read().mockRejectedValue(new ApiError(status, 'x', 'x'))
        return act(() => client.invalidateQueries({ queryKey }))
      }
      await user.click(within(await places()).getByRole('radio', { name: limited }))
      const scope = await screen.findByRole('region', { name: 'Attendance and absence scope' })
      const organization = await within(scope).findByRole('radio', { name: /organization/i })
      await user.click(organization)

      await refresh(503)
      expect(await screen.findByText("Couldn't refresh. Showing the last loaded data.")).toBeVisible()
      expect(within(await places()).getByRole('radio', { name: limited })).toBeChecked()
      expect(organization).toBeChecked()
      expect(organization).toBeInTheDocument()

      await refresh(403)
      expect(await screen.findByText(source === 'accounts' ? i18n.t('notFound.title') : "Couldn't load permissions.")).toBeVisible()
      expect(screen.queryByRole('radio', { name: limited })).not.toBeInTheDocument()
      await refresh(503)
      expect(screen.queryByRole('radio', { name: limited })).not.toBeInTheDocument()

      // Access again: the saved choices, not the dropped ones.
      configure()
      await act(() => client.invalidateQueries({ queryKey }))
      expect(within(await places()).getByRole('radio', { name: 'All employees' })).toBeChecked()
    })
  })

  describe('unsaved places and scope', () => {
    const other = { ...operator, id: 43, email: 'other@example.com', display_name: 'Omar Saleh', name_en: 'Omar Saleh' }
    const places = () => screen.findByRole('region', { name: 'Employees this person can choose' })
    const scope = () => screen.findByRole('region', { name: 'Attendance and absence scope' })
    const limited = 'Only employees from chosen places of work'
    const open = (name: RegExp) => userEvent.click(within(screen.getByRole('group', { name: 'Choose who to edit' })).getByRole('button', { name }))

    beforeEach(() => { vi.mocked(api.listPlacesOfWork).mockResolvedValue([]) })
    afterEach(() => { viewer.id = 1 })

    async function editBoth() {
      await userEvent.click(within(await places()).getByRole('radio', { name: limited }))
      await userEvent.click(await within(await scope()).findByRole('radio', { name: 'Whole organization' }))
    }

    const onEveryone = async () => expect(within(await places()).getByRole('radio', { name: 'All employees' })).toBeChecked()
    const onSelected = async () => expect(await within(await scope()).findByRole('radio', { name: 'Self and selected locations' })).toBeChecked()
    const question = () => screen.findByRole('dialog', { name: 'Discard what you entered?' })

    /** One editor of the two, changed to `chosen`; the server answers with `saved`. */
    const editors = {
      places: {
        save: () => vi.mocked(api.setEmployeePlaces),
        key: ['auth-users'],
        read: () => vi.mocked(api.listAuthUsers),
        button: 'Save places',
        edit: async () => userEvent.click(within(await places()).getByRole('radio', { name: limited })),
        unchanged: onEveryone,
        changed: async () => expect(within(await places()).getByRole('radio', { name: limited })).toBeChecked(),
        serve: (saved: boolean) => vi.mocked(api.listAuthUsers).mockResolvedValue([{ ...operator, employee_places: saved ? [] : null }, other]),
      },
      scope: {
        save: () => vi.mocked(api.replaceUserWorkforceScopes),
        key: ['user-workforce-scopes'],
        read: () => vi.mocked(api.getUserWorkforceScopes),
        button: 'Save scope',
        edit: async () => userEvent.click(await within(await scope()).findByRole('radio', { name: 'Whole organization' })),
        unchanged: onSelected,
        changed: async () => expect(await within(await scope()).findByRole('radio', { name: 'Whole organization' })).toBeChecked(),
        serve: (saved: boolean) => vi.mocked(api.getUserWorkforceScopes).mockResolvedValue({
          data: { scopes: saved ? [{ scope_kind: 'organization', department: null, duty_unit: null, duty_post: null }] : [] },
          etag: saved ? '"scope-2"' : '"scope-3"',
        }),
      },
    }

    it('are nothing to ask about until something changed', async () => {
      const { router } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editBoth()
      // Changed and changed back.
      await userEvent.click(within(await places()).getByRole('radio', { name: 'All employees' }))
      await userEvent.click(within(await scope()).getByRole('radio', { name: 'Self and selected locations' }))
      await open(/Omar Saleh/)
      expect(router.state.location.search).toBe('?user=43')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it.each(['places', 'scope'] as const)('of %s are asked about before another person is opened', async (kind) => {
      const { router } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editors[kind].edit()
      await open(/Omar Saleh/)
      await userEvent.click(within(await question()).getByRole('button', { name: 'Cancel' }))
      expect(router.state.location.search).toBe('?user=42')
      await editors[kind].changed()

      await open(/Omar Saleh/)
      await userEvent.click(within(await question()).getByRole('button', { name: 'Discard' }))
      await waitFor(() => expect(router.state.location.search).toBe('?user=43'))
      await editors[kind].unchanged()
      // The next person's changes are asked about too, and the first one's are gone.
      await editors[kind].edit()
      await open(/Mariam Hassan/)
      await userEvent.click(within(await question()).getByRole('button', { name: 'Discard' }))
      await waitFor(() => expect(router.state.location.search).toBe('?user=42'))
      await editors[kind].unchanged()
    })

    it('are asked about before the page is left', async () => {
      const { router } = renderPage(permissionFixture(), { requests: [] })
      await editBoth()
      await act(() => router.navigate('/employees'))
      await userEvent.click(within(await question()).getByRole('button', { name: 'Discard' }))
      expect(await screen.findByText('Elsewhere')).toBeVisible()
    })

    it.each(['places', 'scope'] as const)('of %s end with a refused save, and an outage after it brings nothing back', async (kind) => {
      const editor = editors[kind]
      const { client } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editor.edit()
      editor.save().mockRejectedValue(new ApiError(403, 'x', 'x'))
      editor.read().mockRejectedValue(new ApiError(503, 'x', 'x'))
      await userEvent.click(screen.getByRole('button', { name: editor.button }))
      await waitFor(() => expect(screen.queryByRole('button', { name: editor.button })).not.toBeInTheDocument())
      expect(await screen.findByText(kind === 'places' ? i18n.t('pageError.title') : i18n.t('access.permissions.scope.loadError'))).toBeVisible()
      expect(client.getQueriesData({ queryKey: editor.key }).every(([, data]) => data === undefined)).toBe(true)

      editor.serve(false)
      await act(() => client.invalidateQueries({ queryKey: editor.key }))
      await editor.unchanged()
    })

    it.each(['places', 'scope'] as const)('of %s stay when a save meets an outage', async (kind) => {
      const { client } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editors[kind].edit()
      editors[kind].save().mockRejectedValue(new ApiError(503, 'x', 'x'))
      await userEvent.click(screen.getByRole('button', { name: editors[kind].button }))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      editors[kind].read().mockRejectedValue(new ApiError(503, 'x', 'x'))
      await act(() => client.invalidateQueries({ queryKey: editors[kind].key }))
      await editors[kind].changed()
    })

    it('end for everyone once the places are refused', async () => {
      const { client, router } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editors.places.edit()
      await within(await places()).findByRole('searchbox')
      vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(403, 'x', 'x'))
      await act(() => client.invalidateQueries({ queryKey: ['employee-places'] }))
      await waitFor(onEveryone)
      vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(503, 'x', 'x'))
      // Nothing is left to ask about.
      await open(/Omar Saleh/)
      expect(router.state.location.search).toBe('?user=43')
      await onEveryone()
      await editors.places.edit()
      expect(await within(await places()).findByText("Couldn't load the places of work.")).toBeVisible()
    })

    it.each(['places', 'scope'] as const)('of %s end once a read shows them saved, though the answer was lost', async (kind) => {
      const editor = editors[kind]
      const { client, router } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editor.edit()
      editor.save().mockRejectedValue(new ApiError(502, 'x', 'x'))
      await userEvent.click(screen.getByRole('button', { name: editor.button }))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      editor.serve(true)
      await act(() => client.invalidateQueries({ queryKey: editor.key }))
      await waitFor(() => expect(client.getQueriesData({ queryKey: editor.key }).length).toBeGreaterThan(0))
      await editor.changed()

      // Another administrator changes it: the editor follows, with nothing of its own.
      editor.serve(false)
      await act(() => client.invalidateQueries({ queryKey: editor.key }))
      await waitFor(editor.unchanged)
      await open(/Omar Saleh/)
      expect(router.state.location.search).toBe('?user=43')
    })

    it('end when another administrator signs in on the open page', async () => {
      const { rerender, tree } = renderPage(permissionFixture(), { requests: [] })
      await editBoth()
      viewer.id = 2
      rerender(tree())
      await onEveryone()
      await onSelected()
    })

    it.each(['inmate_reporter', 'admin'] as const)('end when the person becomes %s', async (role) => {
      const { client, router } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editors.places.edit()
      vi.mocked(api.listAuthUsers).mockResolvedValue([{ ...operator, role }, other])
      await act(() => client.invalidateQueries({ queryKey: ['auth-users'] }))
      await waitFor(() => expect(screen.queryByRole('region', { name: 'Employees this person can choose' })).not.toBeInTheDocument())
      await open(/Omar Saleh/)
      expect(router.state.location.search).toBe('?user=43')
    })

    it('cannot be left behind while they are being saved', async () => {
      const answer = createDeferred<AdminUserRead>()
      vi.mocked(api.setEmployeePlaces).mockReturnValue(answer.promise)
      const { router } = renderPage(permissionFixture(), { users: [operator, other], requests: [] })
      await editors.places.edit()
      await userEvent.click(screen.getByRole('button', { name: 'Save places' }))
      await open(/Omar Saleh/)
      expect(router.state.location.search).toBe('?user=42')
      editors.places.serve(true)
      await act(async () => answer.resolve({ ...operator, employee_places: [] }))
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Saving…' })).not.toBeInTheDocument())
      await open(/Omar Saleh/)
      expect(router.state.location.search).toBe('?user=43')
    })
  })

  it('drops every account read that is refused, for all later visits', async () => {
    vi.mocked(api.listPlacesOfWork).mockResolvedValue([])
    const { client, unmount, tree } = renderPage(permissionFixture(), { users: [{ ...operator, employee_places: [] }] })
    await screen.findByRole('searchbox', { name: 'Search places of work and duty locations…' })
    const keys = ['auth-users', 'user-permissions', 'capability-catalog', 'user-workforce-scopes', 'employee-places', 'permission-requests']
    const cached = () => keys.filter((key) => client.getQueriesData({ queryKey: [key] }).some(([, data]) => data !== undefined))
    await waitFor(() => expect(cached()).toEqual(keys))
    const reads = [api.listAuthUsers, api.getUserPermissions, api.listCapabilities, api.getUserWorkforceScopes, api.listPlacesOfWork, api.listPermissionRequests]
    const fail = (status: number) => reads.forEach((read) => vi.mocked(read).mockRejectedValue(new ApiError(status, 'x', 'x')))
    fail(403)
    await act(() => client.invalidateQueries())
    await waitFor(() => expect(cached()).toEqual([]))
    unmount()
    fail(503)
    render(tree())
    expect(await screen.findByRole('heading', { level: 1, name: i18n.t('pageError.title') })).toBeVisible()
    expect(screen.queryByText('Mariam Hassan')).not.toBeInTheDocument()
  })

  it('does not bring back permissions refused while a change was being saved', async () => {
    const save = createDeferred<UserPermissionRead>()
    const { client } = renderPage(permissionFixture(), { requests: [] })
    const email = await screen.findByRole('region', { name: 'Email tab' })
    vi.mocked(api.setUserPermissionsBulk).mockReturnValue(save.promise)
    await userEvent.click(within(email).getByRole('switch', { name: 'Open Email' }))
    vi.mocked(api.getUserPermissions).mockRejectedValue(new ApiError(403, 'x', 'x'))
    await act(() => client.invalidateQueries({ queryKey: ['user-permissions'] }))
    await act(async () => save.reject(new ApiError(500, 'x', 'x')))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(client.getQueryData(['user-permissions', operator.id])).toBeUndefined()
    expect(await screen.findByText("Couldn't load permissions.")).toBeVisible()
  })

  it.each([false, true])('shows the attendance scope while the person can see absences on mobile=%s', async (mobile) => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: mobile && query === '(max-width: 759px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))
    const base = permissionFixture()
    renderPage(base, { requests: [] })
    expect(await screen.findByRole('heading', { name: 'Attendance and absence scope' })).toBeVisible()
    vi.mocked(api.setUserPermissionsBulk).mockResolvedValue(
      permissionFixture({ effective: base.effective.filter((id) => id !== 'leaves.view'), overrides: { 'leaves.view': 'deny' } }),
    )
    await userEvent.click(within(screen.getByRole('region', { name: 'Leaves' })).getByRole('switch'))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Attendance and absence scope' })).not.toBeInTheDocument())
  })

  it('shows the admin explanation without falling back to another user', async () => {
    renderPage(permissionFixture(), { entry: '/permissions?user=1' })

    expect(await screen.findByRole('button', { name: /System Admin/ })).toBeDisabled()
    expect(api.getUserPermissions).not.toHaveBeenCalled()
    expect(screen.queryByText('No users to manage yet.')).not.toBeInTheDocument()
    expect(screen.getAllByText('Always full access').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('mirror-device')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open preview' })).not.toBeInTheDocument()
  })

  it('shows an unknown-user recovery link without falling back', async () => {
    renderPage(permissionFixture(), { entry: '/permissions?user=9999' })

    expect(await screen.findByText('This user is not available for permission editing.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Access requests' })).toHaveAttribute(
      'href',
      '/access-requests',
    )
    expect(api.getUserPermissions).not.toHaveBeenCalled()
  })

  it('distinguishes user-query failure from a genuinely empty roster', async () => {
    const failed = renderPage(permissionFixture(), { usersError: new Error('offline') })
    expect(await screen.findByRole('heading', { level: 1, name: i18n.t('pageError.title') })).toBeVisible()
    expect(screen.queryByText('No users to manage yet.')).not.toBeInTheDocument()
    failed.unmount()

    renderPage(permissionFixture(), { users: [] })
    expect(await screen.findByText('No users to manage yet.')).toBeVisible()
    expect(screen.queryByText('Always full access')).not.toBeInTheDocument()
  })

  it('approves a selected user pending request permanently', async () => {
    renderPage()

    const requestStrip = (await screen.findByText('Requested access')).parentElement?.parentElement
    expect(requestStrip).not.toBeNull()
    expect(within(requestStrip!).getByText('View employees')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Grant permanently' }))
    await waitFor(() =>
      expect(api.decidePermissionRequest).toHaveBeenCalledWith(90, {
        decision: 'permanent',
      }),
    )
  })

  it('invalidates the request owner when another user is selected before the decision settles', async () => {
    const deferred = createDeferred<unknown>()
    vi.mocked(api.decidePermissionRequest).mockReturnValue(deferred.promise)
    const { client } = renderPage(permissionFixture(), {
      users: [operator, secondOperator, admin],
    })
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries')

    await userEvent.click(await screen.findByRole('button', { name: 'Grant permanently' }))
    await userEvent.click(screen.getByRole('button', { name: /Second User/ }))
    await waitFor(() => expect(api.getUserPermissions).toHaveBeenCalledWith(secondOperator.id))

    deferred.resolve(undefined)
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: ['user-permissions', operator.id],
      }),
    )
  })

  it('opens the mobile preview from its own accessible disclosure', async () => {
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: query === '(max-width: 759px)',
          media: query,
          onchange: null,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    )
    renderPage()

    const mirror = await screen.findByTestId('mirror-device')
    expect(screen.queryByRole('button', { name: 'Open preview' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close preview' })).not.toBeInTheDocument()
    const toggle = within(mirror).getByRole('button', { name: /Viewing as/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(mirror).getByText('Classification 1')).toBeVisible()
  })

  it('renders a pending request from its runtime catalog entry', async () => {
    const requested = catalogEntry(
      'custom.export',
      'custom',
      'Export case register',
      'Download the case register.',
    )
    renderPage(permissionFixture(), {
      requests: [
        {
          ...pendingRequest,
          capability: requested.id,
        },
      ],
      capabilities: [...capabilities, requested],
    })

    const requestStrip = (await screen.findByText('Requested access')).parentElement?.parentElement
    expect(requestStrip).not.toBeNull()
    expect(within(requestStrip!).getByText('Export case register')).toBeVisible()
    expect(within(requestStrip!).getByText('Download the case register.')).toBeVisible()
  })

  it('treats a disabled admin deep-link as unavailable instead of full access', async () => {
    const disabledAdmin: AdminUserRead = { ...admin, status: 'disabled' }
    renderPage(permissionFixture(), {
      users: [operator, disabledAdmin],
      entry: '/permissions?user=1',
    })

    expect(
      await screen.findByText('This user is not available for permission editing.'),
    ).toBeVisible()
    expect(screen.queryByText('Always full access')).not.toBeInTheDocument()
    expect(api.getUserPermissions).not.toHaveBeenCalled()
  })

  it('keeps the desktop mirror unmounted until the workspace preview strip is opened', async () => {
    renderPage(creatorFixture())

    await screen.findByRole('region', { name: 'Permissions by service' })
    expect(screen.queryByTestId('mirror-device')).not.toBeInTheDocument()

    const openToggle = screen.getByRole('button', { name: 'Open preview' })
    expect(openToggle).toHaveAttribute('aria-expanded', 'false')
    const previewId = openToggle.getAttribute('aria-controls')
    expect(previewId).toBeTruthy()
    expect(document.getElementById(previewId!)).toBeNull()
    expect(within(openToggle.parentElement!).getByText(/Viewing as Mariam Hassan/)).toBeVisible()

    await userEvent.click(openToggle)

    const mirror = screen.getByTestId('mirror-device')
    expect(mirror).toBeVisible()
    expect(within(mirror).getAllByText('General Book').length).toBeGreaterThan(0)
    const closeToggle = screen.getByRole('button', { name: 'Close preview' })
    expect(closeToggle).toHaveAttribute('aria-expanded', 'true')
    expect(closeToggle).toHaveAttribute('aria-controls', previewId!)
    const revealed = document.getElementById(previewId!)
    expect(revealed).not.toBeNull()
    expect(revealed).toContainElement(mirror)
    expect(screen.queryByRole('button', { name: 'Open preview' })).not.toBeInTheDocument()

    await userEvent.click(closeToggle)

    expect(screen.queryByTestId('mirror-device')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open preview' })).toBeVisible()
  })

  it('filters the People rail by name and keeps the active-account count truthful', async () => {
    const many = renderPage(permissionFixture(), { users: [operator, secondOperator, admin] })

    const rail = await findPeopleRail()
    expect(within(rail).getByRole('heading', { level: 2, name: 'People' })).toBeVisible()
    expect(within(rail).getByText('3 active accounts')).toBeVisible()

    const search = within(rail).getByRole('textbox', { name: 'Search people…' })
    await userEvent.type(search, 'SECOND')

    expect(within(rail).getByRole('button', { name: /Second User/ })).toBeVisible()
    expect(within(rail).queryByRole('button', { name: /Mariam Hassan/ })).not.toBeInTheDocument()
    expect(within(rail).queryByRole('button', { name: /System Admin/ })).not.toBeInTheDocument()
    expect(within(rail).getByText('3 active accounts')).toBeVisible()

    const workspace = studioGrid(rail).children[1] as HTMLElement
    expect(within(workspace).getByText('Mariam Hassan')).toBeVisible()
    expect(within(workspace).getByText('Operator')).toBeVisible()

    await userEvent.clear(search)
    await userEvent.type(search, 'zzz')

    const noResults = within(rail).getByRole('status')
    expect(noResults).toHaveTextContent('No results')
    expect(within(rail).queryAllByRole('button', { pressed: true })).toHaveLength(0)
    expect(within(rail).queryAllByRole('button', { pressed: false })).toHaveLength(0)
    many.unmount()

    renderPage(permissionFixture(), { users: [operator] })
    expect(within(await findPeopleRail()).getByText('1 active account')).toBeVisible()
  })

  it('toggles the People rail and announces its expanded state', async () => {
    renderPage()

    const rail = await findPeopleRail()
    const toggle = within(rail).getByRole('button', { name: 'People' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')

    const bodyId = toggle.getAttribute('aria-controls')
    expect(bodyId).toBeTruthy()
    const body = document.getElementById(bodyId!)
    expect(body).not.toBeNull()
    expect(within(body!).getByRole('textbox', { name: 'Search people…' })).toBeVisible()
    expect(within(body!).getByRole('button', { name: /Mariam Hassan/ })).toBeVisible()
    expect(within(body!).getByText('2 active accounts')).toBeVisible()

    await userEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
  })
})
