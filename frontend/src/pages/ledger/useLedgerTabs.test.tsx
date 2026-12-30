import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import '@/lib/i18n'

const allowed = vi.hoisted(() => new Set<string>())
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ capabilities: allowed, isLoading: false, has: (cap: string) => allowed.has(cap) }),
}))

import { useLedgerTabs } from './useLedgerTabs'

function Page({ name }: { name: string }): React.JSX.Element {
  return <>{useLedgerTabs()}<h1>{name}</h1></>
}

function open(path: string) {
  const router = createMemoryRouter([
    { path: '/ledger', element: <Page key="books" name="books page" /> },
    { path: '/ledger/email', element: <Page key="email" name="email page" /> },
  ], { initialEntries: [path] })
  render(<RouterProvider router={router} />)
  return router
}

beforeEach(() => {
  allowed.clear()
  for (const cap of ['books.ledger', 'ledger.view']) allowed.add(cap)
})
afterEach(async () => {
  cleanup()
  await act(() => i18n.changeLanguage('en'))
})

describe('Ledger tabs', () => {
  it('switches between the two tabs of one place and keeps keyboard focus on them', async () => {
    const router = open('/ledger')
    expect(screen.getByRole('link', { name: 'Books Ledger' })).toHaveAttribute('aria-current', 'page')

    await userEvent.click(screen.getByRole('link', { name: 'Email' }))

    expect(router.state.location.pathname).toBe('/ledger/email')
    expect(await screen.findByRole('heading', { name: 'email page' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'Email' })).toHaveFocus()
    expect(screen.getByRole('link', { name: 'Books Ledger' })).not.toHaveAttribute('aria-current')
  })

  it.each([
    ['ledger.view', '/ledger', 'books page'],
    ['books.ledger', '/ledger/email', 'email page'],
  ])('shows no tabs without %s', (hidden, path, name) => {
    allowed.delete(hidden)
    open(path)
    expect(screen.getByRole('heading', { name })).toBeVisible()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('calls the place and its main tab المراسلات in Arabic', async () => {
    await act(() => i18n.changeLanguage('ar'))
    open('/ledger')
    expect(screen.getByRole('navigation', { name: 'المراسلات' })).toBeVisible()
    expect(screen.getByRole('link', { name: 'المراسلات' })).toHaveAttribute('href', '/ledger')
    expect(screen.getByRole('link', { name: 'البريد الإلكتروني' })).toHaveAttribute('href', '/ledger/email')
  })
})
