import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type AdminUserRead, type EmployeePlace } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'

import { EmployeePlacesSection } from './EmployeePlacesField'
import { useDrafts } from './useDrafts'

const everyone = 'All employees'
const limited = 'Only employees from chosen places of work'
const site: EmployeePlace = { site: 'al_wathba_1', duty_unit: null, duty_post: null }

function Section({ places }: { places: EmployeePlace[] | null }): React.JSX.Element {
  const user = { id: 42, role: 'operator', employee_id: 'G42', employee_places: places } as AdminUserRead
  return <EmployeePlacesSection user={user} seesEmployeesPage={false} draft={useDrafts<EmployeePlace[] | null>().of(42)} />
}
const section = (places: EmployeePlace[] | null) => <Section places={places} />

function open(places: EmployeePlace[] | null) {
  const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
  const view = render(section(places), {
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
