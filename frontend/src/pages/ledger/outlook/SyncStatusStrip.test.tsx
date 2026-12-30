import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { SyncStatusStrip } from './SyncStatusStrip'

const caps = vi.hoisted(() => ({ canManage: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => caps.canManage && cap === 'email.manage' }),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

function renderStrip() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SyncStatusStrip status={{ enabled: true, syncing: false, last_sync_error: null, last_synced_at: null } as never} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  caps.canManage = true
})

describe('SyncStatusStrip mailbox management gate', () => {
  it('is absent without email.manage', () => {
    caps.canManage = false
    const { container } = renderStrip()
    expect(container).toBeEmptyDOMElement()
  })

  it('shows the sync control with email.manage', () => {
    renderStrip()
    expect(screen.getByRole('button', { name: 'ledger.outlook.sync.syncNow' })).toBeInTheDocument()
  })
})
