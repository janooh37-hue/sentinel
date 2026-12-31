import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'

import i18n from '@/lib/i18n'
import { WorkingCopies } from './WorkingCopies'

vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ status: 'authed', user: { id: 1 } }) }))
// The author of the paper: Books Ledger and submitting, without books.edit.
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => ['books.ledger', 'books.submit', 'books.author'].includes(cap) }) }))

afterEach(() => { vi.restoreAllMocks() })

it.each([true, false])('offers publication exactly when the server allows it (%s)', async (can_publish) => {
  const version = { number: 2, size: 1, editor: { id: 2, name: 'Supervisor', name_ar: null }, created_at: '2026-12-30T10:00:00Z' }
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    post_revision: 3, sources: [],
    copies: [{
      id: 5, source: { book_id: 7, version_id: 8, version_no: 1, ref: '1/15/2' }, can_edit: false, can_publish, publish_blocked: null,
      linked: true, versions: [version], reviews: [], published_version_no: null, published_version_id: null,
    }],
  }))
  render(
    <QueryClientProvider client={new QueryClient()}><MemoryRouter><WorkingCopies postId={42} onChange={() => undefined} /></MemoryRouter></QueryClientProvider>,
  )
  await screen.findByText('1/15/2')
  expect(screen.queryAllByRole('button', { name: i18n.t('ledger.copies.prepare') })).toHaveLength(can_publish ? 1 : 0)
})
