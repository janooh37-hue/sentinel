import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/authContext', async (original) => ({ ...(await original<object>()),
  useAuth: () => ({ status: 'authed', user: { id: 999 } }),
}))

const permissionState = vi.hoisted(() => ({ canManageUsers: true, mobile: false }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => permissionState.mobile }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    has: (cap: string) => cap === 'users.manage' && permissionState.canManageUsers,
  }),
}))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/pages/application/EmployeePicker', () => ({
  EmployeePicker: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect('G7')}>pick G7</button>
  ),
}))

/** The role's own defaults in these tests. */
const ROLE_DEFAULTS = [
  'books.view', 'books.ledger', 'ledger.view', 'documents.generate', 'employees.view',
  'books.service.General Book', 'books.servicerecords.General Book',
  'books.category.13/1', 'books.writecategory.13/1', 'books.category.12/1', 'books.writecategory.12/1',
]

import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { api, ApiError, type AdminUserRead } from '@/lib/api'
import { toast } from '@/lib/toast'
import { AccessRequestsPage, UsersTable } from './AccessRequestsPage'

function user(over: Partial<AdminUserRead> = {}): AdminUserRead {
  return {
    id: 42,
    email: 'user@example.com',
    employee_id: null,
    display_name: 'Test User',
    name_en: 'Test User',
    role: 'operator',
    status: 'active',
    failed_attempts: 0,
    last_login_at: null,
    created_at: null,
    is_default_manager: false,
    password_change_required: false,
    line_manager_user_id: null,
    employee_places: null,
    ...over,
  }
}

function renderRow(target: AdminUserRead) {
  const client = queryClient()
  render(
    <QueryClientProvider client={client}>
      <UsersTable
        users={[target]}
        emptyMessage="empty"
        currentUserId={999}
        onReset={vi.fn()}
        onChangeRole={vi.fn()}
        onEditPermissions={vi.fn()}
        onSetDefaultManager={vi.fn()}
        onDisable={vi.fn()}
        onUnlock={vi.fn()}
      />
    </QueryClientProvider>,
  )
  return client
}

