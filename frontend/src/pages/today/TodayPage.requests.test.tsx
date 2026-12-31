import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import type * as Auth from '@/lib/authContext'
import i18n from '@/lib/i18n'
import { TodayPage } from './TodayPage'

vi.mock('@/lib/authContext', async (load) => ({
  ...await load<typeof Auth>(),
  useAuth: () => ({ status: 'authed', user: { id: 1 } }),
}))

afterEach(() => { vi.restoreAllMocks() })

it('shows the empty Requests filter only while the operator can answer requests', async () => {
  await i18n.changeLanguage('en')
  const client = new QueryClient()
  client.setQueryData(['my-capabilities'], ['portal.manage'])
  vi.spyOn(api, 'getToday').mockResolvedValue({
    sources: [{ key: 'requests', ok: true, items: [] }],
    reminders: [{ id: 1, text: 'Call the clinic', due_date: '2026-12-01', effective_date: '2026-12-01', created_at: '2026-12-01T08:00:00Z' }],
  })
  const router = createMemoryRouter([{ path: '/', element: <TodayPage /> }])
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  fireEvent.click(await screen.findByRole('button', { name: 'Requests' }))
  expect(screen.queryByText('Call the clinic')).toBeNull()
  act(() => { client.setQueryData(['my-capabilities'], []) })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Requests' })).toBeNull())
  expect(screen.getByText('Call the clinic')).toBeVisible()
})
