import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AdminUserRead, EmployeeLookupItem, WorkforceScopeWrite } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { useDrafts } from './useDrafts'
import { WorkforceScopeSection, type ScopeDraft } from './WorkforceScopeSection'
import { toast } from '@/lib/toast'

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const fetchMock = vi.fn<typeof fetch>()
const scopesUrl = '/api/v1/workforce/access/users/42/scopes'

function jsonResponse(body: unknown, etag?: string): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...(etag ? { ETag: etag } : {}) },
  })
}
const target: AdminUserRead = {
  id: 42,
  email: 'scope@example.com',
  employee_id: 'G100',
  display_name: 'Scope manager',
  name_en: 'Scope manager',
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

const roster: EmployeeLookupItem[] = [
  { id: 'G100', name_en: 'Omar Ali', name_ar: null, department: 'Operations', duty_unit: 'First unit', duty_post: 'Main gate', status: 'Active' },
  { id: 'G200', name_en: 'Saeed Ahmed', name_ar: null, department: 'Administration', duty_unit: 'Second unit', duty_post: 'Reception', status: 'Active' },
]

function mockScopes(initialScopes: WorkforceScopeWrite[] = [], locations = roster) {
  let body: unknown = { scopes: initialScopes }
  let etag = '"scope-1"'
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).startsWith('/api/v1/employees/lookup')) {
      const params = new URLSearchParams(String(url).split('?')[1])
      const offset = Number(params.get('offset') ?? 0)
      return jsonResponse({ items: locations.slice(offset, offset + 500), total: locations.length, limit: 500, offset })
    }
    if (init?.method === 'PUT') {
      body = JSON.parse(String(init.body))
      etag = '"scope-2"'
    }
    return jsonResponse(body, etag)
  })
}