function queryClient(): QueryClient {
  return new QueryClient({
    queryCache: createQueryCache(),
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
}

function renderPage(path = '/', client = queryClient()) {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <AccessRequestsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  vi.clearAllMocks()
  permissionState.canManageUsers = true
  permissionState.mobile = false
  vi.spyOn(api, 'listApprovers').mockResolvedValue([
    { id: 42, name: 'Reporter himself', name_ar: 'المُبلّغ نفسه', is_default: false, is_branch_manager: false },
    { id: 7, name: 'Approving Manager', name_ar: 'المدير المعتمد', is_default: false, is_branch_manager: false },
  ])
  vi.spyOn(api, 'listManagers').mockResolvedValue([
    { id: 1, user_id: 7, name_en: 'Approving Manager', name_ar: null, title: null, active: true, has_signature: false, is_branch_manager: false },
    { id: 2, user_id: 42, name_en: 'Reporter himself', name_ar: null, title: null, active: true, has_signature: false, is_branch_manager: false },
  ])
  vi.spyOn(api, 'setLineManager').mockResolvedValue(user({ role: 'fleet_reporter', line_manager_user_id: 7 }))
  vi.spyOn(api, 'listAuthUsers').mockResolvedValue([])
  vi.spyOn(api, 'listTemplates').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'getRolePermissions').mockImplementation(async (role) => ({
    role, role_defaults: ROLE_DEFAULTS, ceiling: role === 'fleet_reporter' ? ROLE_DEFAULTS : null,
  }))
  vi.spyOn(api, 'listCapabilities').mockResolvedValue(
    [...ROLE_DEFAULTS, 'books.create', 'books.secret'].map((id) => ({
      id, domain: 'test', label_en: `cap ${id}`, label_ar: null, description_en: '', description_ar: null,
      sensitive: false, requestable: true, default_roles: ['admin'],
    })),
  )
  await i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

it('retries failed history without claiming there was no activity', async () => {
  vi.spyOn(api, 'listAuthAudit').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([])
  renderPage()
  await userEvent.click(screen.getByRole('tab', { name: i18n.t('access.tabs.history') }))
  const retry = await screen.findByRole('button', { name: i18n.t('common.retry') })
  expect(screen.queryByText(i18n.t('access.history.empty'))).toBeNull()
  await userEvent.click(retry)
  expect(await screen.findByText(i18n.t('access.history.empty'))).toBeVisible()
})

it('reveals the last tab on an Arabic permission-request deep link', async () => {
  await i18n.changeLanguage('ar')
  vi.spyOn(api, 'listPermissionRequests').mockResolvedValue([])
  const reveal = vi.spyOn(Element.prototype, 'scrollIntoView')
  renderPage('/access-requests?tab=permission-requests')
  const selected = screen.getByRole('tab', { selected: true })
  expect(selected).toHaveTextContent(i18n.t('access.permReq.tab'))
  expect(reveal.mock.contexts).toContain(selected)
  expect(await screen.findByText(i18n.t('access.permReq.empty'))).toBeVisible()
})

it('reveals the mobile Arabic permissions tab without scrolling the page', async () => {
  permissionState.mobile = true
  await i18n.changeLanguage('ar')
  vi.spyOn(api, 'listPermissionRequests').mockResolvedValue([])
  const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView')
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.getAttribute('role') === 'tablist') return new DOMRect(0, 540, 288, 44)
    if (this.getAttribute('aria-selected') === 'true') {
      return new DOMRect(-36 - this.parentElement!.scrollLeft, 540, 100, 44)
    }
    return new DOMRect()
  })

  renderPage('/access-requests?tab=permission-requests')
  expect(screen.getByRole('tab', { name: 'الصلاحيات', selected: true })).toBeVisible()
  expect(screen.getByRole('tablist').scrollLeft).toBe(-36)
  expect(scrollIntoView).not.toHaveBeenCalled()
  expect(await screen.findByText(i18n.t('access.permReq.empty'))).toBeVisible()
})

it.each(['locked', 'disabled'] as const)('explains the %s account outcome before replacing a setup password', async (status) => {
  const target = user({ status, password_change_required: true })
  vi.mocked(api.listAuthUsers).mockResolvedValue([target])
  vi.spyOn(api, 'resetAuthPassword').mockResolvedValue(user())
  renderPage()
  await userEvent.click(screen.getByRole('tab', { name: /Blocked accounts/ }))
  await userEvent.click(await screen.findByRole('button', { name: 'Row actions' }))
  await userEvent.click(screen.getByRole('menuitem', { name: i18n.t('access.active.reset') }))
  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveTextContent(target.email)
  expect(dialog).toHaveTextContent(i18n.t(status === 'locked' ? 'access.resetModal.unlock' : 'access.resetModal.disabled'))
  await userEvent.type(within(dialog).getByLabelText(i18n.t('access.resetModal.label')), 'example-pass')
  await userEvent.click(within(dialog).getByRole('button', { name: i18n.t('access.resetModal.confirm') }))
  await waitFor(() => expect(api.resetAuthPassword).toHaveBeenCalledWith(target.id, 'example-pass'))
})

describe('UsersTable permission-editor eligibility', () => {
  it('shows Edit permissions for an active non-admin user', async () => {
    renderRow(user())
    await userEvent.click(screen.getByRole('button', { name: 'Row actions' }))
    expect(screen.getByText('Edit permissions')).toBeVisible()
  })

  it.each([
    user({ id: 1, role: 'admin', display_name: 'Admin User' }),
    user({ id: 2, status: 'locked', display_name: 'Suspended User' }),
  ])('hides Edit permissions for $display_name', async (target) => {
    renderRow(target)
    await userEvent.click(screen.getByRole('button', { name: 'Row actions' }))
    expect(screen.queryByText('Edit permissions')).not.toBeInTheDocument()
  })
})

