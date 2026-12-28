import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { EmailBasketTray } from './EmailBasketTray'

const state = vi.hoisted(() => ({ allowed: new Set<string>() }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => state.allowed.has(cap) }),
}))
vi.mock('@/hooks/useEmailBasket', () => ({
  useEmailBasket: () => ({
    baskets: {},
    remove: vi.fn(),
    clear: vi.fn(),
    totalCount: 1,
  }),
}))
vi.mock('@/lib/messageTemplates', () => ({
  useDraftTemplates: () => ({ data: { overrides: {} } }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}))

function renderTray() {
  return render(
    <MemoryRouter>
      <EmailBasketTray />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  state.allowed = new Set(['ledger.view', 'ledger.send'])
})

describe('EmailBasketTray sending gate', () => {
  it.each(['ledger.send', 'ledger.view'])('is absent without %s', (missing) => {
    state.allowed.delete(missing)
    renderTray()
    expect(screen.queryByRole('button', { name: 'basket.tray.title' })).not.toBeInTheDocument()
  })

  it('shows the tray when both ledger.send and ledger.view are present', () => {
    renderTray()
    expect(screen.getByRole('button', { name: 'basket.tray.title' })).toBeInTheDocument()
  })
})
