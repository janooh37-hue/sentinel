import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import i18n from 'i18next'
import { createMemoryRouter, Link, RouterProvider, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionUser } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import {
  DUTY_COVER_MANAGE_CAP,
  type DutyCover,
  type DutyCoverCreate,
  type DutyCoverEmployee,
  type DutyCoverLetter,
} from '@/lib/dutyCover'
import { toast } from '@/lib/toast'
import ar from '@/locales/ar.json'
import { TemporaryDutyServicePage } from './TemporaryDutyServicePage'
import { coverLetterDefaultsKey } from './transferDefaults'

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const API = '/api/v1/duty/covers'
const MANAGEABLE = `${API}/manageable`
const CAPABILITIES = '/api/v1/auth/me/capabilities'
const SERVICE = '/services/temporary-duty-cover'
const FORM_URL = `${SERVICE}?view=new`
const LETTER_CAPS = [
  DUTY_COVER_MANAGE_CAP,
  'documents.generate',
  'books.view',
  'books.service.General Book',
  'books.servicerecords.General Book',
  'books.category.12/1',
  'books.writecategory.12/1',
]
const SALEM: DutyCoverEmployee = {
  employee_id: 'G4107', name_en: 'Salem Saif', name_ar: 'سالم سيف',
  home_department: 'Patrols', home_unit: 'North Battalion', home_post: 'Gate 2',
}
const HAMAD: DutyCoverEmployee = {
  employee_id: 'G4825', name_en: 'Hamad Rashid', name_ar: 'حمد راشد',
  home_department: 'Patrols', home_unit: 'South Battalion', home_post: 'Gate 1',
}
const SESSION: SessionUser = {
  id: 7, email: 'manager@example.test', employee_id: 'G7001', name_en: null, name_ar: null, position: null,
  department: null, photo_url: null, role: 'operator', scoped_role: null, status: 'active',
  is_admin: false, is_manager: false, has_signature: false, idle_lock_seconds: 0, lock_layout: '',
}