describe('Fleet reporter line manager', () => {
  it.each([
    ['en', 'Line manager', 'Not set', 'Approving Manager'],
    ['ar', 'المدير المباشر', 'غير محدد', 'المدير المعتمد'],
  ])('sets the manager in %s and refreshes the users list', async (locale, label, notSet, manager) => {
    await i18n.changeLanguage(locale)
    const client = renderRow(user({ role: 'fleet_reporter' }))
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const picker = await screen.findByRole('combobox', { name: label })
    expect(picker).toHaveTextContent(notSet)
    await userEvent.click(picker)
    expect(screen.queryByRole('option', { name: /Reporter himself|المُبلّغ نفسه/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('option', { name: manager }))
    await waitFor(() => expect(api.setLineManager).toHaveBeenCalledWith(42, 7))
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['auth-users'] }))
  })

  it('excludes approvers without an active linked Manager row and signers without approval capability', async () => {
    vi.mocked(api.listApprovers).mockResolvedValue([
      { id: 7, name: 'Approving Manager', is_default: false, is_branch_manager: false },
      { id: 8, name: 'No Manager row', is_default: false, is_branch_manager: false },
      { id: 9, name: 'Inactive Manager row', is_default: false, is_branch_manager: false },
    ])
    vi.mocked(api.listManagers).mockResolvedValue([
      { id: 1, user_id: 7, name_en: 'Approving Manager', name_ar: null, title: null, active: true, has_signature: false, is_branch_manager: false },
      { id: 2, user_id: 9, name_en: 'Inactive Manager row', name_ar: null, title: null, active: false, has_signature: false, is_branch_manager: false },
      { id: 3, user_id: 10, name_en: 'Signer without approval', name_ar: null, title: null, active: true, has_signature: false, is_branch_manager: false },
    ])
    renderRow(user({ role: 'fleet_reporter' }))
    await userEvent.click(await screen.findByRole('combobox', { name: 'Line manager' }))
    expect(screen.getByRole('option', { name: 'Approving Manager' })).toBeVisible()
    expect(screen.queryByRole('option', { name: 'No Manager row' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Inactive Manager row' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Signer without approval' })).not.toBeInTheDocument()
  })

  it('does not offer unfiltered approvers when the Manager lookup fails', async () => {
    vi.mocked(api.listManagers).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
    renderRow(user({ role: 'fleet_reporter', line_manager_user_id: 7 }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.queryByRole('combobox', { name: 'Line manager' })).not.toBeInTheDocument()
  })

  it('shows the assigned manager and allows clearing it', async () => {
    renderRow(user({ role: 'fleet_reporter', line_manager_user_id: 7 }))
    const picker = await screen.findByRole('combobox', { name: 'Line manager' })
    expect(picker).toHaveTextContent('Approving Manager')
    await userEvent.click(picker)
    await userEvent.click(screen.getByRole('option', { name: 'Not set' }))
    await waitFor(() => expect(api.setLineManager).toHaveBeenCalledWith(42, null))
  })

  it.each(['operator', 'manager', 'admin', 'inmate_reporter'] as const)(
    'hides the picker for %s accounts',
    (role) => {
      renderRow(user({ role }))
      expect(screen.queryByRole('combobox', { name: 'Line manager' })).not.toBeInTheDocument()
      expect(screen.queryByText('Line manager')).not.toBeInTheDocument()
      expect(api.listApprovers).not.toHaveBeenCalled()
      expect(api.listManagers).not.toHaveBeenCalled()
    },
  )

  it('hides the feature without users.manage', () => {
    permissionState.canManageUsers = false
    renderRow(user({ role: 'fleet_reporter' }))
    expect(screen.queryByText('Line manager')).not.toBeInTheDocument()
    expect(api.listApprovers).not.toHaveBeenCalled()
    expect(api.listManagers).not.toHaveBeenCalled()
  })

  it('shows the current assignment as text, never a disabled picker, if candidates are forbidden', async () => {
    vi.mocked(api.listApprovers).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'Forbidden'))
    renderRow(user({ role: 'fleet_reporter', line_manager_user_id: 7 }))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByText('#7')).toBeVisible()
    expect(screen.queryByRole('combobox', { name: 'Line manager' })).not.toBeInTheDocument()
  })

  it('reports an ineligible manager using the API error message', async () => {
    vi.mocked(api.setLineManager).mockRejectedValue(
      new ApiError(422, 'LINE_MANAGER_NOT_ELIGIBLE', 'Ineligible'),
    )
    renderRow(user({ role: 'fleet_reporter' }))
    await userEvent.click(await screen.findByRole('combobox', { name: 'Line manager' }))
    await userEvent.click(screen.getByRole('option', { name: 'Approving Manager' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(i18n.t('errors.fleet.lineManagerNotEligible')))
  })
})

