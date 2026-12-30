import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type AdminUserRead, type EmployeePlace } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'

import { EmployeePlacesSection } from './EmployeePlacesField'

const everyone = 'All employees'
const limited = 'Only employees from chosen places of work'
const site: EmployeePlace = { site: 'al_wathba_1', duty_unit: null, duty_post: null }

const onEditState = vi.fn()
function section(places: EmployeePlace[] | null, employeeId: string | null = 'G42'): React.JSX.Element {
  const user = { id: 42, role: 'operator', employee_id: employeeId, employee_places: places } as AdminUserRead
  return <EmployeePlacesSection user={user} seesEmployeesPage={false} onEditState={onEditState} />
}

function open(places: EmployeePlace[] | null, employeeId?: string | null) {
  const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  const view = render(section(places, employeeId), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  return { client, ...view }
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'listPlacesOfWork').mockResolvedValue([{ ...site, employee_ids: ['G1'] }])
})

it('follows a limit another admin saved while this one changed nothing', () => {
  const { rerender } = open(null)
  expect(screen.getByRole('radio', { name: everyone })).toBeChecked()
  rerender(section([site]))
  expect(screen.getByRole('radio', { name: limited })).toBeChecked()
  // Nothing was edited here, so there is nothing to save over the new limit.
  expect(screen.queryByRole('button', { name: 'Save places' })).not.toBeInTheDocument()
  rerender(section(null))
  expect(screen.getByRole('radio', { name: everyone })).toBeChecked()
})

it('keeps a choice being edited when another admin saves one', async () => {
  const { rerender } = open([site])
  await userEvent.click(screen.getByRole('radio', { name: everyone }))
  rerender(section([]))
  expect(screen.getByRole('radio', { name: everyone })).toBeChecked()
  expect(screen.getByRole('button', { name: 'Save places' })).toBeEnabled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByRole('radio', { name: limited })).toBeChecked()
})

describe('searching the places', () => {
  const unit = 'الدوام الرسمي'
  beforeEach(() => {
    vi.mocked(api.listPlacesOfWork).mockResolvedValue([
      { site: 'al_wathba_2', duty_unit: unit, duty_post: 'messengers', employee_ids: ['G1'] },
      { site: 'al_wathba_2', duty_unit: unit, duty_post: 'archive', employee_ids: ['G2'] },
      { site: 'al_wathba_1', duty_unit: 'السرية الأولى', duty_post: 'gate', employee_ids: ['G3'] },
    ])
  })
  const search = async (text: string) => userEvent.type(await screen.findByRole('searchbox'), text)
  const place = (name: string) => within(screen.getByRole('list', { name: 'Places of work' })).queryByRole('checkbox', { name: new RegExp(name) })

  it('keeps every location under a unit it finds', async () => {
    open([])
    await search(unit)
    expect(place('السرية الأولى')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: `Duty locations in ${unit}` }))
    expect(place('messengers')).toBeVisible()
    expect(place('archive')).toBeVisible()
  })

  it('keeps every unit and location under a site it finds', async () => {
    open([])
    await search(i18n.t('employees.site.al_wathba_2'))
    await userEvent.click(screen.getByRole('button', { name: `Duty locations in ${unit}` }))
    expect(place('messengers')).toBeVisible()
    expect(place('gate')).not.toBeInTheDocument()
  })

  it('opens a unit to the one location it finds', async () => {
    open([])
    await search('archive')
    expect(place('archive')).toBeVisible()
    expect(place('messengers')).not.toBeInTheDocument()
  })
})

it('keeps the list and the search through a failed refresh, and drops them when access is refused', async () => {
  const { client } = open([])
  await userEvent.type(await screen.findByRole('searchbox'), 'wathba')
  const refresh = () => act(() => client.invalidateQueries({ queryKey: ['employee-places'] }))

  vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'x'))
  await refresh()
  expect(await screen.findByText("Couldn't refresh. Showing the last loaded data.")).toBeVisible()
  expect(screen.getByRole('searchbox')).toHaveValue('wathba')

  vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'x'))
  await refresh()
  await waitFor(() => expect(screen.queryByRole('searchbox')).not.toBeInTheDocument())
  // A later outage does not bring back what was refused.
  vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'x'))
  await refresh()
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
})

it('forgets the refused places, and what was chosen from them, for good', async () => {
  const { client, rerender } = open([])
  await userEvent.click(await screen.findByRole('checkbox', { name: /Wathba 1/i }))
  expect(screen.getByRole('button', { name: 'Save places' })).toBeEnabled()

  vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'x'))
  await act(() => client.invalidateQueries({ queryKey: ['employee-places'] }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save places' })).not.toBeInTheDocument())

  // An outage, and the list opened anew.
  vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'x'))
  rerender(section(null))
  rerender(section([]))
  expect(await screen.findByText("Couldn't load the places of work.")).toBeVisible()
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
})

describe('the places remembered while everyone is chosen', () => {
  const choose = (name: string) => userEvent.click(screen.getByRole('radio', { name }))
  const place = () => screen.findByRole('checkbox', { name: /Wathba 1/i })
  const pick = async () => {
    await choose(limited)
    await userEvent.click(await place())
  }

  it('come back when the choice is only switched', async () => {
    open(null)
    await pick()
    await choose(everyone)
    await choose(limited)
    expect(await place()).toBeChecked()
  })

  it('are forgotten when the change is cancelled', async () => {
    open(null)
    await pick()
    await choose(everyone)
    await choose(limited)
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await choose(limited)
    expect(await place()).not.toBeChecked()
  })

  it('are forgotten when the save is refused', async () => {
    open(null)
    await pick()
    await choose(everyone)
    await choose(limited)
    vi.spyOn(api, 'setEmployeePlaces').mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'x'))
    await userEvent.click(screen.getByRole('button', { name: 'Save places' }))
    await waitFor(() => expect(screen.getByRole('radio', { name: everyone })).toBeChecked())
    await choose(limited)
    expect(await place()).not.toBeChecked()
  })

  it('are forgotten when the places are refused', async () => {
    const { client } = open(null)
    await pick()
    await choose(everyone)
    await choose(limited)
    vi.mocked(api.listPlacesOfWork).mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'x'))
    await act(() => client.invalidateQueries({ queryKey: ['employee-places'] }))
    await waitFor(() => expect(screen.getByRole('radio', { name: everyone })).toBeChecked())
    vi.mocked(api.listPlacesOfWork).mockResolvedValue([{ ...site, employee_ids: ['G1'] }])
    await choose(limited)
    expect(await place()).not.toBeChecked()
  })
})

describe('with no place chosen', () => {
  const status = async (employeeId: string | null, language: 'en' | 'ar') => {
    await i18n.changeLanguage(language)
    open([], employeeId)
    return screen.findByRole('status')
  }

  it.each([
    ['en', 'No place chosen yet. Until you choose one, the list shows only their own name.'],
    ['ar', 'لم يُحدَّد أي موقع بعد. إلى أن تحدد موقعًا، لا يظهر في القائمة سوى اسمه.'],
  ] as const)('promises an employee their own name (%s)', async (language, text) => {
    expect(await status('G42', language)).toHaveTextContent(text)
  })

  it.each([
    ['en', '0 employees will be listed'],
    ['ar', 'لن يظهر أي موظف في القائمة'],
  ] as const)('says nobody is listed for an account without an employee (%s)', async (language, text) => {
    expect(await status(null, language)).toHaveTextContent(text)
  })
})
