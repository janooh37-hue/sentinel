import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { TodayPage } from './TodayPage'

const access = vi.hoisted(() => ({ requests: false }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => cap === 'portal.manage' && access.requests }),
}))

afterEach(() => { vi.restoreAllMocks() })

it('shows the empty Requests filter only while the operator can answer requests', async () => {
  await i18n.changeLanguage('en')
  const client = new QueryClient()
  vi.spyOn(api, 'getToday').mockResolvedValue({ sources: [], reminders: [] })
  const page = () => (
    <QueryClientProvider client={client}>
      <RouterProvider router={createMemoryRouter([{ path: '/', element: <TodayPage /> }])} />
    </QueryClientProvider>
  )
  access.requests = true
  const { rerender } = render(page())
  expect(await screen.findByRole('button', { name: 'Requests' })).toBeVisible()
  access.requests = false
  rerender(page())
  expect(screen.queryByRole('button', { name: 'Requests' })).toBeNull()
})
