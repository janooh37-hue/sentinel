import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import i18n from 'i18next'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EmployeeRead } from '@/lib/api'
import type { DutyCover } from '@/lib/dutyCover'
import ar from '@/locales/ar.json'
import { ProfileTab } from '@/pages/employees/tabs/ProfileTab'
import { DutyLocationsPage } from './DutyLocationsPage'

const auth = vi.hoisted(() => ({ caps: new Set<string>(), phone: false }))
vi.mock('@/lib/authContext', async (original) => ({
  ...(await original<object>()),
  useAuth: () => ({ user: { id: 7 } }),
}))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => auth.caps.has(cap) }) }))
vi.mock('@/lib/useIsMobile', () => ({ useIsMobile: () => auth.phone }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('./SupervisorDesignations', () => ({ SupervisorDesignations: () => null }))
vi.mock('./LeaveDigestPanel', () => ({ LeaveDigestPanel: () => null }))
vi.mock('@/components/employees/SignaturePad', () => ({ SignaturePad: () => null }))
vi.mock('@/components/employees/IdentityDocCard', () => ({ IdentityDocCard: () => null }))
vi.mock('@/pages/employees/tabs/PassportField', () => ({ PassportField: () => null }))

const API = '/api/v1/duty/covers'
const READ = 'workforce.people.view'
const PERMANENT_CAPS = ['documents.generate', 'documents.duty_transfer'] as const
const NOW = Date.parse('2026-12-08T08:00:00Z')
const PERSON = { employee_id: 'G4107', name_en: 'Salem Saif', name_ar: 'سالم سيف' }
const ACTIVE: DutyCover = {
  ...PERSON,
  id: 91,
  mode: 'replacement',
  whole_days: true,
  starts_at: '2026-12-07T20:00:00Z',
  requested_end_at: '2026-12-08T20:00:00Z',
  ends_at: '2026-12-09T02:00:00Z',
  home_department: 'Patrols', home_unit: 'North Battalion', home_post: 'Gate 2',
  to_department: 'Patrols', to_unit: 'Receiving Annex', to_post: 'Vehicle Gate',
  crew_id: 17,
  crew_code: 'B',
  crew_name_en: 'Bravo',
  crew_name_ar: 'الفريق ب',
  can_manage: true,
  can_issue_letter: false,
  letter_book_id: null,
  letter_ref: null,
  outcome: null,
  ended_at: null,
  in_home_scope: true,
  in_receiving_scope: false,
}
const UPCOMING: DutyCover = {
  ...ACTIVE,
  id: 92,
  employee_id: 'G4109', name_en: 'Mubarak Rashed', name_ar: 'مبارك راشد',
  starts_at: '2026-12-09T20:00:00Z',
  requested_end_at: '2026-12-10T20:00:00Z',
  ends_at: '2026-12-11T02:00:00Z',
}

function installApi(initial: DutyCover[] = [], permanent = [
  { id: 'G4825', name_en: 'Hamad Rashid', name_ar: 'حمد راشد', site: 'al_wathba_2', duty_unit: 'North Battalion', duty_post: 'Gate 1', status: 'Active' },
]) {
  let denied = false
  const fetchApi = vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
    const respond = (body: unknown) => Response.json(body)
    if (url === `${API}?employee_id=${PERSON.employee_id}`) {
      return respond(initial.filter((cover) => cover.employee_id === PERSON.employee_id))
    }
    if (url === '/api/v1/employees/lookup?limit=500&offset=0') {
      return respond({ items: permanent, total: permanent.length, limit: 500, offset: 0 })
    }
    if (url === `/api/v1/employees/${PERSON.employee_id}/vault`) return respond({ folders: {} })
    if (url === API) {
      return denied
        ? Response.json({ error: { code: 'FORBIDDEN', message: 'Denied' } }, { status: 403 })
        : respond(initial)
    }
    throw new Error(`Unexpected fixture request ${init?.method} ${url}`)
  })
  vi.stubGlobal('fetch', fetchApi)
  return {
    fetchApi,
    deny: () => { denied = true },
  }
}

