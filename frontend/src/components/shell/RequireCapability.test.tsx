import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  granted: new Set<string>(), scoped: null as string | null, retry: undefined as (() => void) | undefined,
}))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (capability: string) => state.granted.has(capability), isLoading: false, retry: state.retry }),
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
  state.retry = undefined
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

  it('asks to try again, instead of calling the page unavailable, when the permissions never arrived', async () => {
    state.retry = vi.fn()
    renderGuard(<RequireCapability cap="vehicles.view"><div>Protected content</div></RequireCapability>)
    expect(await screen.findByRole('heading', { level: 1, name: "This page couldn't load" })).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(state.retry).toHaveBeenCalledOnce()
  })

  it('answers the likely questions first', async () => {
    renderGuard(<RequireAnyCapability caps={['books.edit', 'books.author']}><div>Protected content</div></RequireAnyCapability>)
    const faq = await screen.findByRole('region', { name: 'Frequently asked questions' })
    expect(within(faq).getAllByRole('group')[0]).toHaveTextContent('Why isn’t a page available?')
  })

  it("lists a scoped role's own menu, whatever else it holds", async () => {
    state.scoped = 'fleet_reporter'
    state.granted = new Set(['employees.view'])
    renderGuard(<RequireCapability cap="vehicles.view"><div>Protected content</div></RequireCapability>)
    const pages = within(await screen.findByRole('navigation', { name: 'Your pages' })).getAllByRole('link')
    expect(pages.map((link) => link.getAttribute('href'))).toEqual(['/services', '/books'])
  })
})