function renderSection(capabilities = ['workforce.people.view'], user = target) {
  const client = new QueryClient({
    queryCache: createQueryCache(),
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  function Section(): React.JSX.Element {
    return <WorkforceScopeSection user={user} effective={new Set(capabilities)} draft={useDrafts<ScopeDraft>().of(user.id)} />
  }
  render(
    <QueryClientProvider client={client}>
      <Section />
    </QueryClientProvider>,
  )
  return client
}

beforeEach(async () => {
  vi.clearAllMocks()
  fetchMock.mockReset()
  mockScopes()
  vi.stubGlobal('fetch', fetchMock)
  await i18n.changeLanguage('en')
})
afterEach(() => vi.unstubAllGlobals())

describe('Attendance scope', () => {
  it('does not load scopes for an attendance reviewer without workforce read or cover management', () => {
    renderSection(['workforce.attendance.review'])
    expect(screen.queryByRole('heading', { name: 'Attendance and absence scope' })).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is shown for a non-admin edited user with workforce.people.view', () => {
    renderSection()
    expect(screen.getByRole('heading', { name: 'Attendance and absence scope' })).toBeInTheDocument()
    expect(screen.getByText('The user always sees their own record. With no entries, only their own record is visible.')).toBeInTheDocument()
  })

  it.each(['leaves.view', 'leaves.edit'])('is shown for a user whose only use of a scope is %s', async (capability) => {
    renderSection([capability])
    expect(screen.getByRole('heading', { name: 'Attendance and absence scope' })).toBeInTheDocument()
    expect(await screen.findByText('Self only')).toBeInTheDocument()
  })

  it('lets an administrator set home-post scope for a cover-only supervisor', async () => {
    renderSection(['workforce.duty_cover.manage'])
    expect(screen.getByRole('heading', { name: 'Duty cover scope' })).toBeInTheDocument()
    expect(await screen.findByText('No home posts assigned')).toBeInTheDocument()
    expect(screen.queryByText('Self only')).not.toBeInTheDocument()
  })

  it('keeps both scope explanations when people view and cover management are granted', async () => {
    renderSection(['workforce.people.view', 'workforce.duty_cover.manage'])
    expect(screen.getByRole('heading', { name: i18n.t('access.permissions.scope.title') })).toBeInTheDocument()
    expect(screen.getByText(i18n.t('access.permissions.scope.selfHint'))).toBeInTheDocument()
    expect(screen.getByText(i18n.t('access.permissions.scope.coverHint'))).toBeInTheDocument()
    expect(
      await screen.findByRole('radio', { name: i18n.t('access.permissions.scope.selected') }),
    ).toBeInTheDocument()
  })

  it('is absent for admin targets with implicit organization scope', () => {
    renderSection(['workforce.people.view'], { ...target, role: 'admin' })
    expect(screen.queryByRole('heading', { name: 'Attendance and absence scope' })).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('saves whole-organization scope with the ETag loaded from GET', async () => {
    const scopes = [{ scope_kind: 'organization', department: null, duty_unit: null, duty_post: null }]
    let saved = false
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).startsWith('/api/v1/employees/lookup')) {
        return jsonResponse({ items: [], total: 0, limit: 500, offset: 0 })
      }
      if (init?.method === 'PUT') saved = true
      return jsonResponse({
        scopes: saved ? scopes : [{ scope_kind: 'department', department: 'Operations', duty_unit: null, duty_post: null }],
      }, saved ? '"scope-2"' : '"scope-1"')
    })
    const user = userEvent.setup()
    renderSection()
    await user.click(await screen.findByRole('radio', { name: 'Whole organization' }))
    await user.click(screen.getByRole('button', { name: 'Save scope' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      scopesUrl,
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({ 'If-Match': '"scope-1"' }),
        body: JSON.stringify({ scopes }),
      }),
    ))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled())
    expect(toast.success).toHaveBeenCalled()
  })

  it('adds a department once and saves only its department hierarchy with If-Match', async () => {
    const user = userEvent.setup()
    renderSection()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Scope type' }), 'department')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Department' }), 'Operations')
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    expect(screen.getByRole('button', { name: 'Add scope' })).toBeDisabled()
    expect(screen.getByText('This scope is already included.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save scope' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      scopesUrl,
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({ 'If-Match': '"scope-1"' }),
        body: JSON.stringify({
          scopes: [{ scope_kind: 'department', department: 'Operations', duty_unit: null, duty_post: null }],
        }),
      }),
    ))
  })

  it.each([
    { kind: 'duty_unit', withDepartment: false },
    { kind: 'duty_unit', withDepartment: true },
    { kind: 'duty_post', withDepartment: false },
    { kind: 'duty_post', withDepartment: true },
  ])('saves $kind with optional department=$withDepartment and its required parent levels', async ({ kind, withDepartment }) => {
    const existing: WorkforceScopeWrite = { scope_kind: 'department', department: 'Administration', duty_unit: null, duty_post: null }
    mockScopes([existing])
    const user = userEvent.setup()
    renderSection()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Scope type' }), kind)
    if (withDepartment) {
      await user.selectOptions(screen.getByRole('combobox', { name: 'Department (optional)' }), 'Operations')
    }
    await user.selectOptions(screen.getByRole('combobox', { name: 'Duty unit' }), 'First unit')
    expect(screen.getByRole('option', { name: 'الدوام الرسمي' })).toBeInTheDocument()
    if (kind === 'duty_post') {
      expect(screen.getByRole('button', { name: 'Add scope' })).toBeDisabled()
      expect(screen.queryByRole('option', { name: 'Reception' })).not.toBeInTheDocument()
      await user.selectOptions(screen.getByRole('combobox', { name: 'Duty post' }), 'Main gate')
    }
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    await user.click(screen.getByRole('button', { name: 'Save scope' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(scopesUrl, expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ scopes: [existing, {
        scope_kind: kind,
        department: withDepartment ? 'Operations' : null,
        duty_unit: 'First unit',
        duty_post: kind === 'duty_post' ? 'Main gate' : null,
      }] }),
    })))
  })

  it('removes the final scope and saves self-only access as an empty list', async () => {
    mockScopes([{ scope_kind: 'department', department: 'Operations', duty_unit: null, duty_post: null }])
    const user = userEvent.setup()
    renderSection()
    await user.click(await screen.findByRole('button', { name: 'Remove Department · Operations' }))
    expect(screen.getByText('Self only')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Save scope' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(scopesUrl, expect.objectContaining({
      method: 'PUT', body: '{"scopes":[]}',
    })))
  })

  it('loads every lookup page so later departments, units and posts remain selectable', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => ({ ...roster[0], id: `G${index + 1000}` }))
    mockScopes([], [...firstPage, roster[1]])
    const user = userEvent.setup()
    renderSection()
    const type = await screen.findByRole('combobox', { name: 'Scope type' })
    expect(screen.getByRole('option', { name: 'Administration' })).toBeInTheDocument()
    await user.selectOptions(type, 'duty_post')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Duty unit' }), 'Second unit')
    expect(screen.getByRole('option', { name: 'Reception' })).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/employees/lookup?limit=500&offset=500',
      expect.objectContaining({ method: 'GET' }),
    )
  })

  it.each([
    { status: 409, code: 'WORKFORCE_VERSION_CONFLICT' },
    { status: 412, code: 'PRECONDITION_FAILED' },
  ])('preserves unsaved additions after a $status conflict and uses the refreshed ETag only on explicit save', async ({ status, code }) => {
    let body: unknown = { scopes: [] }
    let revision = 1
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).startsWith('/api/v1/employees/lookup')) {
        return jsonResponse({ items: roster, total: roster.length, limit: 500, offset: 0 })
      }
      if (init?.method === 'PUT') {
        if (revision === 1) {
          revision = 2
          body = { scopes: [{ scope_kind: 'department', department: 'Administration', duty_unit: null, duty_post: null }] }
          return new Response(JSON.stringify({ error: { code, message: 'Scope changed.', details: {} } }), { status })
        }
        body = JSON.parse(String(init.body))
        revision = 3
      }
      return jsonResponse(body, `"scope-${revision}"`)
    })
    const user = userEvent.setup()
    renderSection()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Department' }), 'Operations')
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Scope type' }), 'duty_unit')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Duty unit' }), 'First unit')
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    await user.click(screen.getByRole('button', { name: 'Save scope' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save scope' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Remove Department · Operations' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Duty unit · Operations · First unit' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeVisible()
    expect(screen.getByRole('list', { name: 'Latest saved scope' })).toHaveTextContent('Department · Administration')
    expect(screen.queryByRole('button', { name: 'Remove Department · Administration' })).not.toBeInTheDocument()
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Save scope' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(scopesUrl, expect.objectContaining({
      method: 'PUT',
      headers: expect.objectContaining({ 'If-Match': '"scope-2"' }),
      body: JSON.stringify({ scopes: [
        { scope_kind: 'department', department: 'Operations', duty_unit: null, duty_post: null },
        { scope_kind: 'duty_unit', department: 'Operations', duty_unit: 'First unit', duty_post: null },
      ] }),
    })))
  })

  it('preserves unsaved additions when conflict refresh fails, then allows retry and explicit discard', async () => {
    let conflicted = false
    let refreshFailed = false
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).startsWith('/api/v1/employees/lookup')) {
        return jsonResponse({ items: roster, total: roster.length, limit: 500, offset: 0 })
      }
      if (init?.method === 'PUT') {
        conflicted = true
        return new Response(JSON.stringify({ error: { code: 'WORKFORCE_VERSION_CONFLICT', message: 'Scope changed.', details: {} } }), { status: 409 })
      }
      if (conflicted && !refreshFailed) {
        refreshFailed = true
        return new Response(JSON.stringify({ error: { code: 'SERVER_ERROR', message: 'Unavailable.', details: {} } }), { status: 500 })
      }
      return jsonResponse({
        scopes: conflicted ? [{ scope_kind: 'organization', department: null, duty_unit: null, duty_post: null }] : [],
      }, conflicted ? '"scope-2"' : '"scope-1"')
    })
    const user = userEvent.setup()
    renderSection()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Department' }), 'Operations')
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Scope type' }), 'duty_unit')
    await user.selectOptions(screen.getByRole('combobox', { name: 'Duty unit' }), 'First unit')
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    await user.click(screen.getByRole('button', { name: 'Save scope' }))

    await waitFor(() => expect(refreshFailed).toBe(true))
    expect(screen.getByRole('button', { name: 'Remove Department · Operations' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Duty unit · Operations · First unit' })).toBeInTheDocument()
    expect(screen.getAllByRole('alert').at(-1)).toHaveTextContent('The latest saved scope could not be loaded. Your unsaved selections are kept. Retry loading before saving or discarding.')
    expect(screen.queryByRole('list', { name: 'Latest saved scope' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('list', { name: 'Latest saved scope' })).toHaveTextContent('Whole organization')
    expect(screen.getByRole('button', { name: 'Remove Department · Operations' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Duty unit · Operations · First unit' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Discard unsaved changes' }))
    expect(screen.getByRole('radio', { name: 'Whole organization' })).toBeChecked()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save scope' })).toBeDisabled()
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1)
  })

  it('keeps unsaved additions through an outage and removes the editor once access is refused', async () => {
    const user = userEvent.setup()
    const client = renderSection()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Department' }), 'Operations')
    await user.click(screen.getByRole('button', { name: 'Add scope' }))
    const refresh = (status: number) => {
      fetchMock.mockImplementation(async () => new Response(
        JSON.stringify({ error: { code: 'X', message: 'x', details: {} } }), { status },
      ))
      return act(() => client.invalidateQueries({ queryKey: ['user-workforce-scopes'] }))
    }
    const added = () => screen.queryByRole('button', { name: 'Remove Department · Operations' })

    await refresh(503)
    expect(await screen.findByText("Couldn't refresh. Showing the last loaded data.")).toBeVisible()
    expect(added()).toBeInTheDocument()

    await refresh(403)
    await waitFor(() => expect(added()).not.toBeInTheDocument())
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save scope' })).not.toBeInTheDocument()
    expect(screen.getByText(i18n.t('access.permissions.scope.loadError'))).toBeVisible()
    await refresh(503)
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()

    // Access again: the saved scope, not the dropped additions.
    mockScopes()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Self only')).toBeVisible()
    expect(added()).not.toBeInTheDocument()
  })
})