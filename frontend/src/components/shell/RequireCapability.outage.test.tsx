import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import { AuthContext, type AuthContextValue } from '@/lib/authContext'
import { feedbackApi } from '@/lib/feedback'
import { RequireCapability } from './RequireCapability'

it('stays on the error page while permissions cannot be read, and opens the page on retry', async () => {
  vi.spyOn(feedbackApi, 'solutions').mockResolvedValue([])
  const read = vi.spyOn(api, 'myCapabilities').mockRejectedValue(new ApiError(503, 'UNAVAILABLE', 'down'))
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuthContext.Provider value={{ status: 'authed', user: { id: 1, role: 'operator' } } as unknown as AuthContextValue}>
        <MemoryRouter><RequireCapability cap="vehicles.view"><p>Vehicles</p></RequireCapability></MemoryRouter>
      </AuthContext.Provider>
    </QueryClientProvider>,
  )
  const heading = await screen.findByRole('heading', { level: 1, name: "This page couldn't load" })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(heading).toBeInTheDocument()
  expect(read).toHaveBeenCalledOnce()

  read.mockResolvedValue(['vehicles.view'])
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Vehicles')).toBeVisible()
})
