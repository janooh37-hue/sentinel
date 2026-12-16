import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AccountMenu } from '@/components/shell/AccountMenu'
import { NavDrawer } from '@/components/shell/NavDrawer'
import { api, type NotificationCounts, type SessionUser } from '@/lib/api'
import { FEEDBACK_MANAGE_CAP, FEEDBACK_MINE_KEY, feedbackApi, type FeedbackMineItem } from '@/lib/feedback'
import i18n from '@/lib/i18n'

import { FeedbackFormHost } from './FeedbackFormHost'
import { closeFeedbackForm } from './feedbackFormStore'

const session = vi.hoisted(() => ({
  user: null as SessionUser | null,
  status: 'authed' as const,
}))
const capabilities = vi.hoisted(() => ({ held: new Set<string>() }))

vi.mock('@/lib/authContext', async () => {
  // The mock factory is hoisted above the static imports, so React must load inside it.
  const { createContext } = await import('react')
  return { AUTH_KEY: ['auth-me'], AuthContext: createContext(session), useAuth: () => session }
})
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({
    capabilities: capabilities.held,
    isLoading: false,
    has: (cap: string) => capabilities.held.has(cap),
  }),
}))
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const USER: SessionUser = {
  id: 7,
  email: 'officer@example.test',
  employee_id: 'G-1007',
  name_en: 'Officer',
  name_ar: 'ضابط',
  position: null,
  department: null,
  photo_url: null,
  role: 'operator',
  scoped_role: null,
  status: 'active',
  is_admin: false,
  is_manager: false,
  has_signature: false,
  idle_lock_seconds: 1800,
  lock_layout: 'band',
}

const UNREAD_ITEM: FeedbackMineItem = {
  version: 1,
  category: 'general',
  confirmed_at: null,
  id: 3,
  ref: 'FB-0003',
  kind: 'problem',
  summary: 'Save fails',
  status: 'planned',
  closure_reason: null,
  stops_work: false,
  created_at: '2026-12-01T08:00:00',
  activity_at: '2026-12-02T08:00:00',
  unread: true,
  tracked_with_related: false,
}

const ROLES = [
  { label: 'a normal user', scoped_role: null },
  { label: 'an inmate reporter', scoped_role: 'inmate_reporter' },
  { label: 'a fleet reporter', scoped_role: 'fleet_reporter' },
] as const

function Location(): React.JSX.Element {
  return <output data-testid="location">{useLocation().pathname}</output>
}

function renderWith(ui: React.ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })): QueryClient {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/books/42']}>
        {ui}
        <FeedbackFormHost />
        <Location />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

async function openAccountMenu(): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: /officer@example\.test/ }))
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  session.user = { ...USER }
  capabilities.held = new Set()
  vi.spyOn(api, 'getEmailAccount').mockResolvedValue(null)
  vi.spyOn(feedbackApi, 'listMine').mockResolvedValue([])
  vi.spyOn(feedbackApi, 'solutions').mockResolvedValue([])
})
afterEach(() => {
  closeFeedbackForm()
  cleanup()
  vi.restoreAllMocks()
})

