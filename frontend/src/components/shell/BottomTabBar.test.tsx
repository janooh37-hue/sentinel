import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, useLocation } from 'react-router-dom'

import i18n from '@/lib/i18n'
import { useCapabilities } from '@/lib/useCapabilities'

import { BottomTabBar } from './BottomTabBar'
import { NAV_SLOTS_STORAGE_KEY } from './navCustomization'

vi.mock('./useWaitingSignals', () => ({
  useWaitingSignals: () => ({ approvals: 4 }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: vi.fn(),
}))
const mockApprovalSummary = vi.fn()
vi.mock('@/lib/useApprovalSummary', () => ({
  useApprovalSummary: () => ({ data: mockApprovalSummary() }),
}))

const mockUseCapabilities = vi.mocked(useCapabilities)

function LocationProbe(): React.JSX.Element {
  const location = useLocation()
  return <output data-testid="location">{location.pathname}</output>
}

function renderDock(): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <BottomTabBar />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function openTools(): void {
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
}

function enterEditMode(slotLabel: string): void {
  openTools()
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit' }))
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Menu' })).getByRole('button', { name: slotLabel }))
}

beforeEach(async () => {
  localStorage.clear()
  await i18n.changeLanguage('en')
  mockUseCapabilities.mockReturnValue({
    capabilities: new Set(),
    has: () => true,
    isLoading: false,
  })
  mockApprovalSummary.mockReturnValue({ can_view_sent: true, available_received_kinds: ['approver'] })
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.clearAllMocks()
})

describe('BottomTabBar', () => {
  it('renders the four default tabs and the More button', () => {
    renderDock()

    const navigation = screen.getByRole('navigation', { name: 'Menu' })
    for (const label of ['Home', 'Staff', 'Services', 'Records']) {
      expect(within(navigation).getByRole('link', { name: label })).toBeInTheDocument()
    }
    expect(within(navigation).getByRole('button', { name: 'More' })).toBeInTheDocument()
  })

  it('never falls back to a denied default destination', () => {
    mockUseCapabilities.mockReturnValue({
      capabilities: new Set(),
      has: () => false,
      isLoading: false,
    })
    renderDock()

    const navigation = screen.getByRole('navigation', { name: 'Menu' })
    expect(within(navigation).getAllByRole('link')).toHaveLength(1)
    expect(within(navigation).getByRole('link', { name: 'Home' })).toBeVisible()
    expect(within(navigation).getByRole('button', { name: 'More' })).toBeInTheDocument()
    for (const denied of ['Staff', 'Services', 'Records']) {
      expect(within(navigation).queryByRole('link', { name: denied })).not.toBeInTheDocument()
    }
  })

  it.each([
    ['workforce.duty_cover.manage'],
    ['friday_duty.view'],
    ['friday_duty.manage'],
  ])('keeps Services in the phone dock for %s alone', (capability) => {
    const caps = new Set([capability])
    mockUseCapabilities.mockReturnValue({
      capabilities: caps,
      has: (cap) => caps.has(cap),
      isLoading: false,
    })
    renderDock()

    const navigation = screen.getByRole('navigation', { name: 'Menu' })
    const link = within(navigation).getByRole('link', { name: 'Services' })
    fireEvent.click(link)
    expect(screen.getByTestId('location')).toHaveTextContent('/services')
  })

  it.each([
    { caps: [], visible: false },
    { caps: ['uniform.view'], visible: true },
    { caps: ['store.view'], visible: true },
    { caps: ['armory.view'], visible: true },
    { caps: ['armory.edit'], visible: false },
  ])('gates persisted Assets slots and the picker consistently: $caps', ({ caps, visible }) => {
    localStorage.setItem(
      NAV_SLOTS_STORAGE_KEY,
      JSON.stringify({ v: 1, ids: ['sec:/', 'sec:/holdings', 'sec:/services', 'sec:/books'] }),
    )
    mockUseCapabilities.mockReturnValue({
      capabilities: new Set(caps),
      has: (capability) => caps.includes(capability),
      isLoading: false,
    })
    renderDock()

    const navigation = screen.getByRole('navigation', { name: 'Menu' })
    const link = within(navigation).queryByRole('link', { name: 'Assets' })
    if (visible) {
      expect(link).toHaveAttribute('href', '/holdings')
    } else {
      expect(link).not.toBeInTheDocument()
    }

    openTools()
    const entry = within(screen.getByRole('dialog')).queryByRole('button', { name: 'Assets' })
    if (visible) {
      expect(entry).toBeVisible()
      fireEvent.click(entry!)
      expect(screen.getByTestId('location')).toHaveTextContent('/holdings')
    } else {
      expect(entry).not.toBeInTheDocument()
    }
  })

  it('omits denied waiting signals from the customization picker', () => {
    mockUseCapabilities.mockReturnValue({
      capabilities: new Set(),
      has: () => false,
      isLoading: false,
    })
    mockApprovalSummary.mockReturnValue({ can_view_sent: false, available_received_kinds: [] })
    renderDock()

    enterEditMode('Home')
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByRole('button', { name: 'Approvals' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Signed copies due' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Unread' })).not.toBeInTheDocument()
  })

  it('offers the approvals signal to a review-only user lacking books.approve', () => {
    mockUseCapabilities.mockReturnValue({
      capabilities: new Set(),
      has: () => false,
      isLoading: false,
    })
    mockApprovalSummary.mockReturnValue({ can_view_sent: false, available_received_kinds: ['reviewer'] })
    renderDock()

    enterEditMode('Home')
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Approvals' })).toBeInTheDocument()
  })

  it('edits the original persisted slot when denied slots compact the rendered dock', () => {
    localStorage.setItem(
      NAV_SLOTS_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        ids: ['sec:/', 'sec:/employees', 'sig:approvals', 'sec:/books'],
      }),
    )
    mockUseCapabilities.mockReturnValue({
      capabilities: new Set(['books.view', 'books.approve', 'books.edit']),
      has: (capability) => ['books.view', 'books.approve', 'books.edit'].includes(capability),
      isLoading: false,
    })
    renderDock()

    enterEditMode('Approvals')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Signed copies due' }))

    const stored = JSON.parse(localStorage.getItem(NAV_SLOTS_STORAGE_KEY) ?? '')
    expect(stored.ids[1]).toBe('sec:/employees')
    expect(stored.ids[2]).toBe('sig:scanback')
  })

  it('opens the tools sheet on More without navigating', () => {
    renderDock()

    openTools()

    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('location')).toHaveTextContent('/')
  })

  it('navigates to a tapped entry and closes the sheet', () => {
    renderDock()

    openTools()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Records' }))

    expect(screen.getByTestId('location')).toHaveTextContent('/books')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('places a waiting signal into the held slot and shows its live badge', () => {
    renderDock()

    enterEditMode('Staff')
    const dialog = screen.getByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approvals' }))

    const stored = JSON.parse(localStorage.getItem(NAV_SLOTS_STORAGE_KEY) ?? '')
    expect(stored.ids[1]).toBe('sig:approvals')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))

    const navigation = screen.getByRole('navigation', { name: 'Menu' })
    expect(within(navigation).getByText('Approvals')).toBeInTheDocument()
    expect(within(navigation).getByText('4')).toBeInTheDocument()
  })

  it('resets the selected slot without taking over the other dock controls', () => {
    localStorage.setItem(
      NAV_SLOTS_STORAGE_KEY,
      JSON.stringify({ v: 1, ids: ['sec:/', 'sig:approvals', 'sec:/services', 'sec:/books'] }),
    )
    renderDock()

    enterEditMode('Approvals')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reset slot' }))
    expect(within(screen.getByRole('navigation')).getByRole('button', { name: 'Staff', pressed: true })).toBeVisible()
  })

  it('closes customization and restores focus to More when Done is tapped', async () => {
    renderDock()

    enterEditMode('Staff')
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'More' })).toHaveFocus())
  })
})


it('locks main/PTR scrolling while More is open, allows dock edits, and restores on swipe dismissal', () => {
  const main = document.createElement('main')
  main.id = 'main-content'
  main.style.overflow = 'auto'
  const scroller = document.createElement('div')
  scroller.dataset.ptrScroller = ''
  scroller.style.overflow = 'scroll'
  main.append(scroller)
  document.body.append(main)
  const originalBodyOverflow = document.body.style.overflow
  try {
    renderDock()
    openTools()
    expect(main.style.overflow).toBe('hidden')
    expect(scroller.style.overflow).toBe('hidden')
    expect(main).toHaveAttribute('inert')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Edit' }))
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button', { name: 'Staff' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    const header = screen.getByRole('dialog').querySelector('header')!
    fireEvent.touchStart(header, { touches: [{ identifier: 1, clientX: 100, clientY: 100 }] })
    fireEvent.touchEnd(header, { changedTouches: [{ identifier: 1, clientX: 105, clientY: 180 }] })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(main.style.overflow).toBe('auto')
    expect(scroller.style.overflow).toBe('scroll')
    expect(main).not.toHaveAttribute('inert')
    expect(document.body.style.overflow).toBe(originalBodyOverflow)
  } finally { main.remove() }
})
