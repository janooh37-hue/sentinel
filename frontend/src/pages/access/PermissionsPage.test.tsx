import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QUICK_ACTION_IDS } from '@/lib/dashboardLayout'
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
  },
}))

vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => false }))

vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ status: 'authed', user: { id: 1 } }),
}))

// Write failures surface through the toast adapter; mocking it lets the rollback test
// assert the toast without mounting a Toaster.
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { toast } from '@/lib/toast'

import { PermissionsPage } from './PermissionsPage'
import {
  api,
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
  'ledger.view',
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
    'documents.duty_transfer',
  ]
  return {
    user_id: operator.id,
    role: 'operator',
    is_admin: false,
    effective: defaults,
    role_defaults: defaults,
    // Report is fully hidden: creation and records are both denied.
    overrides: {
      'books.service.Report': 'deny',
      'books.servicerecords.Report': 'deny',
    },
    ...over,
  }
}

const allServiceCaps = [
  ...QUICK_ACTION_IDS.flatMap((id) => [
    `books.service.${id}`,
    `books.servicerecords.${id}`,
  ]),
  'books.service.other',
  'books.servicerecords.other',
]

/** Every service on Full — nothing hidden, every tri-state control canonical. */
function allVisibleFixture(): UserPermissionRead {
  const caps = [
    ...pageCaps,
    ...allServiceCaps,
    'documents.duty_transfer',
    'friday_duty.manage',
    'workforce.duty_cover.manage',
    ...categoryCapabilities.map((entry) => entry.id),
  ]
  return permissionFixture({ effective: caps, role_defaults: caps, overrides: {} })
}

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
  catalogEntry('employees.view', 'employees', 'View employees', 'Browse employee profiles.'),
  catalogEntry('books.service.other', 'books', 'Records without a service', 'Create other records.'),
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
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[options.entry ?? '/permissions?user=42']}>
        <PermissionsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { client, ...view }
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

const SERVICE_STATES = ['Full', 'Records only', 'Hidden'] as const
type ServiceStateLabel = (typeof SERVICE_STATES)[number]

function serviceRadio(name: string, state: ServiceStateLabel): HTMLElement {
  return within(screen.getByRole('radiogroup', { name })).getByRole('radio', { name: state })
}

/** The control's own row: the nearest ancestor that also renders the service
 *  name, whatever wrapper depth the layout uses. */
function serviceRow(name: string): HTMLElement {
  let node = screen.getByRole('radiogroup', { name }).parentElement
  while (node != null && within(node).queryAllByText(name).length === 0) {
    node = node.parentElement
  }
  if (node == null) throw new Error(`No row renders a visible name for ${name}`)
  return node
}

/** The one checked segment of a service control — what the admin actually sees. */
function serviceState(name: string): ServiceStateLabel {
  const checked = SERVICE_STATES.filter(
    (state) => serviceRadio(name, state).getAttribute('aria-checked') === 'true',
  )
  const [only] = checked
  if (checked.length !== 1 || only === undefined) {
    throw new Error(`${name} has ${checked.length} checked states: ${checked.join(', ')}`)
  }
  return only
}

/** Selection must carry a shape, not only a hue: the active segment renders a
 *  check glyph (WCAG 1.4.1 — never state by colour alone). */
function checkGlyph(radio: HTMLElement): Element | null {
  return radio.querySelector('svg.lucide-check')
}

function hiddenPill(): HTMLElement {
  return screen.getByText(
    (_, element) =>
      element?.tagName === 'SPAN' &&
      /^\d+ hidden$/.test(element.textContent?.trim() ?? '') &&
      element.querySelector('strong') != null,
  )
}

function hiddenTotal(): number {
  return Number(hiddenPill().querySelector('strong')?.textContent ?? '')
}

