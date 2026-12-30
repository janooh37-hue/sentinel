import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { api, type AdminUserRead, type EmployeePlace } from '@/lib/api'
import i18n from '@/lib/i18n'

import { EmployeePlacesSection } from './EmployeePlacesField'

const everyone = 'All employees'
const limited = 'Only employees from chosen places of work'
const site: EmployeePlace = { site: 'al_wathba_1', duty_unit: null, duty_post: null }

function section(places: EmployeePlace[] | null): React.JSX.Element {
  const user = { id: 42, role: 'operator', employee_id: 'G42', employee_places: places } as AdminUserRead
  return <EmployeePlacesSection user={user} seesEmployeesPage={false} />
}

function open(places: EmployeePlace[] | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(section(places), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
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