function show(node = <DutyLocationsPage />): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>)
  return client
}

beforeEach(async () => {
  auth.caps.clear()
  auth.phone = false
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
  await i18n.addResourceBundle('ar', 'translation', ar, true, true)
  await i18n.changeLanguage('en')
})

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await i18n.changeLanguage('en')
})

describe('temporary duty cover in Duty Locations and Profile', () => {
  it.each([{ phone: false }, { phone: true }])(
    'links active cover notes on the permanent roster into the service without rendering DutyCoverRoster (phone: $phone)',
    async ({ phone }) => {
      auth.phone = phone
      for (const cap of [READ, ...PERMANENT_CAPS]) auth.caps.add(cap)
      installApi(
        [ACTIVE, UPCOMING],
        [ACTIVE, UPCOMING].map((cover) => ({
          id: cover.employee_id,
          name_en: cover.name_en,
          name_ar: cover.name_ar ?? '',
          site: 'al_wathba_2',
          duty_unit: 'North Battalion',
          duty_post: 'Gate 2',
          status: 'Active',
        })),
      )
      show()

      const noteLink = await screen.findByRole('link', { name: /Covering.*Vehicle Gate.*until.*06:00/ })
      expect(noteLink).toBeVisible()
      expect(noteLink).toHaveAttribute('href', `/services/temporary-duty-cover?cover=${ACTIVE.id}`)
      expect(screen.getByText(UPCOMING.name_en)).toBeVisible()
      expect(screen.getAllByRole('link', { name: /Covering/ })).toHaveLength(1)
      expect(screen.queryByRole('heading', { name: 'Temporary duty cover' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Cover actions/i })).not.toBeInTheDocument()
    },
  )

  it('names the female staff unit in a cover note', async () => {
    for (const cap of [READ, ...PERMANENT_CAPS]) auth.caps.add(cap)
    installApi([{ ...ACTIVE, employee_id: 'G4825', to_unit: 'العنصر النسائي', to_post: null }])
    show()
    expect(await screen.findByRole('link', { name: /Covering.*Female Staff.*until/ })).toBeVisible()
  })

  it('does not inject incoming-cover-only units into the Duty Locations rail', async () => {
    for (const cap of [READ, ...PERMANENT_CAPS]) auth.caps.add(cap)
    installApi([{ ...ACTIVE, in_home_scope: false, in_receiving_scope: true, can_manage: false }])
    show()

    await screen.findByText('Hamad Rashid')
    expect(screen.queryByRole('button', { name: /Receiving Annex/ })).not.toBeInTheDocument()
  })

  it('keeps Loaned separate from the home posting and current temporary duty location in the profile', async () => {
    auth.caps.add(READ)
    installApi([{ ...ACTIVE, ends_at: ACTIVE.requested_end_at }])
    const employee = {
      id: PERSON.employee_id, name_en: PERSON.name_en, name_ar: PERSON.name_ar,
      status: 'Loaned', department: ACTIVE.home_department,
      duty_unit: ACTIVE.home_unit, duty_post: ACTIVE.home_post,
    } as EmployeeRead
    show(<ProfileTab employee={employee} missing={[]} />)

    const temporary = within(await screen.findByRole('region', { name: 'Temporary duty location' }))
    expect(temporary.getByText('Receiving Annex')).toBeVisible()
    expect(temporary.getByText('On cover')).toBeVisible()
    expect(temporary.getByText(/Cover ends/)).toHaveTextContent(/9 Dec 2026.*00:00/)
    expect(screen.getByText('Employment status')).toBeVisible()
    expect(screen.getByText('Loaned')).toBeVisible()
    expect(screen.getByText('Home unit')).toBeVisible()
    expect(screen.getByText('North Battalion')).toBeVisible()
  })
})
