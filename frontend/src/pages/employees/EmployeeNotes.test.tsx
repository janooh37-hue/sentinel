import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'
import { EmployeeNotes } from './EmployeeNotes'

const caps = vi.hoisted(() => ({ allowed: new Set<string>() }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => caps.allowed.has(cap) }),
}))

const show = (...allowed: string[]) => {
  caps.allowed = new Set(allowed)
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <EmployeeNotes employeeId="G1" />
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

it('asks for nothing from someone who may only view employees', () => {
  const list = vi.spyOn(api, 'listEmployeeNotes')
  show('employees.view')
  expect(screen.queryByText('Notes')).not.toBeInTheDocument()
  expect(list).not.toHaveBeenCalled()
})

it('keeps the typed note and says so when it could not be saved', async () => {
  vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'createEmployeeNote').mockRejectedValue(new Error('offline'))
  const failed = vi.spyOn(toast, 'error')
  show('employees.view', 'employees.edit')
  const field = await screen.findByRole('textbox', { name: 'Notes' })
  await userEvent.type(field, 'Call after 4')
  await userEvent.click(screen.getByRole('button', { name: 'Add note' }))
  await vi.waitFor(() => expect(failed).toHaveBeenCalled())
  expect(field).toHaveValue('Call after 4')
})

it('does not claim there are no notes when they could not be loaded', async () => {
  vi.spyOn(api, 'listEmployeeNotes').mockRejectedValue(new Error('offline'))
  show('employees.view', 'employees.edit')
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load notes.')
  expect(screen.queryByText('No notes yet.')).not.toBeInTheDocument()
})
