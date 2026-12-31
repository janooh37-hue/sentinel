import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api, ApiError, type EmployeeNoteRead } from '@/lib/api'
import { createQueryCache } from '@/lib/deviceCache'
import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'
import { EmployeeNotes } from './EmployeeNotes'

const caps = vi.hoisted(() => ({ allowed: new Set<string>() }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => caps.allowed.has(cap) }),
}))

const note: EmployeeNoteRead = {
  id: 1, employee_id: 'G1', body: 'Last saved', pinned: true, author_name: 'Staff',
  created_at: '2026-01-01T12:00:00Z', updated_at: '2026-01-01T12:00:00Z', can_delete: true,
}

let client: QueryClient

function page(employeeId: string) {
  return <QueryClientProvider client={client}><EmployeeNotes employeeId={employeeId} /></QueryClientProvider>
}

const show = (...allowed: string[]) => {
  caps.allowed = new Set(allowed)
  render(page('G1'))
  return client
}

afterEach(() => client.clear())

beforeEach(async () => {
  client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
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

it.each(['en', 'ar'])('shows the organization time in %s regardless of the device time zone', async (language) => {
  await i18n.changeLanguage(language)
  vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [note] })
  show('employees.view', 'employees.edit')
  await screen.findByText(note.body)
  expect(screen.getByRole('listitem')).toHaveTextContent(/4:00/)
})

it('keeps a draft only for the same employee, checks access again and drops it on sign-out', async () => {
  const list = vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [] })
  caps.allowed = new Set(['employees.view', 'employees.edit'])
  const view = render(page('G1'))
  await userEvent.type(await screen.findByRole('textbox'), 'Private')
  view.rerender(page('G2'))
  expect(await screen.findByRole('textbox')).toHaveValue('')
  const unload = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(unload)
  expect(unload.defaultPrevented).toBe(true)
  list.mockRejectedValueOnce(new ApiError(503, 'OFFLINE', 'offline'))
  view.rerender(page('G1'))
  await screen.findByRole('alert')
  expect(screen.queryByDisplayValue('Private')).toBeNull()
  await userEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
  expect(await screen.findByRole('textbox')).toHaveValue('Private')
  view.unmount()
  client.clear()
  render(page('G1'))
  expect(await screen.findByRole('textbox')).toHaveValue('')
  const clean = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(clean)
  expect(clean.defaultPrevented).toBe(false)
})

it('does not accept changes that a pending save would erase', async () => {
  let finish!: (saved: EmployeeNoteRead) => void
  const save = new Promise<EmployeeNoteRead>((resolve) => { finish = resolve })
  vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [] })
  vi.spyOn(api, 'createEmployeeNote').mockReturnValue(save)
  vi.spyOn(toast, 'success').mockReturnValue('success')
  show('employees.view', 'employees.edit')
  const field = await screen.findByRole('textbox')
  await userEvent.type(field, 'Last saved')
  await userEvent.click(screen.getByRole('button', { name: 'Add note' }))
  await userEvent.type(field, 'More')
  await userEvent.click(screen.getByRole('checkbox'))
  expect(field).toHaveValue('Last saved')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  await act(async () => finish(note))
  await waitFor(() => expect(field).toHaveValue(''))
  await userEvent.type(field, 'Next')
  expect(field).toHaveValue('Next')
})

it('keeps notes and the draft through a failed refresh and retry', async () => {
  const list = vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [note] })
  const client = show('employees.view', 'employees.edit')
  await screen.findByText(note.body)
  await userEvent.type(screen.getByRole('textbox'), 'Draft')
  list.mockRejectedValueOnce(new ApiError(503, 'OFFLINE', 'offline'))
  await act(() => client.invalidateQueries())
  expect(await screen.findByRole('alert')).toHaveTextContent(i18n.t('common.refreshFailed'))
  expect(screen.getByText(note.body)).toBeVisible()
  list.mockResolvedValue({ items: [{ ...note, body: 'Updated' }] })
  await userEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
  expect(await screen.findByText('Updated')).toBeVisible()
  expect(screen.getByRole('textbox')).toHaveValue('Draft')
})

it.each([401, 403, 404])('drops the editor and saved notes on %s', async (status) => {
  const list = vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [note] })
  const client = show('employees.view', 'employees.edit')
  await screen.findByText(note.body)
  await userEvent.type(screen.getByRole('textbox'), 'Private')
  list.mockRejectedValue(new ApiError(status, 'DENIED', 'denied'))
  await act(() => client.invalidateQueries())
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
  expect(screen.queryByText(note.body)).toBeNull()
  expect(client.getQueriesData({}).some(([, data]) => data !== undefined)).toBe(false)
  list.mockResolvedValue({ items: [] })
  await act(() => client.invalidateQueries())
  expect(await screen.findByRole('textbox')).toHaveValue('')
})

it('forgets the draft and notes if saving is refused and the next read fails', async () => {
  const list = vi.spyOn(api, 'listEmployeeNotes').mockResolvedValue({ items: [note] })
  vi.spyOn(api, 'createEmployeeNote').mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'denied'))
  vi.spyOn(toast, 'error').mockReturnValue('error')
  show('employees.view', 'employees.edit')
  await screen.findByText(note.body)
  await userEvent.type(screen.getByRole('textbox'), 'Private')
  list.mockRejectedValue(new ApiError(503, 'OFFLINE', 'offline'))
  await userEvent.click(screen.getByRole('button', { name: 'Add note' }))
  await waitFor(() => expect(screen.queryByText(note.body)).toBeNull())
  expect(screen.queryByDisplayValue('Private')).toBeNull()
})

it('does not claim there are no notes when they could not be loaded', async () => {
  vi.spyOn(api, 'listEmployeeNotes').mockRejectedValue(new Error('offline'))
  show('employees.view', 'employees.edit')
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load notes.')
  expect(screen.queryByText('No notes yet.')).not.toBeInTheDocument()
})
