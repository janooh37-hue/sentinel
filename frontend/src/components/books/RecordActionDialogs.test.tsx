import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, type BookRead } from '@/lib/api'
import { FileInFolderDialog } from './FileInFolderDialog'
import { LinkedRecordsDialog } from './LinkedRecordsDialog'
import { TrackDeliveryDialog } from './TrackDeliveryDialog'

vi.mock('@/lib/authContext', () => ({
  useAuth: () => ({ user: { id: 7, role: 'operator', scoped_role: null } }),
}))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: () => true }),
}))
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() },
}))

const BOOK: BookRead = {
  id: 12,
  ref_number: 'GS-0012',
  category_id: 'GS',
  subject: 'Original subject',
  direction: 'outgoing',
  stamp_style: null,
  approval_state: 'none',
  created_at: '2026-07-01T00:00:00Z',
  deleted_at: null,
  priority: 'Normal',
  is_draft: true,
  voided_at: null,
  edit_session: null,
  classification_code: '1/1',
  is_word_book: false,
  service_id: 'General Book',
  versions: [],
  doc_manager_has_signature: false,
  current_template_id: null,
  included_papers_revision: 0,
  included_papers_fixed_page_count: 0,
  included_papers_total_page_count: 0,
  access_scope: 'full',
  can_write: true, can_author: true,
  can_sign: false,
  can_review: false,
  confidentiality: 'general',
  can_send: true,
  can_change_confidentiality: true,
  can_forward_to_branch: false,
  can_rebuild_vehicle_letter: false,
}

function mount(node: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  return {
    qc,
    view: render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>{node}</MemoryRouter>
      </QueryClientProvider>,
    ),
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

afterEach(cleanup)

describe('FileInFolderDialog', () => {
  it('lists personal and team folders, uses the non-ellipsis title and toggles filing', async () => {
    vi.spyOn(api, 'listBookFolders').mockResolvedValue([
      {
        id: 1, name: 'My Folder', team: false, count: 1, has_book: false, can_manage: true, retains_audience: false,
        created_by_name: null, created_by_name_ar: null, everyone: false, shared_users: [], shared_departments: [],
      },
      {
        id: 2, name: 'Team Folder', team: true, count: 2, has_book: true, can_manage: true, retains_audience: false,
        created_by_name: null, created_by_name_ar: null, everyone: true, shared_users: [], shared_departments: [],
      },
    ])
    const add = vi.spyOn(api, 'addBookToFolder').mockResolvedValue(undefined)
    const remove = vi.spyOn(api, 'removeBookFromFolder').mockResolvedValue(undefined)

    mount(<FileInFolderDialog bookId={12} bookRef="GS-0012" open onOpenChange={vi.fn()} />)

    expect(screen.getByRole('dialog', { name: 'File in folder' })).toBeVisible()
    const personalBox = await screen.findByRole('checkbox', { name: 'My Folder' })
    const teamBox = screen.getByRole('checkbox', { name: 'Team Folder' })
    expect(personalBox).not.toBeChecked()
    expect(teamBox).toBeChecked()

    await userEvent.click(personalBox)
    await waitFor(() => expect(add).toHaveBeenCalledWith(12, 1))

    await userEvent.click(teamBox)
    await waitFor(() => expect(remove).toHaveBeenCalledWith(12, 2))
  })
})

describe('TrackDeliveryDialog & LinkedRecordsDialog empty states', () => {
  it('shows non-ellipsis title and empty state in TrackDeliveryDialog when no recipients exist', async () => {
    vi.spyOn(api, 'listBookRecipients').mockResolvedValue([])
    mount(<TrackDeliveryDialog bookId={12} bookRef="GS-0012" open onOpenChange={vi.fn()} />)
    expect(screen.getByRole('dialog', { name: 'Delivery tracking' })).toBeVisible()
    expect(await screen.findByText('Not sent to anyone yet.')).toBeVisible()
  })

  it('shows non-ellipsis title and empty state in LinkedRecordsDialog when no linked records exist', async () => {
    vi.spyOn(api, 'getBookThread').mockResolvedValue([])
    mount(<LinkedRecordsDialog book={BOOK} open onOpenChange={vi.fn()} />)
    expect(screen.getByRole('dialog', { name: 'Linked records' })).toBeVisible()
    expect(await screen.findByText('No linked records.')).toBeVisible()
  })
})
