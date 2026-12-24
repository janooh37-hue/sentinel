import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { trainingApi, type TrainingListItem } from '@/lib/training'
import * as capabilities from '@/lib/useCapabilities'

import { TrainingPage } from './TrainingPage'

const shared: TrainingListItem = {
  course_id: 4, leave_id: null, kind: 'general', name: 'First aid', start_date: '2026-01-03', end_date: '2026-01-05', waiting_count: 0,
  employees: [
    { employee_id: 'G100', name_en: 'Hamad Saif', name_ar: 'حمد سيف' },
    { employee_id: 'G9001', name_en: 'Ahmed Ali', name_ar: 'أحمد مصطفى' },
  ],
}

function show(path = '/training') {
  vi.spyOn(capabilities, 'useCapabilities').mockReturnValue({
    has: () => true, isLoading: false,
  } as unknown as ReturnType<typeof capabilities.useCapabilities>)
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  client.setQueryData(['training', 'list'], [shared])
  const router = createMemoryRouter(
    [{ path: '/training', element: <TrainingPage /> }, { path: '/training/:id', element: <p>Course page</p> }],
    { initialEntries: [path] },
  )
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  return router
}

afterEach(() => vi.restoreAllMocks())

describe('TrainingPage', () => {
  it.each(['Ahmed', 'احمد', 'مصطفي', '٩٠٠١', 'first'])('finds a shared course by %s', async (text) => {
    show()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } })
    await waitFor(() => expect(screen.getByRole('link', { name: /First aid/ })).toBeVisible())
  })

  it.each(['سعيد', '٩٩٩٩'])('hides a course that does not match %s', async (text) => {
    show()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } })
    expect(await screen.findByText('No results')).toBeVisible()
  })

  it('closes the open employee list on Escape and keeps the form', async () => {
    vi.spyOn(api, 'lookupEmployees').mockResolvedValue({
      items: [{ id: 'G100', name_en: 'Hamad Saif', name_ar: null, status: 'Active' }], total: 1, limit: 50, offset: 0,
    } as unknown as Awaited<ReturnType<typeof api.lookupEmployees>>)
    show('/training?action=new')
    const dialog = within(await screen.findByRole('dialog'))
    await userEvent.type(dialog.getByRole('combobox'), 'G100')
    await dialog.findByRole('option', { name: /Hamad Saif/ })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('option')).toBeNull())
    expect(screen.getByRole('dialog')).toBeVisible()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it.each(['Cancel', 'Back'])('asks before %s discards what was entered', async (way) => {
    vi.spyOn(api, 'lookupEmployees').mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
    const router = show()
    await userEvent.click(screen.getByRole('button', { name: 'New course' }))
    const name = within(await screen.findByRole('dialog')).getByLabelText(/name/i)
    await userEvent.type(name, 'First aid')
    const leave = async (): Promise<void> => {
      if (way === 'Back') await act(() => router.navigate(-1))
      else fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    }
    await leave()
    let ask = within(await screen.findByRole('dialog', { name: 'Discard what you entered?' }))
    fireEvent.click(ask.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Discard what you entered?' })).toBeNull())
    expect(name).toHaveValue('First aid')
    await leave()
    ask = within(await screen.findByRole('dialog', { name: 'Discard what you entered?' }))
    fireEvent.click(ask.getByRole('button', { name: 'Discard' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(router.state.location.pathname + router.state.location.search).toBe('/training')
  })

  it('opens the new course, and Back returns to the list', async () => {
    vi.spyOn(api, 'lookupEmployees').mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 })
    vi.spyOn(api, 'getEmployeeLookup').mockRejectedValue(new Error('unused'))
    vi.spyOn(trainingApi, 'create').mockResolvedValue({ course_id: 9, leave_ids: [] })
    const router = show()
    await userEvent.click(screen.getByRole('button', { name: 'New course' }))
    const dialog = within(await screen.findByRole('dialog'))
    fireEvent.click(dialog.getByRole('radio', { name: 'Weapons course' }))
    vi.mocked(api.lookupEmployees).mockResolvedValue({
      items: [{ id: 'G100', name_en: 'Hamad Saif', name_ar: null, status: 'Active' }], total: 1, limit: 50, offset: 0,
    } as unknown as Awaited<ReturnType<typeof api.lookupEmployees>>)
    await userEvent.type(dialog.getByRole('combobox'), 'G100')
    await userEvent.click(await dialog.findByRole('option', { name: /Hamad Saif/ }))
    await userEvent.click(dialog.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Course page')).toBeVisible()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(router.state.location.pathname).toBe('/training/9')
    await router.navigate(-1)
    await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe('/training'))
  })
})