function installApi(
  capabilities: string[] = [DUTY_COVER_MANAGE_CAP],
  options: { letterResult?: DutyCoverLetter | null } = {},
) {
  const assignments: DutyCoverCreate[] = []
  let createdCovers: DutyCover[] = []
  let hasScope = true
  let lookupAllowed = true
  let nextError: { code: string; details?: Record<string, string> } | undefined
  let waitBeforeSave: Promise<void> | undefined
  const fetchApi = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url, 'https://sentinel.test')
    if (path.pathname === CAPABILITIES) return Response.json(capabilities)
    if (path.pathname === '/api/v1/general-book/recipients') return Response.json([])
    if (path.pathname === '/api/v1/managers') return Response.json([{ id: 5, name_en: 'Active Manager', active: true }])
    if (path.pathname === '/api/v1/books/42') return Response.json({ approval_state: 'none', versions: [] })
    if (path.pathname === API && (!init?.method || init.method === 'GET')) {
      return Response.json(path.searchParams.get('state') === 'ended' ? [] : createdCovers)
    }
    if (path.pathname === MANAGEABLE) {
      const q = path.searchParams.get('q')?.toLowerCase()
      if (!hasScope) return Response.json([])
      if (!q) return Response.json([HAMAD])
      return Response.json([SALEM, HAMAD].filter((employee) => (
        [employee.name_en, employee.name_ar, employee.employee_id].some((value) => value?.toLowerCase().includes(q))
      )))
    }
    const chosen = [SALEM, HAMAD].find((employee) => path.pathname === `${MANAGEABLE}/${employee.employee_id}`)
    if (chosen) return hasScope && lookupAllowed ? Response.json(chosen) : new Response(null, { status: 404 })
    if (path.pathname === `${API}/crews`) return Response.json([
      { id: 17, code: 'B', name_en: 'Bravo', name_ar: 'الفريق ب' },
      { id: 18, code: 'C', name_en: null, name_ar: 'الفريق ج' },
    ])
    if (path.pathname === API && init?.method === 'POST') {
      const draft: DutyCoverCreate = JSON.parse(String(init.body))
      assignments.push(draft)
      await waitBeforeSave
      if (nextError) {
        const { code, details } = nextError
        nextError = undefined
        return Response.json({ error: { code, message: 'Rejected', details } }, { status: 422 })
      }
      const letter = draft.letter ? (options.letterResult ?? null) : null
      const covers: DutyCover[] = draft.items.map((item, index) => {
        const employee = [SALEM, HAMAD].find((row) => row.employee_id === item.employee_id)
        if (!employee) throw new Error(`No fixture employee ${item.employee_id}`)
        return {
          ...employee,
          id: 91 + index,
          mode: item.mode,
          whole_days: item.whole_days,
          starts_at: item.starts_at,
          ends_at: item.ends_at,
          requested_end_at: item.ends_at,
          to_department: draft.to_department ?? 'Patrols',
          to_unit: draft.to_unit,
          to_post: draft.to_post ?? null,
          crew_id: item.crew_id ?? null,
          crew_code: item.crew_id === 17 ? 'B' : item.crew_id === 18 ? 'C' : null,
          crew_name_en: item.crew_id === 17 ? 'Bravo' : null,
          crew_name_ar: item.crew_id === 17 ? 'الفريق ب' : item.crew_id === 18 ? 'الفريق ج' : null,
          in_home_scope: true,
          in_receiving_scope: false,
          can_manage: true,
          can_issue_letter: false,
          letter_book_id: letter?.book_id ?? null,
          letter_ref: letter?.ref ?? null,
          outcome: null,
          ended_at: null,
        }
      })
      createdCovers = [...createdCovers, ...covers]
      return Response.json({ covers, letter }, { status: 201 })
    }
    throw new Error(`Unexpected API request: ${init?.method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchApi)
  return {
    assignments, fetchApi,
    revokeScope: () => { hasScope = false },
    refuseLookup: () => { lookupAllowed = false },
    rejectNextAssignment: (code: string, details?: Record<string, string>) => { nextError = { code, details } },
    deferSaveUntil: (gate: Promise<void>) => { waitBeforeSave = gate },
  }
}

function show(initialEntry = FORM_URL) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter([{
    path: '*',
    element: <><TemporaryDutyServicePage /><LocationProbe /></>,
  }], { initialEntries: [initialEntry] })
  function tree(id: number) {
    const user = { ...SESSION, id }
    return (
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={{
          user, status: 'authed', login: async () => user, logout: async () => {}, refetch: async () => {}, setUser: async () => {},
        }}>
          <RouterProvider router={router} />
        </AuthContext.Provider>
      </QueryClientProvider>
    )
  }
  const view = render(tree(SESSION.id))
  return { client, router, changeUser: (id: number) => view.rerender(tree(id)) }
}

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return (
    <>
      <output data-testid="location">{location.pathname}{location.search}</output>
      <Link to="/services?group=leave" data-testid="in-app-destination">In-app destination</Link>
    </>
  )
}

function coverLabel(key: string, options?: Record<string, unknown>): string {
  return i18n.t(`dutyLocations.cover.${key}`, options)
}

function region(key: string): HTMLElement {
  return screen.getByRole('region', { name: coverLabel(key) })
}

function picker(): HTMLElement {
  return screen.getByRole('combobox', { name: coverLabel('addEmployee') })
}

function row(name: string): HTMLElement {
  const item = within(region('employees')).getByText(name).closest('li')
  if (!item) throw new Error(`No row for ${name}`)
  return item
}

async function addEmployee(user: UserEvent, search: string, employee: DutyCoverEmployee): Promise<void> {
  await user.click(picker())
  await user.type(picker(), search)
  await user.click(await screen.findByRole('option', { name: new RegExp(employee.employee_id) }))
  await within(region('employees')).findByText(employee.home_unit!)
}

function setDateOrTime(scope: HTMLElement, key: string, value: string): void {
  fireEvent.change(within(scope).getByLabelText(coverLabel(key)), { target: { value } })
}

function setManualPeriod(scope: HTMLElement, end: string): void {
  setDateOrTime(scope, 'startDate', '2026-12-08')
  setDateOrTime(scope, 'startTime', '13:15')
  setDateOrTime(scope, 'endDate', '2026-12-08')
  setDateOrTime(scope, 'endTime', end)
}

async function fillDirtyDraft(user: UserEvent): Promise<void> {
  await screen.findByRole('form')
  await addEmployee(user, 'Salem', SALEM)
  await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')
  const shared = region('sharedTiming')
  setDateOrTime(shared, 'firstDay', '2026-12-08')
  setDateOrTime(shared, 'lastDay', '2026-12-08')
}

const originalDirection = document.documentElement.dir
beforeEach(async () => {
  vi.clearAllMocks()
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-08T10:00:00Z'))
  i18n.addResourceBundle('ar', 'translation', ar, true, true)
  await i18n.changeLanguage('en')
})
afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  document.documentElement.dir = originalDirection
  await i18n.changeLanguage('en')
})

describe('temporary duty cover service', () => {
  it('lands on the management list, opens the form from Assign cover, and returns to the list on Cancel', async () => {
    installApi()
    const user = userEvent.setup()
    show(SERVICE)

    expect(screen.getByRole('heading', { level: 1, name: coverLabel('title') })).toBeVisible()
    expect(screen.getByRole('link', { name: i18n.t('application.serviceGroups.leave') })).toHaveAttribute('href', '/services?group=leave')
    const [assignBtn] = await screen.findAllByRole('button', { name: coverLabel('manage.assign') })
    await user.click(assignBtn!)

    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('manage.assign') })).toBeVisible()
    expect(screen.getByRole('form', { name: coverLabel('manage.assign') })).toBeVisible()
    await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('title') })).toBeVisible()
  })

  it('suggests the female staff unit by its name in the screen language', async () => {
    installApi()
    show()
    const unit = await screen.findByLabelText<HTMLInputElement>(coverLabel('receivingUnit'))
    expect([...unit.list!.options].find((option) => option.value === 'العنصر النسائي')).toHaveAttribute('label', 'Female Staff')
  })

  it('saves several employees once, navigates to Current tab with toast and row highlight', async () => {
    const api = installApi()
    let releaseSave!: () => void
    api.deferSaveUntil(new Promise<void>((resolve) => { releaseSave = resolve }))
    const user = userEvent.setup()
    show()

    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('manage.assign') })).toBeVisible()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: coverLabel('letterSection') })).not.toBeInTheDocument()
    await user.click(picker())
    expect(await screen.findByRole('option', { name: /G4825/ })).toBeVisible()
    expect(screen.queryByRole('option', { name: /G4107/ })).not.toBeInTheDocument()
    await user.type(picker(), SALEM.employee_id)
    await user.click(await screen.findByRole('option', { name: /Salem Saif.*G4107/ }))
    expect(await within(region('employees')).findByText('North Battalion')).toBeVisible()
    expect(picker()).toHaveValue('')

    // An employee already in the list is not offered again.
    await user.type(picker(), 'a')
    expect(await screen.findByRole('option', { name: /G4825/ })).toBeVisible()
    expect(screen.queryByRole('option', { name: /G4107/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: /G4825/ }))
    await within(region('employees')).findByText('South Battalion')

    const shared = region('sharedTiming')
    await user.click(within(shared).getByRole('radio', { name: coverLabel('replacement') }))
    expect(await within(shared).findByRole('option', { name: 'الفريق ج' })).toBeInTheDocument()
    expect(within(shared).queryByRole('checkbox', { name: coverLabel('wholeDays') })).not.toBeInTheDocument()
    setManualPeriod(shared, '19:45')
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')

    const hamad = row('Hamad Rashid')
    await user.click(within(hamad).getByRole('radio', { name: coverLabel('ownTime') }))
    await user.click(within(hamad).getByRole('radio', { name: coverLabel('partial') }))
    expect(within(hamad).getByRole('checkbox', { name: coverLabel('wholeDays') })).toBeChecked()
    setDateOrTime(hamad, 'firstDay', '2026-12-08')
    setDateOrTime(hamad, 'lastDay', '2026-12-09')
    await user.click(within(hamad).getByRole('button', { name: coverLabel('moveUp', { name: 'Hamad Rashid' }) }))
    await waitFor(() => expect(within(hamad).getByRole('button', { name: coverLabel('moveDown', { name: 'Hamad Rashid' }) })).toHaveFocus())
    expect(within(region('employees')).getAllByRole('listitem').map((item) => within(item).getAllByText(/Rashid|Saif/)[0]!.textContent))
      .toEqual(['Hamad Rashid', 'Salem Saif'])

    const form = screen.getByRole('form', { name: coverLabel('manage.assign') })
    fireEvent.submit(form)
    fireEvent.submit(form)
    await waitFor(() => expect(api.assignments).toHaveLength(1))
    expect(screen.getByRole('button', { name: i18n.t('common.loading') })).toBeDisabled()
    expect(screen.getByRole('button', { name: i18n.t('common.cancel') })).toBeDisabled()
    expect(screen.getByRole('button', { name: coverLabel('title') })).toBeDisabled()
    releaseSave()

    expect(await screen.findByRole('tab', { name: /Current/, selected: true })).toBeVisible()
    expect(toast.success).toHaveBeenCalledWith(coverLabel('createdCount', { count: 2 }))
    const highlightedRow = (await screen.findByRole('button', { name: 'Hamad Rashid, G4825' })).closest('li')
    expect(highlightedRow).toHaveAttribute('data-highlighted', 'true')
    expect(highlightedRow).toHaveClass('cover-row-highlight')
    expect(api.assignments).toEqual([{
      to_department: null, to_unit: 'Receiving Annex', to_post: null, letter: null,
      items: [
        {
          employee_id: HAMAD.employee_id, mode: 'partial', whole_days: true, crew_id: null,
          starts_at: '2026-12-08T00:00:00+04:00', ends_at: '2026-12-10T00:00:00+04:00',
        },
        {
          employee_id: SALEM.employee_id, mode: 'replacement', whole_days: false, crew_id: null,
          starts_at: '2026-12-08T13:15:00+04:00', ends_at: '2026-12-08T19:45:00+04:00',
        },
      ],
    }])
    const requests = api.fetchApi.mock.calls.map(([url]) => url)
    expect(requests).toContain(`${MANAGEABLE}/${SALEM.employee_id}`)
    expect(requests.filter((url) => url !== CAPABILITIES).every((url) => url.startsWith(API))).toBe(true)
  })

  it.each(['٤١٠٧', '۴۱۰۷'])('finds the employee by localized digits %s', async (number) => {
    installApi()
    const user = userEvent.setup()
    show()
    await screen.findByRole('form')
    await addEmployee(user, number, SALEM)
    expect(row('Salem Saif')).toBeVisible()
  })

  it.each([true, false])('waits for the second employee before assigning (eligible: %s)', async (eligible) => {
    const api = installApi()
    const user = userEvent.setup()
    show()
    await fillDirtyDraft(user)
    const serve = api.fetchApi.getMockImplementation()!
    let finish!: (response: Response) => void
    const lookup = new Promise<Response>((resolve) => { finish = resolve })
    api.fetchApi.mockImplementation((url, init) =>
      url.endsWith(`${MANAGEABLE}/${HAMAD.employee_id}`) ? lookup : serve(url, init))
    await user.click(picker())
    await user.type(picker(), HAMAD.employee_id)
    await user.click(await screen.findByRole('option', { name: /G4825/ }))
    await screen.findByText(coverLabel('checkingEmployee'))

    const form = screen.getByRole('form', { name: coverLabel('manage.assign') })
    await act(async () => { fireEvent.submit(form) })
    expect(api.assignments).toEqual([])
    expect(screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) })).toBeDisabled()
    expect(picker()).toBeDisabled()
    finish(eligible ? Response.json(HAMAD) : new Response(null, { status: 404 }))
    if (eligible) await within(region('employees')).findByText(HAMAD.home_unit!)
    else expect(await screen.findByRole('alert')).toHaveTextContent(coverLabel('errors.ineligible'))
    expect(api.assignments).toEqual([])
    const selected = eligible ? [SALEM.employee_id, HAMAD.employee_id] : [SALEM.employee_id]
    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: selected.length }) }))
    await waitFor(() => expect(api.assignments).toHaveLength(1))
    expect(api.assignments[0]?.items.map((item) => item.employee_id)).toEqual(selected)
  })

  it('does not list an employee whose eligibility cannot be confirmed', async () => {
    const api = installApi()
    api.refuseLookup()
    const user = userEvent.setup()
    show()
    await screen.findByRole('form')
    await user.click(picker())
    await user.click(await screen.findByRole('option', { name: /G4825/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent(coverLabel('errors.ineligible'))
    expect(within(region('employees')).queryAllByRole('listitem')).toHaveLength(0)
  })

  it('refreshes scoped results while the picker is open and stops after blur', async () => {
    const api = installApi()
    vi.useFakeTimers()
    try {
      show()
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      act(() => picker().focus())
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(screen.getByRole('option', { name: /G4825/ })).toBeVisible()

      api.revokeScope()
      await act(async () => { await vi.advanceTimersByTimeAsync(30_010) })
      expect(screen.queryByRole('option', { name: /G4825/ })).not.toBeInTheDocument()
      expect(screen.getByText(i18n.t('common.noResults'))).toBeVisible()

      act(() => picker().blur())
      const searchCount = api.fetchApi.mock.calls.filter(([url]) => url === MANAGEABLE).length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_010) })
      expect(api.fetchApi.mock.calls.filter(([url]) => url === MANAGEABLE)).toHaveLength(searchCount)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not reuse the previous account’s scoped employee data', async () => {
    const api = installApi()
    const user = userEvent.setup()
    const { changeUser } = show()
    await screen.findByRole('form')
    await addEmployee(user, 'Hamad', HAMAD)

    api.revokeScope()
    changeUser(8)
    expect(screen.queryByText('South Battalion')).not.toBeInTheDocument()
    await user.click(picker())
    expect(screen.queryByRole('option', { name: /G4825/ })).not.toBeInTheDocument()
    expect(await screen.findByText(i18n.t('common.noResults'))).toBeVisible()
  })

  it('requires an employee, a destination, a real window and both exact times before sending', async () => {
    const api = installApi()
    const user = userEvent.setup()
    show()
    const submit = await screen.findByRole('button', { name: coverLabel('create') })
    await user.click(submit)
    expect(await screen.findByText(coverLabel('receivingUnitRequired'))).toBeVisible()
    expect(screen.getByText(coverLabel('pickEmployee'))).toBeVisible()

    await addEmployee(user, 'Salem', SALEM)
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')
    const shared = region('sharedTiming')
    await user.click(within(shared).getByRole('checkbox', { name: coverLabel('wholeDays') }))
    setManualPeriod(shared, '13:15')
    const assign = screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) })
    await user.click(assign)
    expect(await within(shared).findByRole('alert')).toHaveTextContent(coverLabel('errors.window'))

    setDateOrTime(shared, 'startTime', '')
    setDateOrTime(shared, 'endTime', '')
    await user.click(assign)
    const start = within(shared).getByLabelText(coverLabel('startTime'))
    await waitFor(() => expect(start).toHaveFocus())
    expect(start).toHaveAccessibleDescription(coverLabel('errors.startTimeRequired'))
    expect(within(shared).getByLabelText(coverLabel('endTime'))).toHaveAccessibleDescription(coverLabel('errors.endTimeRequired'))
    expect(api.assignments).toHaveLength(0)
  })

  it('names the refused employee in Arabic, saves nothing, and succeeds once that row is removed', async () => {
    document.documentElement.dir = 'rtl'
    await i18n.changeLanguage('ar')
    const api = installApi()
    const user = userEvent.setup()
    show()
    await screen.findByRole('form')
    await addEmployee(user, 'سالم', SALEM)
    await addEmployee(user, 'حمد', HAMAD)
    const shared = region('sharedTiming')
    await user.click(within(shared).getByRole('radio', { name: coverLabel('replacement') }))
    await within(shared).findByRole('option', { name: 'الفريق ج' })
    await user.selectOptions(within(shared).getByRole('combobox', { name: coverLabel('crew') }), '18')
    expect(within(shared).getByRole('checkbox', { name: coverLabel('wholeDays') })).toBeChecked()
    setDateOrTime(shared, 'firstDay', '2026-12-31')
    setDateOrTime(shared, 'lastDay', '2026-12-31')
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'الوحدة الشمالية')

    api.rejectNextAssignment('DUTY_COVER_OVERLAP', { employee_id: HAMAD.employee_id })
    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: 2 }) }))
    expect(await within(row('حمد راشد')).findByRole('alert')).toHaveTextContent(coverLabel('errors.overlap'))
    expect(screen.getByText(coverLabel('nothingSaved'))).toBeVisible()
    expect(within(row('سالم سيف')).queryByRole('alert')).not.toBeInTheDocument()

    await user.click(within(row('حمد راشد')).getByRole('button', { name: coverLabel('remove', { name: 'حمد راشد' }) }))
    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(coverLabel('createdCount', { count: 1 })))
    expect(api.assignments.at(-1)).toMatchObject({
      to_unit: 'الوحدة الشمالية',
      items: [{
        employee_id: SALEM.employee_id, whole_days: true, crew_id: 18,
        starts_at: '2026-12-31T00:00:00+04:00', ends_at: '2027-01-01T00:00:00+04:00',
      }],
    })
  })

  it('asks for the receiving department only when the destination needs one', async () => {
    const api = installApi()
    const user = userEvent.setup()
    show()
    await screen.findByRole('form')
    expect(screen.queryByLabelText(coverLabel('receivingDepartment'))).not.toBeInTheDocument()
    await addEmployee(user, 'Salem', SALEM)
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')
    setDateOrTime(region('sharedTiming'), 'firstDay', '2026-12-08')
    setDateOrTime(region('sharedTiming'), 'lastDay', '2026-12-08')
    api.rejectNextAssignment('DUTY_COVER_INVALID_DEPARTMENT')
    const assign = screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) })
    await user.click(assign)
    expect(await screen.findByRole('alert')).toHaveTextContent(coverLabel('errors.invalidDepartment'))

    await user.type(screen.getByLabelText(coverLabel('receivingDepartment')), 'Patrols')
    await user.click(assign)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(coverLabel('createdCount', { count: 1 })))
    expect(api.assignments.at(-1)).toMatchObject({ to_department: 'Patrols' })
  })

  it.each([
    ['still active', 5, 5],
    ['deactivated since', 4, null],
  ])('issues one letter with the remembered defaults, their manager %s, and keeps SavedRecordActions visible on the list', async (_, remembered, sent) => {
    localStorage.setItem(coverLetterDefaultsKey(SESSION.id), JSON.stringify({ recipientId: 3, managerId: remembered, cc: ['Operations'] }))
    const api = installApi(LETTER_CAPS, {
      letterResult: { book_id: 42, ref: '12/1/GSSG/42', document_id: 6, moved: [] },
    })
    const user = userEvent.setup()
    show()
    const letter = await screen.findByRole('region', { name: coverLabel('letterSection') })
    expect(within(letter).getByRole('checkbox', { name: coverLabel('letter') })).toBeChecked()
    await addEmployee(user, 'Salem', SALEM)
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')
    setDateOrTime(region('sharedTiming'), 'firstDay', '2026-12-08')
    setDateOrTime(region('sharedTiming'), 'lastDay', '2026-12-08')
    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) }))
    expect(await screen.findByText(/Reference.*12\/1\/GSSG\/42/)).toBeVisible()
    expect(api.assignments.at(-1)?.letter).toEqual({ recipient_id: 3, manager_id: sent, cc: ['Operations'] })
  })

  it('never sends the previous account’s letter recipients after switching users', async () => {
    const previous = JSON.stringify({ recipientId: 3, managerId: 5, cc: ['Operations'] })
    localStorage.setItem('gssg.dutyCover.letterDefaults', previous)
    localStorage.setItem(coverLetterDefaultsKey(SESSION.id), previous)
    const api = installApi(LETTER_CAPS)
    const user = userEvent.setup()
    const { changeUser } = show()
    await screen.findByRole('region', { name: coverLabel('letterSection') })
    changeUser(SESSION.id + 1)
    await screen.findByRole('region', { name: coverLabel('letterSection') })
    await addEmployee(user, 'Salem', SALEM)
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')
    setDateOrTime(region('sharedTiming'), 'firstDay', '2026-12-08')
    setDateOrTime(region('sharedTiming'), 'lastDay', '2026-12-08')
    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) }))
    await waitFor(() => expect(api.assignments.at(-1)?.letter).toEqual({ recipient_id: null, manager_id: null, cc: null }))
  })

  it('lands on Upcoming with highlight when every newly assigned cover starts in the future', async () => {
    installApi()
    const user = userEvent.setup()
    show()
    await screen.findByRole('form')
    await addEmployee(user, 'Salem', SALEM)
    await user.type(screen.getByLabelText(coverLabel('receivingUnit')), 'Receiving Annex')
    setDateOrTime(region('sharedTiming'), 'firstDay', '2026-12-12')
    setDateOrTime(region('sharedTiming'), 'lastDay', '2026-12-14')

    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) }))
    expect(await screen.findByRole('tab', { name: /Upcoming/, selected: true })).toBeVisible()
    const highlightedRow = (await screen.findByRole('button', { name: 'Salem Saif, G4107' })).closest('li')
    expect(highlightedRow).toHaveAttribute('data-highlighted', 'true')
  })

  it.each(['books.servicerecords.General Book', 'books.writecategory.12/1'])(
    'hides the letter section when %s is missing',
    async (missingCap) => {
      installApi(LETTER_CAPS.filter((cap) => cap !== missingCap))
      show()
      await screen.findByRole('form')
      expect(screen.queryByRole('region', { name: coverLabel('letterSection') })).not.toBeInTheDocument()
    },
  )

  it('guards browser Back with a discard prompt, keeps the draft while staying, and discards on confirmation', async () => {
    installApi()
    const user = userEvent.setup()
    const { router } = show(SERVICE)
    const [assign] = await screen.findAllByRole('button', { name: coverLabel('manage.assign') })
    await user.click(assign!)
    await fillDirtyDraft(user)
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('Receiving Annex')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)

    await act(async () => { await router.navigate(-1) })
    const prompt = await screen.findByRole('alertdialog')
    expect(prompt).toHaveTextContent(i18n.t('books.includedPapers.discardTitle'))
    expect(prompt).toHaveTextContent(i18n.t('books.includedPapers.discardConfirm'))
    expect(router.state.location.search).toContain('view=new')
    await user.click(within(prompt).getByRole('button', { name: i18n.t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(router.state.location.search).toContain('view=new')
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('Receiving Annex')
    expect(row('Salem Saif')).toBeVisible()

    await act(async () => { await router.navigate(-1) })
    const again = await screen.findByRole('alertdialog')
    await user.click(within(again).getByRole('button', { name: i18n.t('books.includedPapers.discard') }))
    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('title') })).toBeVisible()
    expect(router.state.location.search).not.toContain('view=new')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })

  it('keeps Cancel working after dismissing the discard prompt and deletes the draft only after confirmation', async () => {
    installApi()
    const user = userEvent.setup()
    const { router } = show(FORM_URL)
    await fillDirtyDraft(user)

    await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    const first = await screen.findByRole('alertdialog')
    expect(first).toHaveTextContent(i18n.t('books.includedPapers.discardTitle'))
    await user.click(within(first).getByRole('button', { name: i18n.t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(router.state.location.search).toContain('view=new')
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('Receiving Annex')

    await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    const second = await screen.findByRole('alertdialog')
    await user.click(within(second).getByRole('button', { name: i18n.t('books.includedPapers.discard') }))
    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('title') })).toBeVisible()
    expect(router.state.location.pathname).toBe(SERVICE)
    expect(router.state.location.search).not.toContain('view=new')
  })

  it('blocks browser and in-app navigation while saving and allows the acknowledged success redirect', async () => {
    const api = installApi()
    let releaseSave!: () => void
    api.deferSaveUntil(new Promise<void>((resolve) => { releaseSave = resolve }))
    const user = userEvent.setup()
    const { router } = show(SERVICE)
    const [assign] = await screen.findAllByRole('button', { name: coverLabel('manage.assign') })
    await user.click(assign!)
    await fillDirtyDraft(user)

    fireEvent.submit(screen.getByRole('form', { name: coverLabel('manage.assign') }))
    await waitFor(() => expect(api.assignments).toHaveLength(1))
    expect(screen.getByRole('button', { name: i18n.t('common.loading') })).toBeDisabled()
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)

    await act(async () => { await router.navigate(-1) })
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(router.state.location.search).toContain('view=new')
    await user.click(screen.getByTestId('in-app-destination'))
    await waitFor(() => expect(router.state.location.search).toContain('view=new'))
    expect(router.state.location.pathname).toBe(SERVICE)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('Receiving Annex')
    expect(row('Salem Saif')).toBeVisible()

    releaseSave()
    expect(await screen.findByRole('tab', { name: /Current/, selected: true })).toBeVisible()
    expect(router.state.location.search).not.toContain('view=new')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('keeps the draft and navigation guard after a failed save', async () => {
    const api = installApi()
    api.rejectNextAssignment('DUTY_COVER_OVERLAP')
    const user = userEvent.setup()
    const { router } = show(SERVICE)
    const [assign] = await screen.findAllByRole('button', { name: coverLabel('manage.assign') })
    await user.click(assign!)
    await fillDirtyDraft(user)

    await user.click(screen.getByRole('button', { name: coverLabel('assignCount', { count: 1 }) }))
    expect(await screen.findByRole('alert')).toHaveTextContent(coverLabel('errors.overlap'))
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('Receiving Annex')
    expect(row('Salem Saif')).toBeVisible()
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)

    await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    const prompt = await screen.findByRole('alertdialog')
    expect(prompt).toHaveTextContent(i18n.t('books.includedPapers.discardTitle'))
    await user.click(within(prompt).getByRole('button', { name: i18n.t('common.cancel') }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(router.state.location.search).toContain('view=new')
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('Receiving Annex')
  })

  it('clears the unsaved draft and navigation guard when the signed-in user changes', async () => {
    installApi()
    const user = userEvent.setup()
    const { router, changeUser } = show(SERVICE)
    const [assign] = await screen.findAllByRole('button', { name: coverLabel('manage.assign') })
    await user.click(assign!)
    await fillDirtyDraft(user)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)

    changeUser(SESSION.id + 1)
    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('manage.assign') })).toBeVisible()
    expect(screen.getByLabelText(coverLabel('receivingUnit'))).toHaveValue('')
    expect(within(region('employees')).queryAllByRole('listitem')).toHaveLength(0)
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    await user.click(screen.getByRole('button', { name: i18n.t('common.cancel') }))
    expect(await screen.findByRole('heading', { level: 1, name: coverLabel('title') })).toBeVisible()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(router.state.location.search).not.toContain('view=new')
  })
})