describe.each(ROLES)('Help & feedback for $label', ({ scoped_role }) => {
  beforeEach(() => {
    session.user = { ...USER, scoped_role }
  })

  it.each([false, true])('offers the three kinds and My feedback in the account menu (phone: %s)', async (phone) => {
    renderWith(<AccountMenu onLock={vi.fn()} phone={phone} />)
    await openAccountMenu()

    const entry = screen.getByRole('button', { name: 'Help & feedback' })
    expect(entry).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(entry)
    expect(entry).toHaveAttribute('aria-expanded', 'true')
    for (const name of ['Report a problem', 'Suggest an improvement', 'Ask how to do something', 'My feedback']) {
      expect(screen.getByRole('button', { name })).toBeVisible()
    }

    await userEvent.click(screen.getByRole('button', { name: 'Suggest an improvement' }))
    expect(await screen.findByRole('dialog', { name: 'Suggest an improvement' })).toBeVisible()
    expect(screen.getByRole('radio', { name: i18n.t('feedback.form.idea') })).toBeChecked()
  })

  it('limits record suggestions to the full shell even with Records access', async () => {
    capabilities.held.add('books.view')
    renderWith(<AccountMenu onLock={vi.fn()} />)
    await openAccountMenu()
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.entry.title') }))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.entry.helpQuestion') }))
    expect(screen.getByRole('textbox', { name: /Summary/ })).toHaveAttribute('placeholder', i18n.t('feedback.form.summaryExample_help_question'))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.browse') }))
    await userEvent.type(await screen.findByRole('searchbox'), 'كيف يمكنني إرسال كتاب موجّه؟')
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.assist') }))
    const answer = screen.queryByText(i18n.t('feedback.faq.send.a'))
    if (scoped_role) {
      expect(answer).not.toBeInTheDocument()
      expect(screen.getByText(i18n.t('feedback.faq.unknown'))).toBeVisible()
    } else {
      expect(answer).toBeVisible()
    }
  })

  it('opens a standalone FAQ from the phone drawer without opening a submission', async () => {
    renderWith(<NavDrawer open onOpenChange={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.entry.title') }))
    await userEvent.click(screen.getByRole('button', { name: i18n.t('feedback.faq.title') }))
    expect(screen.getByTestId('location')).toHaveTextContent('/feedback/faq')
    expect(screen.queryByRole('textbox', { name: /Summary/ })).not.toBeInTheDocument()
  })

  it('opens My feedback from the nav drawer', async () => {
    const onOpenChange = vi.fn()
    renderWith(<NavDrawer open onOpenChange={onOpenChange} />)

    await userEvent.click(screen.getByRole('button', { name: 'Help & feedback' }))
    await userEvent.click(screen.getByRole('button', { name: 'My feedback' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(screen.getByTestId('location')).toHaveTextContent('/feedback')
  })
})

describe('Feedback inbox link', () => {
  it.each([
    { held: [] as string[], visible: false },
    { held: [FEEDBACK_MANAGE_CAP], visible: true },
  ])('renders only with feedback.manage: $held', async ({ held, visible }) => {
    capabilities.held = new Set(held)
    renderWith(<AccountMenu onLock={vi.fn()} />)
    await openAccountMenu()

    const link = screen.queryByRole('button', { name: 'Feedback inbox' })
    if (!visible) {
      expect(link).not.toBeInTheDocument()
      return
    }
    await userEvent.click(link!)
    expect(screen.getByTestId('location')).toHaveTextContent('/feedback-inbox')
  })

  it('never appears in the nav drawer', () => {
    capabilities.held = new Set([FEEDBACK_MANAGE_CAP])
    renderWith(<NavDrawer open onOpenChange={vi.fn()} />)
    expect(screen.queryByText('Feedback inbox')).not.toBeInTheDocument()
  })
})

describe('unread dot', () => {
  it('follows feedback_mine from the bell counts in the normal shell, without fetching them', async () => {
    const counts = vi.spyOn(api, 'getNotificationCounts')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['notifications', 'counts'], { feedback_mine: 1 } as NotificationCounts)
    renderWith(<AccountMenu onLock={vi.fn()} />, client)

    const trigger = screen.getByRole('button', { name: 'officer@example.test, new updates on your feedback' })
    await userEvent.click(trigger)
    const entry = screen.getByRole('button', { name: /Help & feedback/ })
    expect(within(entry).getByText('New updates')).toBeInTheDocument()
    expect(counts).not.toHaveBeenCalled()
    expect(feedbackApi.listMine).not.toHaveBeenCalled()
  })

  it('shows no dot when nothing is unread', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['notifications', 'counts'], { feedback_mine: 0 } as NotificationCounts)
    renderWith(<AccountMenu onLock={vi.fn()} />, client)
    await openAccountMenu()
    expect(screen.queryByText('New updates')).not.toBeInTheDocument()
  })

  it.each(['inmate_reporter', 'fleet_reporter'] as const)('reads the own list for the %s, who has no counts route', async (scoped_role) => {
    session.user = { ...USER, scoped_role }
    vi.mocked(feedbackApi.listMine).mockResolvedValue([UNREAD_ITEM])
    const client = renderWith(<NavDrawer open onOpenChange={vi.fn()} />)

    const entry = await screen.findByRole('button', { name: /Help & feedback.*New updates/ })
    await userEvent.click(entry)
    expect(within(screen.getByRole('button', { name: /My feedback/ })).getByText('New updates')).toBeInTheDocument()
    expect(client.getQueryData(FEEDBACK_MINE_KEY)).toEqual([UNREAD_ITEM])
  })
})