describe('Fleet reporter role choices', () => {
  it.each(['en', 'ar'])('offers the fleet role when creating an account in %s', async (locale) => {
    await i18n.changeLanguage(locale)
    renderPage()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('access.create.title') }))
    expect(screen.getByRole('radio', { name: new RegExp(i18n.t('access.roleName.fleet_reporter')) })).toBeVisible()
  })

  it('offers the fleet role when approving a request', async () => {
    vi.mocked(api.listAuthUsers).mockResolvedValue([user({ status: 'pending' })])
    renderPage()
    await screen.findByText('Test User')
    await userEvent.click(screen.getAllByRole('button', { name: 'Show details' })[0])
    expect(screen.getByRole('radio', { name: /Fleet reporter/ })).toBeVisible()
  })

  it('reveals the line-manager picker after changing an account to fleet reporter', async () => {
    const operator = user()
    const reporter = user({ role: 'fleet_reporter' })
    vi.mocked(api.listAuthUsers).mockResolvedValue([operator])
    vi.spyOn(api, 'setAuthUserRole').mockImplementation(async () => {
      vi.mocked(api.listAuthUsers).mockResolvedValue([reporter])
      return reporter
    })
    renderPage()
    await userEvent.click(screen.getByRole('tab', { name: /Active/ }))
    await screen.findByText('Test User')
    await userEvent.click(screen.getByRole('button', { name: 'Row actions' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Change role' }))
    await userEvent.click(screen.getByRole('radio', { name: /Fleet reporter/ }))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('access.roleModal.confirm') }))
    await waitFor(() => expect(api.setAuthUserRole).toHaveBeenCalledWith(42, 'fleet_reporter'))
    expect(await screen.findByRole('combobox', { name: 'Line manager' })).toHaveTextContent('Not set')
  })
})

it('closes a dialog about a person for good once the accounts are refused', async () => {
  vi.mocked(api.listAuthUsers).mockResolvedValue([user({ status: 'pending' })])
  const client = queryClient()
  renderPage('/', client)
  await userEvent.click((await screen.findAllByRole('button', { name: i18n.t('access.pending.reject') }))[0]!)
  expect(await screen.findByRole('dialog')).toBeVisible()
  vi.mocked(api.listAuthUsers).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'x'))
  await act(() => client.invalidateQueries({ queryKey: ['auth-users'] }))
  expect(await screen.findByText(i18n.t('access.notAuthorized'))).toBeVisible()
  vi.mocked(api.listAuthUsers).mockResolvedValue([user({ status: 'pending' })])
  await act(() => client.invalidateQueries({ queryKey: ['auth-users'] }))
  expect(await screen.findByText('Test User')).toBeVisible()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

