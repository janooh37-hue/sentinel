import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ApiModule from '@/lib/api'
import type * as AuthContextModule from '@/lib/authContext'
import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { ApplicationPage } from './ApplicationPage'

vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return { ...actual, api: { ...actual.api, listTemplates: vi.fn(), getSettings: vi.fn(), getTemplateFields: vi.fn() } }
})
vi.mock('@/lib/authContext', async (importOriginal) => ({
  ...(await importOriginal<typeof AuthContextModule>()),
  useAuth: () => ({ user: { id: 1 }, status: 'authed' }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ isLoading: false, has: () => true }),
}))
vi.mock('@/lib/useIdentity', () => ({ useIdentity: () => ({ isAdmin: false }) }))
vi.mock('@/lib/useKeyboardShortcuts', () => ({ useShortcutAction: vi.fn() }))
vi.mock('@/hooks/useEmailBasket', () => ({ useEmailBasket: () => ({ baskets: [] }) }))

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}{location.search}</output>
}

function renderServices(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createMemoryRouter(
    [{
      element: <><Outlet /><LocationProbe /></>,
      children: [
        { path: '/services/temporary-duty-cover', element: <Outlet /> },
        { path: '/services/:slug?', element: <ApplicationPage /> },
      ],
    }],
    { initialEntries: [entry] },
  )
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return router
}

function template(id: string): Record<string, unknown> {
  return { id, name_en: id, name_ar: id, category: 'admin', notifies_employee: false, has_code: true }
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  void i18n.changeLanguage('en')
  vi.mocked(api.listTemplates).mockResolvedValue({
    items: ['Inmate Conduct Violations', 'General Book', 'Brand New Form'].map(template),
  } as never)
  vi.mocked(api.getSettings).mockResolvedValue({ sms_autosend_enabled: false } as never)
  vi.mocked(api.getTemplateFields).mockResolvedValue(
    { meta: {}, needs_manager: false, needs_submitter: false, fields: [], attachment_slots: [] } as never,
  )
})

describe('Services directory', () => {
  it('opens directly on permitted services with every folder expanded', async () => {
    renderServices('/services')

    // Inmates: the form plus its two split-out entry modes (import + monthly stats).
    expect(await screen.findByRole('button', { name: /Inmates.*3 services/, expanded: true })).toBeVisible()
    expect(screen.getByRole('button', { name: /General Book/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Monthly statistics/ })).toBeVisible()
  })

  it('collapses and expands a folder from its header, keeping its count visible', async () => {
    const user = userEvent.setup()
    renderServices('/services')

    const header = await screen.findByRole('button', { name: /Inmates.*3 services/, expanded: true })
    await user.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(header).toHaveTextContent('3 services')
    expect(screen.queryByRole('button', { name: /Monthly statistics/ })).not.toBeInTheDocument()
    // Other folders stay open, and the URL is not a folder link.
    expect(screen.getByRole('button', { name: /General Book/ })).toBeVisible()
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/services$/)

    header.focus()
    await user.keyboard('{Enter}')
    expect(header).toHaveAttribute('aria-expanded', 'true')
    const panel = document.getElementById(header.getAttribute('aria-controls') ?? '')
    expect(within(panel!).getByRole('button', { name: /Monthly statistics/ })).toBeVisible()

    await user.keyboard(' ')
    expect(header).toHaveAttribute('aria-expanded', 'false')
  })

  it('remembers a collapsed folder when the directory opens again', async () => {
    const user = userEvent.setup()
    renderServices('/services')
    await user.click(await screen.findByRole('button', { name: /Administration/, expanded: true }))
    cleanup()
    renderServices('/services')

    expect(await screen.findByRole('button', { name: /Administration/, expanded: false })).toBeVisible()
    expect(screen.queryByRole('button', { name: /General Book/ })).not.toBeInTheDocument()
  })

  it('never hides search results behind a collapsed folder', async () => {
    const user = userEvent.setup()
    renderServices('/services')
    await user.click(await screen.findByRole('button', { name: /Administration/, expanded: true }))

    await user.type(screen.getByRole('searchbox'), 'general')
    expect(await screen.findByRole('button', { name: /General Book/ })).toBeVisible()
  })

  it('keeps group links as a filtered folder view', async () => {
    const user = userEvent.setup()
    renderServices('/services?group=administration')

    expect(await screen.findByRole('button', { name: /General Book/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Monthly statistics/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'All services' }))
    expect(screen.getByTestId('location')).toHaveTextContent(/^\/services$/)
  })

  it('collapses a folder in Arabic with its Arabic count', async () => {
    await i18n.changeLanguage('ar')
    const user = userEvent.setup()
    renderServices('/services')

    const header = await screen.findByRole('button', { name: /النزلاء.*3 خدمات/, expanded: true })
    await user.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'false')
    expect(header).toHaveTextContent('3 خدمات')
  })

  it('lists a template no folder claims under Other so it is never invisible', async () => {
    renderServices('/services')

    expect(await screen.findByRole('button', { name: /Other.*1 service/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Brand New Form/ })).toBeVisible()
  })

  it('searches across every folder', async () => {
    renderServices('/services?q=general')

    expect(await screen.findByRole('button', { name: /General Book/ })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Inmates/ })).toBeNull()
  })

  it('opens the signed-violation import and the monthly statistics as their own services', async () => {
    const user = userEvent.setup()
    renderServices('/services?group=inmates')

    await user.click(await screen.findByRole('button', { name: new RegExp(i18n.t('application.importSignedViolation')) }))
    expect(screen.getByTestId('location')).toHaveTextContent('/services/inmate_conduct_violations?mode=upload')
  })

  it('opens temporary cover from its folder and restores the folder on browser Back', async () => {
    const user = userEvent.setup()
    const router = renderServices('/services?group=leave')

    await user.click(await screen.findByRole('button', { name: /Temporary duty cover/ }))

    expect(screen.getByTestId('location')).toHaveTextContent('/services/temporary-duty-cover')
    await act(() => router.navigate(-1))
    expect(screen.getByTestId('location')).toHaveTextContent('/services?group=leave')
    expect(await screen.findByRole('button', { name: /Temporary duty cover/ })).toBeVisible()
  })
})

describe('Service search', () => {
  it.each([
    ['word letter', /General Book/],
    ['رفع موقّعة', /Import Signed Violation/],
    ['register monthly', /Monthly statistics/],
    ['غياب', /Employee Absence/],
  ] as const)('matches a task across groups: %s', async (query, name) => {
    renderServices('/services?group=administration&q=' + encodeURIComponent(query))
    expect(await screen.findByRole('button', { name })).toBeVisible()
    expect(screen.queryByRole('button', { name: /Brand New Form/ })).not.toBeInTheDocument()
  })
})
