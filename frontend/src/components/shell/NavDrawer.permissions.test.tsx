import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, it, vi } from 'vitest'

const capabilityState = vi.hoisted(() => ({ allowed: new Set<string>() }))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: capabilityState.allowed,
    isLoading: false,
    has: (capability: string) => capabilityState.allowed.has(capability),
  }),
}))
vi.mock('@/lib/api', () => ({
  api: {
    getSettings: vi.fn().mockResolvedValue({ theme: 'light', font_scale: 16 }),
    updateSettings: vi.fn(),
  },
}))

import { NavDrawer } from './NavDrawer'

beforeEach(() => {
  capabilityState.allowed = new Set(['users.manage'])
})

it.each([
  { caps: [], roster: false, services: false },
  { caps: ['workforce.people.view'], roster: false, services: true },
  { caps: ['workforce.duty_cover.manage'], roster: false, services: true },
  { caps: ['friday_duty.view'], roster: false, services: true },
  { caps: ['friday_duty.manage'], roster: false, services: true },
  { caps: ['documents.generate', 'documents.duty_transfer'], roster: true, services: false },
])('shows the phone roster and Services links only with access: $caps', ({ caps, roster, services }) => {
  capabilityState.allowed = new Set(caps)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <NavDrawer open onOpenChange={vi.fn()} />
      </QueryClientProvider>
    </MemoryRouter>,
  )

  const rosterLink = screen.queryByRole('link', { name: 'Duty Locations' })
  if (roster) expect(rosterLink).toHaveAttribute('href', '/duty-locations')
  else expect(rosterLink).not.toBeInTheDocument()

  const servicesLink = screen.queryByRole('link', { name: 'Services' })
  if (services) expect(servicesLink).toHaveAttribute('href', '/services')
  else expect(servicesLink).not.toBeInTheDocument()
})

it('hides the mobile Settings entry without settings.view', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <NavDrawer open onOpenChange={vi.fn()} />
      </QueryClientProvider>
    </MemoryRouter>,
  )

  expect(screen.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Access requests' })).toBeVisible()
})

it.each([
  { caps: ['armory.view'], visible: true },
  { caps: ['armory.edit'], visible: false },
])('shows the mobile Assets entry only with a viewable section: $caps', ({ caps, visible }) => {
  capabilityState.allowed = new Set(caps)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <NavDrawer open onOpenChange={vi.fn()} />
      </QueryClientProvider>
    </MemoryRouter>,
  )

  const link = screen.queryByRole('link', { name: 'Assets' })
  if (visible) {
    expect(link).toHaveAttribute('href', '/holdings')
  } else {
    expect(link).not.toBeInTheDocument()
  }
})
