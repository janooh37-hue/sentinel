import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const capabilityState = vi.hoisted(() => ({ denied: new Set<string>() }))

vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: new Set(),
    isLoading: false,
    has: (capability: string) => !capabilityState.denied.has(capability),
  }),
}))
vi.mock('@/lib/api', () => ({
  api: { getSettings: vi.fn().mockResolvedValue({ theme: 'light', font_scale: 16 }) },
}))
// Utility widgets own their own queries/streams; the header only has to place them.
vi.mock('@/components/intake/IntakeLauncher', () => ({
  IntakeLauncher: () => <button type="button">intake</button>,
}))
vi.mock('@/components/shell/EmailBasketTray', () => ({
  EmailBasketTray: () => <button type="button">baskets</button>,
}))
vi.mock('@/components/shell/GatewayIndicator', () => ({
  GatewayIndicator: () => <span>gateway</span>,
}))
vi.mock('@/components/shell/NavBellPopover', () => ({
  NavBellPopover: () => <button type="button">bell</button>,
}))
vi.mock('@/components/shell/AccountMenu', () => ({
  AccountMenu: () => <button type="button">account</button>,
}))

import { TopNav } from '@/components/shell/TopNav'

function renderNav() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <TopNav onLock={vi.fn()} onOpenSettings={vi.fn()} onSignOut={vi.fn()} />
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  capabilityState.denied.clear()
})

describe('TopNav', () => {
  it('keeps everyday work one click away and lets operators find other sections by name', async () => {
    renderNav()
    const user = userEvent.setup()
    const nav = within(screen.getByRole('navigation', { name: 'Menu' }))
    expect(nav.getByRole('link', { name: 'Records' })).toHaveAttribute('href', '/books')
    const opener = screen.getByRole('button', { name: 'All sections' })
    await user.click(opener)
    const drawer = within(screen.getByRole('dialog'))
    await user.type(drawer.getByRole('searchbox'), 'veh')
    expect(drawer.getByRole('link', { name: 'Vehicles' })).toHaveAttribute('href', '/vehicles')
    expect(drawer.queryByRole('link', { name: 'Records' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(opener).toHaveFocus()
  })

  it('shows Services without Duty Locations when a cover manager cannot open permanent transfers or the directory', () => {
    for (const cap of ['employees.view', 'documents.generate', 'books.view', 'documents.duty_transfer', 'workforce.people.view']) {
      capabilityState.denied.add(cap)
    }
    renderNav()

    expect(screen.queryByRole('link', { name: 'Duty Locations' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Services' })).toHaveAttribute('href', '/services')
    expect(screen.queryByRole('link', { name: 'Employees' })).not.toBeInTheDocument()
  })

  it('shows Duty Locations instead of Employees when a permanent-transfer user lacks employees.view', () => {
    capabilityState.denied.add('employees.view')
    renderNav()

    expect(screen.getByRole('link', { name: 'Duty Locations' })).toHaveAttribute('href', '/duty-locations')
    expect(screen.queryByRole('link', { name: 'Employees' })).not.toBeInTheDocument()
  })

  it('shows Services for a Friday view-only user without document access', () => {
    for (const cap of [
      'documents.generate', 'books.view', 'workforce.people.view',
      'workforce.duty_cover.manage', 'friday_duty.manage',
    ]) {
      capabilityState.denied.add(cap)
    }
    renderNav()

    expect(screen.getByRole('link', { name: 'Services' })).toHaveAttribute('href', '/services')
  })

  it('shows Services and Books Ledger without Records for a Books Ledger document creator', () => {
    capabilityState.denied.add('books.view')
    capabilityState.denied.add('ledger.view')
    renderNav()

    expect(screen.queryByRole('link', { name: 'Records' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Email' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Services' })).toHaveAttribute('href', '/services')
    expect(screen.getByRole('link', { name: 'Books Ledger' })).toHaveAttribute('href', '/ledger')
  })

  it('shows both Books Ledger and Email with their own capabilities', () => {
    renderNav()

    expect(screen.getByRole('link', { name: 'Books Ledger' })).toHaveAttribute('href', '/ledger')
    expect(screen.getByRole('link', { name: 'Email' })).toHaveAttribute('href', '/email')
  })

  it('keeps utilities available alongside navigation', () => {
    renderNav()
    for (const name of ['intake', 'baskets', 'bell', 'account']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Settings' })).toBeInTheDocument()
  })

  it('hides the settings utility without settings.view', () => {
    capabilityState.denied.add('settings.view')
    renderNav()

    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument()
  })

  it.each([
    { caps: [], visible: false },
    { caps: ['uniform.view'], visible: true },
    { caps: ['store.view'], visible: true },
    { caps: ['armory.view'], visible: true },
    { caps: ['armory.edit'], visible: false },
  ])('shows Assets only with a viewable section: $caps', async ({ caps, visible }) => {
    for (const capability of ['store.view', 'uniform.view', 'armory.view']) {
      if (!caps.includes(capability)) capabilityState.denied.add(capability)
    }
    renderNav()

    await userEvent.click(screen.getByRole('button', { name: 'All sections' }))
    const link = screen.queryByRole('link', { name: 'Assets' })
    if (visible) {
      expect(link).toHaveAttribute('href', '/holdings')
    } else {
      expect(link).not.toBeInTheDocument()
    }
  })
})