describe('PermissionsPage Mirror editor', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.restoreAllMocks())

  it.each([false, true])('shows attendance scope for the edited user on mobile=%s and hides it when people-view is denied', async (mobile) => {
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
    const everything = permissionFixture()
    // The scope covers absences too, so those rights would keep it on the page.
    const base = { ...everything, effective: everything.effective.filter((cap) => !cap.startsWith('leaves.')) }
    const withPeople = { ...base, effective: [...base.effective, 'workforce.people.view'] }
    renderPage(withPeople, {
      capabilities: [...capabilities, catalogEntry('workforce.people.view', 'workforce', 'View workforce people', 'View other employees’ attendance.')],
    })
    expect(await screen.findByRole('heading', { name: 'Attendance and absence scope' })).toBeVisible()
    const controls = await screen.findByRole('group', { name: 'View workforce people' })
    vi.mocked(api.setUserPermission).mockResolvedValue({
      ...base, overrides: { ...base.overrides, 'workforce.people.view': 'deny' },
    })
    await userEvent.click(within(controls).getByRole('button', { name: 'Deny' }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Attendance and absence scope' })).not.toBeInTheDocument())
  })

  it('announces truthful blueprint and chip state on the approved paper/device surfaces', async () => {
    renderPage()

    expect(await screen.findByRole('heading', { name: 'Permissions studio' })).toBeVisible()
    expect(screen.getAllByRole('heading', { name: 'Permissions studio' })).toHaveLength(1)
    expect(await findPeopleRail()).toBeVisible()
    expect(screen.getByRole('button', { name: /Mariam Hassan/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: /System Admin/ })).toHaveAttribute(
      'aria-pressed',
      'false',
    )

    const blueprint = await screen.findByRole('region', { name: 'Permission blueprint' })
    const dashboard = within(blueprint).getByRole('button', {
      name: /Dashboard Always visible — cannot be denied/,
    })
    expect(dashboard).toHaveAttribute('aria-pressed', 'true')
    expect(dashboard).toHaveAttribute('aria-disabled', 'true')
    await userEvent.click(dashboard)
    expect(api.setUserPermission).not.toHaveBeenCalled()

    // Services are tri-state: the row keeps its artwork and every segment is
    // labelled, so state is never communicated by colour alone.
    const generalBook = within(blueprint).getByRole('radiogroup', { name: 'General Book' })
    const generalBookRow = serviceRow('General Book')
    expect(within(generalBookRow).getAllByText('General Book')[0]).toBeVisible()
    expect(generalBookRow.querySelector('img[src*="service-icons"]')).toBeInTheDocument()
    expect(within(generalBookRow).queryByText('📓')).not.toBeInTheDocument()
    for (const state of SERVICE_STATES) {
      expect(within(generalBook).getByText(state)).toBeVisible()
    }
    expect(serviceState('General Book')).toBe('Full')
    const fullRadio = serviceRadio('General Book', 'Full')
    expect(checkGlyph(fullRadio)).not.toBeNull()
    for (const state of ['Records only', 'Hidden'] as const) {
      expect(checkGlyph(serviceRadio('General Book', state))).toBeNull()
    }
    expect(serviceState('Report')).toBe('Hidden')
    const hiddenRadio = serviceRadio('Report', 'Hidden')
    expect(checkGlyph(hiddenRadio)).not.toBeNull()
    expect(checkGlyph(serviceRadio('Report', 'Full'))).toBeNull()

    // The legend is the only place the three states are explained, so every
    // radiogroup has to point at it instead of leaving it visually adjacent.
    const legend = within(blueprint).getByText(
      /Full — can create it and sees its records · Records only — hidden under Services, records stay visible · Hidden — no tile, no records/,
    )
    expect(legend).toBeVisible()
    expect(legend.id).toBeTruthy()
    expect(generalBook).toHaveAttribute('aria-describedby', legend.id)
    expect(within(blueprint).getByRole('radiogroup', { name: 'Report' })).toHaveAttribute(
      'aria-describedby',
      legend.id,
    )

    const mirror = await openDesktopPreview()
    expect(within(mirror).getAllByText('General Book').length).toBeGreaterThan(0)
    expect(mirror.querySelectorAll('img[src*="service-icons"]').length).toBeGreaterThan(0)
    expect(within(mirror).queryByText('Report')).not.toBeInTheDocument()
    expect(within(mirror).getByText('Classification 1')).toBeVisible()
  })

  it('lists every catalog category in catalog order, including all General Book classifications', async () => {
    renderPage()
    const blueprint = await screen.findByRole('region', { name: 'Permission blueprint' })
    await within(blueprint).findByRole('button', { name: /Classification 15 Deny/ })
    const categories = within(blueprint).getAllByRole('button').filter(
      (button) => /Classification \d+ (Deny|Grant)/.test(button.textContent ?? ''),
    )
    expect(categories.map((button) => button.querySelector('bdi')?.textContent)).toEqual(
      categoryCapabilities.map((entry) => entry.label_en),
    )
    for (const [index, button] of categories.entries()) {
      expect(button).toHaveAccessibleDescription(categoryCapabilities[index]!.description_en!)
    }
  })

  it('toggles duty transfer as one capability and updates its preview and hidden count', async () => {
    const base = allVisibleFixture()
    const deferred = createDeferred<UserPermissionRead>()
    renderPage(base, { requests: [] })
    vi.mocked(api.setUserPermission).mockReturnValue(deferred.promise)
    const button = await screen.findByRole('button', { name: /Transfer duty locations Grant/ })
    expect(button.querySelector('[data-service-artwork="duty-locations"]')).toBeInTheDocument()
    const mirror = await openDesktopPreview()
    expect(within(mirror).getByText('Transfer duty locations')).toBeVisible()
    expect(hiddenTotal()).toBe(0)

    await userEvent.click(button)
    expect(api.setUserPermission).toHaveBeenCalledWith(
      operator.id,
      'documents.duty_transfer',
      'deny',
    )
    expect(api.setUserPermissionsBulk).not.toHaveBeenCalled()
    await waitFor(() => expect(hiddenTotal()).toBe(1))
    expect(within(mirror).queryByText('Transfer duty locations')).not.toBeInTheDocument()
    expect(button).toHaveAttribute('aria-pressed', 'false')
    deferred.resolve({
      ...base,
      effective: base.effective.filter((cap) => cap !== 'documents.duty_transfer'),
      overrides: { 'documents.duty_transfer': 'deny' },
    })
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'false'))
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
    expect(await screen.findByText("Couldn't load permissions.")).toBeVisible()
    expect(screen.queryByText('No users to manage yet.')).not.toBeInTheDocument()
    failed.unmount()

    renderPage(permissionFixture(), { users: [] })
    expect(await screen.findByText('No users to manage yet.')).toBeVisible()
    expect(screen.queryByText('Always full access')).not.toBeInTheDocument()
  })

  it('denies a page with the single-capability write and hides it from the preview', async () => {
    const base = permissionFixture()
    const deferred = createDeferred<UserPermissionRead>()
    renderPage()
    vi.mocked(api.setUserPermission).mockReturnValue(deferred.promise)

    const mirror = await openDesktopPreview()
    expect(within(mirror).getByText('Employees')).toBeVisible()

    await userEvent.click(screen.getByRole('button', { name: /Employees Grant/ }))

    expect(api.setUserPermission).toHaveBeenCalledWith(operator.id, 'employees.view', 'deny')
    expect(api.setUserPermissionsBulk).not.toHaveBeenCalled()
    expect(within(mirror).queryByText('Employees')).not.toBeInTheDocument()

    deferred.resolve(
      permissionFixture({
        effective: base.effective.filter((capability) => capability !== 'employees.view'),
        overrides: { ...base.overrides, 'employees.view': 'deny' },
      }),
    )
  })

  it('maps Vehicles page visibility to vehicles.view', async () => {
    const base = permissionFixture()
    renderPage()
    vi.mocked(api.setUserPermission).mockResolvedValue(
      permissionFixture({
        effective: base.effective.filter((capability) => capability !== 'vehicles.view'),
        overrides: { ...base.overrides, 'vehicles.view': 'deny' },
      }),
    )

    await userEvent.click(await screen.findByRole('button', { name: /Vehicles Grant/ }))

    await waitFor(() =>
      expect(api.setUserPermission).toHaveBeenCalledWith(operator.id, 'vehicles.view', 'deny'),
    )
    expect(api.setUserPermissionsBulk).not.toHaveBeenCalled()
  })

  it('clears an explicit deny when restoring a denied category', async () => {
    const base = permissionFixture()
    renderPage(
      permissionFixture({
        effective: base.effective.filter(
          (capability) => capability !== 'books.category.1/1',
        ),
        overrides: { ...base.overrides, 'books.category.1/1': 'deny' },
      }),
    )
    vi.mocked(api.setUserPermission).mockResolvedValue(base)

    await userEvent.click(await screen.findByRole('button', { name: /Classification 1 Deny/ }))

    await waitFor(() =>
      expect(api.setUserPermission).toHaveBeenCalledWith(
        operator.id,
        'books.category.1/1',
        null,
      ),
    )
    expect(api.setUserPermissionsBulk).not.toHaveBeenCalled()
  })

  it('moves a service to Records only with one atomic creation-deny, records-reset write', async () => {
    const base = permissionFixture()
    const deferred = createDeferred<UserPermissionRead>()
    renderPage()
    vi.mocked(api.setUserPermissionsBulk).mockReturnValue(deferred.promise)

    const mirror = await openDesktopPreview()
    const before = hiddenTotal()
    expect(within(mirror).getByText('Classification 1')).toBeVisible()
    expect(within(mirror).getAllByText('General Book').length).toBeGreaterThan(0)

    await userEvent.click(serviceRadio('General Book', 'Records only'))

    // One atomic write, creation first, records second.
    expect(api.setUserPermissionsBulk).toHaveBeenCalledTimes(1)
    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'books.service.General Book', effect: 'deny' },
      { capability: 'books.servicerecords.General Book', effect: null },
    ])
    expect(api.setUserPermission).not.toHaveBeenCalled()

    // Optimistically the tile leaves the Services preview and the hidden pill
    // counts it, while its records stay granted.
    await waitFor(() => expect(serviceState('General Book')).toBe('Records only'))
    const recordsRadio = serviceRadio('General Book', 'Records only')
    expect(checkGlyph(recordsRadio)).not.toBeNull()
    expect(checkGlyph(serviceRadio('General Book', 'Full'))).toBeNull()
    expect(within(mirror).queryByText('General Book')).not.toBeInTheDocument()
    expect(within(mirror).getByText('Classification 1')).toBeVisible()
    expect(hiddenTotal()).toBe(before + 1)

    deferred.resolve(
      permissionFixture({
        effective: base.effective.filter(
          (capability) => capability !== 'books.service.General Book',
        ),
        overrides: { ...base.overrides, 'books.service.General Book': 'deny' },
      }),
    )
  })

  it('hides a service by denying creation and records together', async () => {
    const base = permissionFixture()
    renderPage()
    vi.mocked(api.setUserPermissionsBulk).mockResolvedValue(
      permissionFixture({
        effective: base.effective.filter(
          (capability) =>
            capability !== 'books.service.General Book' &&
            capability !== 'books.servicerecords.General Book',
        ),
        overrides: {
          ...base.overrides,
          'books.service.General Book': 'deny',
          'books.servicerecords.General Book': 'deny',
        },
      }),
    )

    const mirror = await openDesktopPreview()
    const before = hiddenTotal()

    await userEvent.click(serviceRadio('General Book', 'Hidden'))

    expect(api.setUserPermissionsBulk).toHaveBeenCalledTimes(1)
    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'books.service.General Book', effect: 'deny' },
      { capability: 'books.servicerecords.General Book', effect: 'deny' },
    ])
    await waitFor(() => expect(serviceState('General Book')).toBe('Hidden'))
    expect(within(mirror).queryByText('General Book')).not.toBeInTheDocument()
    expect(hiddenTotal()).toBe(before + 1)
  })

  it('restores a hidden service to Full by clearing both overrides', async () => {
    const base = permissionFixture()
    // Report is implicitly granted by role and hidden by stored overrides.
    const roleDefaults = [
      ...base.role_defaults,
      'books.service.Report',
      'books.servicerecords.Report',
    ]
    const deferred = createDeferred<UserPermissionRead>()
    renderPage(permissionFixture({ role_defaults: roleDefaults }))
    vi.mocked(api.setUserPermissionsBulk).mockReturnValue(deferred.promise)

    const mirror = await openDesktopPreview()
    expect(serviceState('Report')).toBe('Hidden')
    const before = hiddenTotal()

    await userEvent.click(serviceRadio('Report', 'Full'))

    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'books.service.Report', effect: null },
      { capability: 'books.servicerecords.Report', effect: null },
    ])
    await waitFor(() => expect(serviceState('Report')).toBe('Full'))
    expect(within(mirror).getAllByText('Report').length).toBeGreaterThan(0)
    expect(hiddenTotal()).toBe(before - 1)

    deferred.resolve(
      permissionFixture({
        effective: roleDefaults,
        role_defaults: roleDefaults,
        overrides: {},
      }),
    )
  })

  it('lists an opt-in service beyond the dashboard tiles and grants it explicitly', async () => {
    const optIn: CapabilityRead = {
      ...catalogEntry('books.service.Loan Request Form', 'services', 'Loan Request', ''),
      default_roles: ['admin'],
    }
    renderPage(permissionFixture(), {
      capabilities: [...capabilities, optIn],
      extraTemplates: [{ id: 'Loan Request Form', name_en: 'Loan Request', name_ar: 'طلب قرض' }],
    })

    await screen.findByRole('region', { name: 'Permission blueprint' })
    expect(await screen.findByRole('radiogroup', { name: 'Loan Request' })).toBeVisible()
    expect(serviceState('Loan Request')).toBe('Hidden')

    await userEvent.click(serviceRadio('Loan Request', 'Full'))

    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'books.service.Loan Request Form', effect: 'grant' },
      { capability: 'books.servicerecords.Loan Request Form', effect: 'grant' },
    ])
  })

  it('shows a create-allowed, records-denied pair as Hidden and heals it on the next choice', async () => {
    const base = permissionFixture()
    const deferred = createDeferred<UserPermissionRead>()
    renderPage(
      permissionFixture({
        effective: base.effective.filter(
          (capability) => capability !== 'books.servicerecords.General Book',
        ),
        overrides: { ...base.overrides, 'books.servicerecords.General Book': 'deny' },
      }),
    )
    vi.mocked(api.setUserPermissionsBulk).mockReturnValue(deferred.promise)

    await screen.findByRole('region', { name: 'Permission blueprint' })
    expect(serviceState('General Book')).toBe('Hidden')

    await userEvent.click(serviceRadio('General Book', 'Records only'))

    // The next choice writes the canonical pair, whatever the stored mix was.
    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'books.service.General Book', effect: 'deny' },
      { capability: 'books.servicerecords.General Book', effect: null },
    ])
    await waitFor(() => expect(serviceState('General Book')).toBe('Records only'))

    deferred.resolve(
      permissionFixture({
        effective: base.effective.filter(
          (capability) => capability !== 'books.service.General Book',
        ),
        overrides: { ...base.overrides, 'books.service.General Book': 'deny' },
      }),
    )
  })

  it('captions each service state from the pair the person actually has', async () => {
    const base = permissionFixture()
    renderPage()
    vi.mocked(api.setUserPermissionsBulk).mockResolvedValue(
      permissionFixture({
        effective: base.effective.filter(
          (capability) => capability !== 'books.service.General Book',
        ),
        overrides: { ...base.overrides, 'books.service.General Book': 'deny' },
      }),
    )

    await screen.findByRole('region', { name: 'Permission blueprint' })
    fireEvent.focus(serviceRadio('General Book', 'Full'))
    expect(
      await screen.findByText(
        'General Book is available under Services and its records stay visible in Records.',
      ),
    ).toBeVisible()

    fireEvent.focus(serviceRadio('Report', 'Hidden'))
    expect(
      await screen.findByText('Report is hidden everywhere — no Services tile and no records.'),
    ).toBeVisible()

    await userEvent.click(serviceRadio('General Book', 'Records only'))
    expect(
      await screen.findByText(
        "General Book is hidden under Services and can't be created, but its records stay visible in Records.",
      ),
    ).toBeVisible()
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

  it('explains wholly denied mirror groups', async () => {
    const emptyGroups = permissionFixture({
      effective: [...pageCaps],
      role_defaults: [...pageCaps],
      overrides: {},
    })
    renderPage(emptyGroups, { requests: [] })
    const emptyMirror = await openDesktopPreview()
    expect(within(emptyMirror).getAllByText('Nothing here for this person')).toHaveLength(3)
  })

  it('rolls back a failed service write and blocks every other write until it settles', async () => {
    const deferred = createDeferred<UserPermissionRead>()
    renderPage()
    vi.mocked(api.setUserPermissionsBulk).mockReturnValue(deferred.promise)
    const mirror = await openDesktopPreview()
    const advanced = (await screen.findByText('Advanced permissions')).closest('aside')
    expect(advanced).not.toBeNull()

    const before = hiddenTotal()
    const recordsOnly = serviceRadio('General Book', 'Records only')
    await userEvent.click(recordsOnly)

    await waitFor(() => {
      for (const name of ['General Book', 'Report', 'Records without a service']) {
        for (const state of SERVICE_STATES) {
          const radio = serviceRadio(name, state)
          expect(radio).not.toBeDisabled()
          expect(radio).toHaveAttribute('aria-disabled', 'true')
          expect(radio).toHaveAttribute('aria-busy', 'true')
        }
      }
      expect(screen.getByRole('button', { name: /Employees Grant/ })).toHaveAttribute(
        'aria-disabled',
        'true',
      )
      for (const button of within(
        within(advanced!).getByRole('group', { name: 'View records' }),
      ).getAllByRole('button')) {
        expect(button).not.toBeDisabled()
        expect(button).toHaveAttribute('aria-disabled', 'true')
      }
      expect(document.activeElement).toBe(recordsOnly)
    })

    await userEvent.click(serviceRadio('Report', 'Full'))
    await userEvent.click(screen.getByRole('button', { name: /Employees Grant/ }))
    expect(api.setUserPermissionsBulk).toHaveBeenCalledTimes(1)
    expect(api.setUserPermission).not.toHaveBeenCalled()
    expect(serviceState('General Book')).toBe('Records only')
    expect(hiddenTotal()).toBe(before + 1)

    deferred.reject(new Error('save failed'))

    await waitFor(() => {
      expect(serviceState('General Book')).toBe('Full')
      expect(within(mirror).getAllByText('General Book').length).toBeGreaterThan(0)
      expect(serviceRadio('General Book', 'Full')).toHaveAttribute('aria-disabled', 'false')
      expect(serviceRadio('General Book', 'Full')).toHaveAttribute('aria-busy', 'false')
      expect(hiddenTotal()).toBe(before)
      expect(document.activeElement).toBe(recordsOnly)
    })
    expect(toast.error).toHaveBeenCalledWith("Couldn't update the permission.")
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

  it('warns when Records is denied and books.approve is the only warning trigger', async () => {
    const base = permissionFixture()
    const noRecordsView = permissionFixture({
      effective: [
        ...base.effective.filter(
          (capability) => capability !== 'books.view' && capability !== 'documents.generate',
        ),
        'books.approve',
      ],
      overrides: { ...base.overrides, 'books.view': 'deny' },
    })
    renderPage(noRecordsView, { requests: [] })

    const warning = await screen.findByRole('note')
    expect(warning).toHaveTextContent('cannot create or browse records')
    expect(warning).toHaveTextContent('records awaiting their approval')
  })

  it('removes creation and record previews when books.view is the only missing prerequisite', async () => {
    const base = permissionFixture()
    const noRecordsView = permissionFixture({
      effective: base.effective.filter((capability) => capability !== 'books.view'),
      overrides: { ...base.overrides, 'books.view': 'deny' },
    })
    renderPage(noRecordsView, { requests: [] })

    const mirror = await openDesktopPreview()
    expect(within(mirror).queryByRole('heading', { name: 'Services' })).not.toBeInTheDocument()
    expect(within(mirror).queryByRole('heading', { name: 'Quick actions' })).not.toBeInTheDocument()
    expect(
      within(mirror).queryByRole('heading', { name: 'Record categories' }),
    ).not.toBeInTheDocument()

    const recordsTile = screen.getByRole('button', { name: /Records Deny/ })
    fireEvent.focus(recordsTile)
    expect(await screen.findByText(/Records hidden/)).toHaveTextContent('creation blocked')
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

  it('explains records without a service and keeps its tri-state capability pair', async () => {
    const allVisible = allVisibleFixture()
    renderPage(allVisible, { requests: [] })
    vi.mocked(api.setUserPermissionsBulk).mockResolvedValue({
      ...allVisible,
      effective: allVisible.effective.filter(
        (capability) =>
          capability !== 'books.service.other' &&
          capability !== 'books.servicerecords.other',
      ),
      overrides: {
        'books.service.other': 'deny',
        'books.servicerecords.other': 'deny',
      },
    })

    const blueprint = await screen.findByRole('region', { name: 'Permission blueprint' })
    expect(within(blueprint).getByRole('radiogroup', { name: 'Records without a service' })).toBeVisible()
    expect(serviceState('Records without a service')).toBe('Full')
    expect(within(blueprint).getByText('Manual register entries')).toBeVisible()
    expect(within(blueprint).getByText('Unfinished Word drafts and legacy records with no matching service')).toBeVisible()
    expect(within(blueprint).getByText('Records from retired forms')).toBeVisible()
    expect(within(blueprint).getByRole('link', { name: 'View these records' })).toHaveAttribute(
      'href',
      '/books?service=other',
    )
    const mirror = await openDesktopPreview()
    expect(within(mirror).queryByText('Records without a service')).not.toBeInTheDocument()
    expect(hiddenTotal()).toBe(0)

    await userEvent.click(serviceRadio('Records without a service', 'Hidden'))

    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'books.service.other', effect: 'deny' },
      { capability: 'books.servicerecords.other', effect: 'deny' },
    ])
    await waitFor(() => expect(serviceState('Records without a service')).toBe('Hidden'))
    expect(hiddenTotal()).toBe(1)
    // This bucket has no Services tile, so the preview never lists it.
    expect(within(mirror).queryByText('Records without a service')).not.toBeInTheDocument()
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
    renderPage()

    await screen.findByRole('region', { name: 'Permission blueprint' })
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

  it('keeps Arabic headings from inheriting uppercase letter spacing', async () => {
    renderPage()
    const rail = await findPeopleRail()
    // Arabic is cursive: letter-spacing on an uppercase micro-label breaks the
    // joins, so every new uppercase heading opts out under dir=rtl.
    expect(within(rail).getByRole('heading', { level: 2, name: 'People' })).toHaveClass(
      'rtl:tracking-normal',
    )

    const blueprint = await screen.findByRole('region', { name: 'Permission blueprint' })
    for (const name of ['Pages', 'Services', 'Record categories']) {
      expect(within(blueprint).getByRole('heading', { level: 3, name })).toHaveClass(
        'rtl:tracking-normal',
      )
    }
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

  it.each(['inmate_reporter', 'fleet_reporter'] as const)('does not offer duty grants to a fixed %s account', async (role) => {
    renderPage(permissionFixture({ role }), { users: [{ ...operator, role }], requests: [] })
    await screen.findByRole('heading', { name: i18n.t('access.permissions.mirror.blueprintServices') })
    expect(screen.queryByRole('radiogroup', { name: i18n.t('fridayDuty.title') })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: new RegExp(i18n.t('access.permissions.mirror.coverManage')) })).not.toBeInTheDocument()
  })

  it('offers Friday hidden, view and manage without document permissions and previews the tile', async () => {
    const noDocs = permissionFixture({
      effective: ['employees.view', 'leaves.view'],
      role_defaults: ['employees.view', 'leaves.view'],
      overrides: {},
    })
    const viewPerms = permissionFixture({
      effective: [...noDocs.effective, 'friday_duty.view'],
      role_defaults: noDocs.role_defaults,
      overrides: { 'friday_duty.view': 'grant' },
    })
    const managePerms = permissionFixture({
      effective: [...noDocs.effective, 'friday_duty.manage'],
      role_defaults: noDocs.role_defaults,
      overrides: { 'friday_duty.manage': 'grant' },
    })
    vi.mocked(api.setUserPermissionsBulk)
      .mockResolvedValueOnce(viewPerms)
      .mockResolvedValueOnce(managePerms)
      .mockResolvedValueOnce(noDocs)
    renderPage(noDocs, { requests: [] })

    const friday = await screen.findByRole('radiogroup', { name: i18n.t('fridayDuty.title') })
    const hiddenRadio = within(friday).getByRole('radio', {
      name: i18n.t('access.permissions.mirror.svcHidden'),
    })
    const viewRadio = within(friday).getByRole('radio', {
      name: i18n.t('access.permissions.mirror.fridayView'),
    })
    const manageRadio = within(friday).getByRole('radio', {
      name: i18n.t('access.permissions.mirror.fridayManage'),
    })
    expect(hiddenRadio).toHaveAttribute('aria-checked', 'true')
    expect(friday).toHaveAttribute('aria-describedby', 'permissions-friday-duty-legend')
    expect(screen.getByText(i18n.t('access.permissions.mirror.fridayLegend'))).toBeVisible()

    const mirror = await openDesktopPreview()
    expect(
      within(mirror).queryByRole('heading', {
        name: i18n.t('access.permissions.mirror.blueprintServices'),
      }),
    ).not.toBeInTheDocument()
    expect(within(mirror).queryByText(i18n.t('fridayDuty.title'))).not.toBeInTheDocument()

    await userEvent.click(viewRadio)
    await waitFor(() =>
      expect(api.setUserPermissionsBulk).toHaveBeenLastCalledWith(operator.id, [
        { capability: 'friday_duty.view', effect: 'grant' },
        { capability: 'friday_duty.manage', effect: null },
      ]),
    )
    await waitFor(() => {
      expect(viewRadio).toHaveAttribute('aria-checked', 'true')
      expect(viewRadio).toHaveAttribute('aria-busy', 'false')
    })
    expect(
      within(mirror).getByRole('heading', {
        name: i18n.t('access.permissions.mirror.blueprintServices'),
      }),
    ).toBeVisible()
    expect(within(mirror).getByText(i18n.t('fridayDuty.title'))).toBeVisible()

    await userEvent.click(manageRadio)
    await waitFor(() =>
      expect(api.setUserPermissionsBulk).toHaveBeenLastCalledWith(operator.id, [
        { capability: 'friday_duty.view', effect: null },
        { capability: 'friday_duty.manage', effect: 'grant' },
      ]),
    )
    await waitFor(() => {
      expect(manageRadio).toHaveAttribute('aria-checked', 'true')
      expect(manageRadio).toHaveAttribute('aria-busy', 'false')
    })

    await userEvent.click(hiddenRadio)
    await waitFor(() =>
      expect(api.setUserPermissionsBulk).toHaveBeenLastCalledWith(operator.id, [
        { capability: 'friday_duty.view', effect: null },
        { capability: 'friday_duty.manage', effect: null },
      ]),
    )
    await waitFor(() => {
      expect(hiddenRadio).toHaveAttribute('aria-checked', 'true')
      expect(hiddenRadio).toHaveAttribute('aria-busy', 'false')
    })
    expect(api.setUserPermission).not.toHaveBeenCalled()
    expect(within(mirror).queryByText(i18n.t('fridayDuty.title'))).not.toBeInTheDocument()
  })

  it('clears a Friday override when the selected state matches the role default', async () => {
    const denied = permissionFixture({
      effective: ['employees.view'],
      role_defaults: ['employees.view', 'friday_duty.manage'],
      overrides: { 'friday_duty.manage': 'deny' },
    })
    const restored = permissionFixture({
      effective: ['employees.view', 'friday_duty.manage'],
      role_defaults: denied.role_defaults,
      overrides: {},
    })
    renderPage(denied, { requests: [] })
    vi.mocked(api.setUserPermissionsBulk).mockResolvedValueOnce(restored)

    const friday = await screen.findByRole('radiogroup', { name: i18n.t('fridayDuty.title') })
    const hiddenRadio = within(friday).getByRole('radio', {
      name: i18n.t('access.permissions.mirror.svcHidden'),
    })
    const manageRadio = within(friday).getByRole('radio', {
      name: i18n.t('access.permissions.mirror.fridayManage'),
    })
    expect(hiddenRadio).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(manageRadio)

    expect(api.setUserPermissionsBulk).toHaveBeenCalledWith(operator.id, [
      { capability: 'friday_duty.view', effect: null },
      { capability: 'friday_duty.manage', effect: null },
    ])
    await waitFor(() => expect(manageRadio).toHaveAttribute('aria-checked', 'true'))
  })

  it('controls only cover management and keeps wider people-view access separate', async () => {
    const peopleOnly = permissionFixture({
      effective: ['employees.view', 'leaves.view', 'workforce.people.view'],
      role_defaults: ['employees.view', 'leaves.view'],
      overrides: { 'workforce.people.view': 'grant' },
    })
    const coverGranted = permissionFixture({
      effective: [...peopleOnly.effective, 'workforce.duty_cover.manage'],
      role_defaults: peopleOnly.role_defaults,
      overrides: {
        'workforce.people.view': 'grant',
        'workforce.duty_cover.manage': 'grant',
      },
    })
    vi.mocked(api.setUserPermission)
      .mockResolvedValueOnce(coverGranted)
      .mockResolvedValueOnce(peopleOnly)
    renderPage(peopleOnly, {
      requests: [],
      capabilities: [
        ...capabilities,
        catalogEntry(
          'workforce.people.view',
          'workforce',
          'View workforce people',
          'View roster and attendance details inside assigned scope.',
        ),
        catalogEntry(
          'workforce.duty_cover.manage',
          'workforce',
          'Manage temporary duty cover',
          'Create, extend, return or cancel temporary cover.',
        ),
        catalogEntry(
          'friday_duty.view',
          'friday_duty',
          'View Friday duty',
          'Open issued Friday rosters.',
        ),
        catalogEntry(
          'friday_duty.manage',
          'friday_duty',
          'Manage Friday duty',
          'Issue or revise Friday rosters.',
        ),
      ],
    })

    const coverButton = await screen.findByRole('button', {
      name: new RegExp(i18n.t('access.permissions.mirror.coverManage')),
    })
    expect(coverButton).toHaveAttribute('aria-pressed', 'false')
    expect(coverButton).toHaveAccessibleDescription(
      i18n.t('access.permissions.mirror.coverPeopleViewOn'),
    )
    const mirror = await openDesktopPreview()
    expect(within(mirror).getByText(i18n.t('dutyLocations.cover.title'))).toBeVisible()

    await userEvent.click(coverButton)
    await waitFor(() =>
      expect(api.setUserPermission).toHaveBeenLastCalledWith(
        operator.id,
        'workforce.duty_cover.manage',
        'grant',
      ),
    )
    await waitFor(() => {
      expect(coverButton).toHaveAttribute('aria-pressed', 'true')
      expect(coverButton).toHaveAttribute('aria-busy', 'false')
    })

    await userEvent.click(coverButton)
    await waitFor(() =>
      expect(api.setUserPermission).toHaveBeenLastCalledWith(
        operator.id,
        'workforce.duty_cover.manage',
        null,
      ),
    )
    await waitFor(() => expect(coverButton).toHaveAttribute('aria-pressed', 'false'))
    expect(vi.mocked(api.setUserPermission).mock.calls).toEqual([
      [operator.id, 'workforce.duty_cover.manage', 'grant'],
      [operator.id, 'workforce.duty_cover.manage', null],
    ])
    expect(api.setUserPermissionsBulk).not.toHaveBeenCalled()
  })

  it('shows the duty cover scope editor when cover management is granted and hides it when denied', async () => {
    const base = permissionFixture({
      effective: ['employees.view'],
      role_defaults: ['employees.view'],
      overrides: {},
    })
    const granted = permissionFixture({
      effective: ['employees.view', 'workforce.duty_cover.manage'],
      role_defaults: base.role_defaults,
      overrides: { 'workforce.duty_cover.manage': 'grant' },
    })
    renderPage(base, { requests: [] })
    vi.mocked(api.setUserPermission)
      .mockResolvedValueOnce(granted)
      .mockResolvedValueOnce(base)

    expect(
      screen.queryByRole('heading', { name: i18n.t('access.permissions.scope.coverTitle') }),
    ).not.toBeInTheDocument()
    const coverButton = await screen.findByRole('button', {
      name: new RegExp(i18n.t('access.permissions.mirror.coverManage')),
    })
    expect(coverButton).toHaveAccessibleDescription(
      i18n.t('access.permissions.mirror.coverWiderHint'),
    )

    await userEvent.click(coverButton)
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: i18n.t('access.permissions.scope.coverTitle') }),
      ).toBeVisible(),
    )
    await waitFor(() => expect(coverButton).toHaveAttribute('aria-busy', 'false'))

    await userEvent.click(coverButton)
    await waitFor(() =>
      expect(
        screen.queryByRole('heading', { name: i18n.t('access.permissions.scope.coverTitle') }),
      ).not.toBeInTheDocument(),
    )
    expect(vi.mocked(api.setUserPermission).mock.calls).toEqual([
      [operator.id, 'workforce.duty_cover.manage', 'grant'],
      [operator.id, 'workforce.duty_cover.manage', null],
    ])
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