describe('Access chosen with the account', () => {
  async function startCreating(client = queryClient()): Promise<void> {
    vi.spyOn(api, 'createAuthUser').mockResolvedValue({ user: user(), temporary_password: 'temp-pass' })
    renderPage('/', client)
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }))
    await userEvent.type(screen.getByRole('textbox', { name: i18n.t('auth.email') }), 'new@example.com')
    await userEvent.click(screen.getByRole('checkbox', { name: 'No employee link' }))
  }
  const submit = async (): Promise<void> => {
    const button = screen.getAllByRole('button', { name: 'Create account' }).at(-1)!
    await waitFor(() => expect(button).toBeEnabled())
    await userEvent.click(button)
    await waitFor(() => expect(api.createAuthUser).toHaveBeenCalled())
  }
  const sent = () => Object.fromEntries(
    vi.mocked(api.createAuthUser).mock.calls[0]![0].permissions.map((item) => [item.capability, item.effect]),
  )

  it('creates a Books Ledger and General Book account without Records or Email', async () => {
    await startCreating()
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Start from' }), 'Books Ledger and General Book only')
    const write = await screen.findByRole('group', { name: 'General Book categories this person can write' })
    await userEvent.click(within(write).getByRole('checkbox', { name: '12/1 cap books.category.12/1' }))
    await submit()
    expect(sent()).toEqual({
      'books.create': 'grant',
      'books.view': 'deny',
      'ledger.view': 'deny',
      'employees.view': 'deny',
      'books.writecategory.12/1': 'deny',
    })
  })

  it('copies another person without temporary access or Secret clearance', async () => {
    vi.mocked(api.listAuthUsers).mockResolvedValue([user()])
    vi.spyOn(api, 'getUserPermissions').mockResolvedValue({
      user_id: 42, role: 'operator', is_admin: false, role_defaults: ROLE_DEFAULTS, overrides: {}, ceiling: null,
      effective: ['books.ledger', 'documents.generate', 'books.create', 'books.secret', 'employees.view'],
      temporary: ['employees.view'],
    })
    await startCreating()
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Start from' }), 'Test User')
    await submit()
    const permissions = sent()
    expect(permissions['books.create']).toBe('grant')
    expect(permissions['employees.view']).toBe('deny')
    expect(permissions).not.toHaveProperty('books.secret')
  })

  it('limits a new person to the staff of their own duty location in one step', async () => {
    const own = { site: 'al_wathba_2', duty_unit: 'الدوام الرسمي', duty_post: 'إرساليات' } as const
    vi.spyOn(api, 'listPlacesOfWork').mockResolvedValue([
      { ...own, employee_ids: ['G7', 'G8'] },
      { site: 'al_wathba_1', duty_unit: 'السرية الأولى', duty_post: 'ليوان', employee_ids: ['G9'] },
    ])
    await startCreating()
    await userEvent.click(screen.getByRole('button', { name: 'pick G7' }))
    await userEvent.click(await screen.findByRole('radio', { name: 'Only employees from chosen places of work' }))
    await userEvent.click(await screen.findByRole('button', { name: /Add their own place:.*إرساليات/ }))
    expect(screen.getByText('2 employees will be listed')).toBeVisible()
    await submit()
    expect(vi.mocked(api.createAuthUser).mock.calls[0]![0]).toMatchObject({ employee_id: 'G7', employee_places: [own] })
  })

  it('copies the places of the person it starts from', async () => {
    const places = [{ site: 'al_wathba_1', duty_unit: null, duty_post: null }] as const
    vi.mocked(api.listAuthUsers).mockResolvedValue([user({ employee_places: [...places] })])
    vi.spyOn(api, 'listPlacesOfWork').mockResolvedValue([])
    vi.spyOn(api, 'getUserPermissions').mockResolvedValue({
      user_id: 42, role: 'operator', is_admin: false, role_defaults: ROLE_DEFAULTS, overrides: {}, ceiling: null,
      effective: ROLE_DEFAULTS, temporary: [],
    })
    await startCreating()
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Start from' }), 'Test User')
    expect(await screen.findByRole('radio', { name: 'Only employees from chosen places of work' })).toBeChecked()
    await submit()
    expect(vi.mocked(api.createAuthUser).mock.calls[0]![0].employee_places).toEqual(places)
  })

  it('searches permissions with Enter without creating the account', async () => {
    await startCreating()
    await userEvent.type(await screen.findByRole('searchbox', { name: 'Search permissions…' }), 'email{Enter}')
    expect(api.createAuthUser).not.toHaveBeenCalled()
  })

  it('does not create an account before its access is known', async () => {
    vi.mocked(api.getRolePermissions).mockRejectedValue(new Error('offline'))
    await startCreating()
    expect(await screen.findByText("Couldn't load permissions.")).toBeVisible()
    expect(screen.getAllByRole('button', { name: 'Create account' }).at(-1)).toBeDisabled()
  })

  it.each(['auth-users', 'role-permissions', 'capability-catalog'])('keeps the choices on a request through an outage of %s', async (key) => {
    vi.mocked(api.listAuthUsers).mockResolvedValue([user({ status: 'pending' })])
    vi.spyOn(api, 'listPlacesOfWork').mockResolvedValue([])
    const client = queryClient()
    renderPage('/', client)
    await screen.findByText('Test User')
    await userEvent.click(screen.getAllByRole('button', { name: 'Show details' })[0]!)
    await userEvent.click(screen.getByRole('checkbox', { name: 'No employee link' }))
    const limited = await screen.findByRole('radio', { name: 'Only employees from chosen places of work' })
    await userEvent.click(limited)
    for (const read of [api.listAuthUsers, api.getRolePermissions, api.listCapabilities]) {
      vi.mocked(read).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'x'))
    }
    await act(() => client.invalidateQueries({ queryKey: [key] }))
    expect(await screen.findByText("Couldn't refresh. Showing the last loaded data.")).toBeVisible()
    expect(limited).toBeInTheDocument()
    expect(limited).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'No employee link' })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled()
  })

  it.each([
    ['role-permissions', () => vi.mocked(api.getRolePermissions)],
    ['capability-catalog', () => vi.mocked(api.listCapabilities)],
    ['user-permissions', () => vi.mocked(api.getUserPermissions)],
    ['employee-places', () => vi.mocked(api.listPlacesOfWork)],
  ] as const)('starts a new account over once %s is refused', async (key, read) => {
    const limit = { site: 'al_wathba_1', duty_unit: null, duty_post: null } as const
    vi.mocked(api.listAuthUsers).mockResolvedValue([user({ employee_places: [limit] })])
    vi.spyOn(api, 'listPlacesOfWork').mockResolvedValue([{ ...limit, employee_ids: ['G9'] }])
    vi.spyOn(api, 'getUserPermissions').mockResolvedValue({
      user_id: 42, role: 'operator', is_admin: false, role_defaults: ROLE_DEFAULTS, overrides: {}, ceiling: null,
      effective: ROLE_DEFAULTS, temporary: [],
    })
    const client = queryClient()
    await startCreating(client)
    const start = () => screen.findByRole('combobox', { name: 'Start from' })
    await userEvent.selectOptions(await start(), 'Test User')
    await userEvent.click(within(await screen.findByRole('region', { name: 'Email tab' })).getByRole('switch'))
    await screen.findByRole('checkbox', { name: /Wathba 1/ })
    const good = read().getMockImplementation()!
    read().mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'x'))
    await act(() => client.invalidateQueries({ queryKey: [key] }))
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: /Wathba 1/ })).not.toBeInTheDocument())
    read().mockImplementation(good as never)
    await act(() => client.invalidateQueries({ queryKey: [key] }))

    // Not the copied person without their limit: the plain role, as at first.
    expect(await start()).toHaveValue('role')
    expect(await screen.findByRole('radio', { name: 'All employees' })).toBeChecked()
    await submit()
    expect(vi.mocked(api.createAuthUser).mock.calls[0]![0]).toMatchObject({ permissions: [], employee_places: null })
  })

  it('approves a request with the chosen access', async () => {
    vi.mocked(api.listAuthUsers).mockResolvedValue([user({ status: 'pending' })])
    vi.spyOn(api, 'approveAuthUser').mockResolvedValue(user())
    renderPage()
    await screen.findByText('Test User')
    await userEvent.click(screen.getAllByRole('button', { name: 'Show details' })[0]!)
    await userEvent.click(screen.getByRole('checkbox', { name: 'No employee link' }))
    await userEvent.click(within(await screen.findByRole('region', { name: 'Email tab' })).getByRole('switch'))
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(api.approveAuthUser).toHaveBeenCalledWith(42, {
      role: 'operator',
      employee_id: null,
      permissions: [{ capability: 'ledger.view', effect: 'deny' }],
      employee_places: null,
    }))
  })
})
