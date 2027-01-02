import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ granted: new Set<string>(), scoped: null as string | null }))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (capability: string) => state.granted.has(capability), isLoading: false }),
}))
vi.mock('@/lib/authContext', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAuth: () => ({ status: 'authed', user: { id: 23, scoped_role: state.scoped } }),
}))
vi.mock('@/lib/feedback', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  feedbackApi: { solutions: vi.fn().mockResolvedValue([]) },
}))

import i18n from '@/lib/i18n'
import { RequireAnyCapability, RequireCapability } from './RequireCapability'

function renderGuard(guard: React.ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/vehicles']}>{guard}</MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(async () => {
  state.granted = new Set()
  state.scoped = null
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

describe('RequireCapability', () => {
  it('renders the page for someone who holds the capability', () => {
    state.granted.add('vehicles.view')
    renderGuard(<RequireCapability cap="vehicles.view"><div>Protected content</div></RequireCapability>)
    expect(screen.getByText('Protected content')).toBeVisible()
  })

  it('offers only the pages the account can open, and no request action', async () => {
    state.granted = new Set(['employees.view', 'leaves.view'])
    renderGuard(<RequireCapability cap="vehicles.view"><div>Protected content</div></RequireCapability>)

    expect(await screen.findByRole('heading', { level: 1, name: "This page isn't available" })).toBeVisible()
    expect(screen.queryByText('Protected content')).not.toBeInTheDocument()
    const pages = within(screen.getByRole('navigation', { name: 'Your pages' })).getAllByRole('link')
    expect(pages.map((link) => link.getAttribute('href'))).toEqual(['/employees', '/leaves'])
    expect(screen.queryByRole('button', { name: /request/i })).not.toBeInTheDocument()
  })

  it('answers the likely questions first', async () => {
    renderGuard(<RequireAnyCapability caps={['books.edit', 'books.author']}><div>Protected content</div></RequireAnyCapability>)
    const faq = await screen.findByRole('region', { name: 'Frequently asked questions' })
    expect(within(faq).getAllByRole('group')[0]).toHaveTextContent('Why isn’t a page available?')
  })

  it('leaves the page list out for a scoped role, which has its own menu', async () => {
    state.scoped = 'fleet_reporter'
    state.granted = new Set(['employees.view'])
    renderGuard(<RequireCapability cap="vehicles.view"><div>Protected content</div></RequireCapability>)
    expect(await screen.findByRole('link', { name: 'Go to Dashboard' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
  })
})
