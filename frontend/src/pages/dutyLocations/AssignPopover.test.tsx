import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, test, vi } from 'vitest'

import { api, type EmployeeLookupItem } from '@/lib/api'
import { AssignPopover } from './AssignPopover'

const employee: EmployeeLookupItem = {
  id: 'G0001', name_en: 'Sample Person', name_ar: null, status: 'Active', site: 'al_wathba_2',
  duty_unit: 'السرية الثالثة', duty_post: 'Gate',
}

test('moves someone to the same company at the other site, suggesting that site’s posts', async () => {
  const update = vi.spyOn(api, 'updateEmployee').mockResolvedValue({} as never)
  const other: EmployeeLookupItem = { ...employee, id: 'G0002', site: 'al_wathba_1', duty_post: 'Tower' }
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <AssignPopover open employee={employee} allEmployees={[employee, other]} onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  )
  const posts = (): string[] =>
    [...container.ownerDocument.querySelectorAll('datalist:last-of-type option')].map((o) => (o as HTMLOptionElement).value)
      .filter((value) => ['Gate', 'Tower'].includes(value))
  expect(posts()).toEqual(['Gate'])
  await userEvent.selectOptions(screen.getByLabelText('Work site'), 'Al Wathba 1')
  expect(posts()).toEqual(['Tower'])
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(update).toHaveBeenLastCalledWith('G0001', {
    duty_unit: 'السرية الثالثة', duty_post: 'Gate', site: 'al_wathba_1',
  }))
})

test('someone moved to the female staff keeps the company shifts unless another choice is made', async () => {
  const update = vi.spyOn(api, 'updateEmployee').mockResolvedValue({} as never)
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AssignPopover open employee={employee} allEmployees={[employee]} onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  )
  expect(screen.queryByRole('combobox', { name: 'Works with' })).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(update).toHaveBeenLastCalledWith('G0001', { duty_unit: 'السرية الثالثة', duty_post: 'Gate' }))

  fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'العنصر النسائي' } })
  const choice = screen.getByRole('combobox', { name: 'Works with' })
  expect(choice).toHaveTextContent('السرية الثالثة')
  await userEvent.click(choice)
  await userEvent.click(await screen.findByRole('option', { name: 'الدوام الرسمي' }))
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(update).toHaveBeenLastCalledWith('G0001', {
    duty_unit: 'العنصر النسائي', duty_post: 'Gate', works_with: 'الدوام الرسمي',
  }))
})
