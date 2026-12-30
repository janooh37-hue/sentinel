/**
 * Email account form boundaries: server hydration, custom folders, save
 * payloads, and edits made while loading or saving.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ApiModule from '@/lib/api'
import { api } from '@/lib/api'
import { toast } from '@/lib/toast'
import { useIdentity } from '@/lib/useIdentity'
import { EmailSection } from './EmailSection'

const caps = vi.hoisted(() => ({ canManage: true }))
vi.mock('@/lib/useCapabilities', () => ({
  useCapabilities: () => ({ has: (cap: string) => caps.canManage && cap === 'email.manage' }),
}))

vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof ApiModule>()
  return {
    ...real,
    api: {
      ...real.api,
      getEmailAccount: vi.fn(),
      upsertEmailAccount: vi.fn(),
      testEmailConnection: vi.fn(),
      syncEmail: vi.fn(),
      deleteEmailAccount: vi.fn(),
    },
  }
})
vi.mock('@/lib/useIdentity', () => ({
  useIdentity: vi.fn(),
}))
vi.mock('@/lib/toast', () => ({
  toast: Object.assign(vi.fn(), { loading: vi.fn(() => 'pending-email'), dismiss: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}))
vi.mock('./SignatureSection', () => ({ SignatureSection: () => null }))
vi.mock('@/pages/application/EmployeePicker', () => ({ EmployeePicker: () => <div data-testid="employee-picker" /> }))

const ACCOUNT = {
  email: 'ops@gssg.ae',
  imap_host: 'imap.ionos.com',
  imap_port: 993,
  use_ssl: true,
  username: 'ops@gssg.ae',
  smtp_host: 'smtp.ionos.com',
  smtp_port: 587,
  smtp_use_tls: true,
  sent_folder: 'Sent',
  // A mailbox that does NOT use the default folder name.
  drafts_folder: 'Entwürfe',
  inbox_folder: 'INBOX',
  enabled: true,
  sync_interval_minutes: 5,
  linked_employee_id: 'G-1234',
  id: 1,
  has_password: true,
  last_synced_at: null,
  last_sync_count: 0,
  last_sync_error: null,
}

function renderSection(): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={queryClient}>
      <EmailSection />
    </QueryClientProvider>,
  )
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
  caps.canManage = true
  vi.mocked(useIdentity).mockReturnValue({
    identity: { email: 'me@gssg.ae', linked: true, role: 'admin', is_admin: true, is_manager: false },
    isAdmin: true,
    isLinked: true,
    isManager: false,
    isLoading: false,
  })
  vi.mocked(api.getEmailAccount).mockResolvedValue(ACCOUNT as never)
  vi.mocked(api.upsertEmailAccount).mockResolvedValue(ACCOUNT as never)
})

describe('EmailSection account form', () => {
  it('is not rendered and does not query the mailbox without email.manage', () => {
    caps.canManage = false
    renderSection()
    expect(api.getEmailAccount).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: /Email address/ })).not.toBeInTheDocument()
  })
  it.each([
    { linked: false, isAdmin: false },
    { linked: true, isAdmin: false },
    { linked: false, isAdmin: true },
    { linked: true, isAdmin: true },
  ])('does not offer self-linking for $linked/$isAdmin', async ({ linked, isAdmin }) => {
    vi.mocked(useIdentity).mockReturnValue({
      identity: { email: 'me@gssg.ae', linked, role: isAdmin ? 'admin' : 'operator', is_admin: isAdmin, is_manager: false },
      isAdmin,
      isLinked: linked,
      isManager: false,
      isLoading: false,
    })
    renderSection()
    await waitFor(() => expect(screen.getByRole('textbox', { name: /IMAP username/ })).toHaveValue('ops@gssg.ae'))
    expect(screen.queryByTestId('employee-picker')).not.toBeInTheDocument()
    expect(screen.queryByText('Link your employee record')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change' })).not.toBeInTheDocument()
  })

  it('hydrates untouched fields without overwriting edits made while the account loads', async () => {
    const accountLoad = deferred<typeof ACCOUNT>()
    vi.mocked(api.getEmailAccount).mockReturnValueOnce(accountLoad.promise as never)
    renderSection()

    const email = screen.getByRole('textbox', { name: /Email address/ })
    await userEvent.type(email, 'draft@gssg.ae')
    accountLoad.resolve(ACCOUNT)

    await waitFor(() => expect(screen.getByRole('textbox', { name: /IMAP username/ })).toHaveValue('ops@gssg.ae'))
    expect(email).toHaveValue('draft@gssg.ae')
    expect(screen.getByLabelText('Drafts folder')).toHaveValue('Entwürfe')
  })

  it('carries an edited drafts folder into the save payload', async () => {
    renderSection()
    const field = await screen.findByLabelText('Drafts folder')
    await waitFor(() => expect(field).toHaveValue('Entwürfe'))

    await userEvent.clear(field)
    await userEvent.type(field, 'INBOX.Drafts')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(api.upsertEmailAccount).toHaveBeenCalledTimes(1))
    expect(vi.mocked(api.upsertEmailAccount).mock.calls[0][0]).toMatchObject({
      drafts_folder: 'INBOX.Drafts',
      // The neighbouring folders are untouched by the new field.
      sent_folder: 'Sent',
      inbox_folder: 'INBOX',
    })
  })

  it('keeps edits made while a save is in flight', async () => {
    const save = deferred<typeof ACCOUNT>()
    vi.mocked(api.upsertEmailAccount).mockReturnValueOnce(save.promise as never)
    renderSection()
    const field = await screen.findByLabelText('Drafts folder')
    await waitFor(() => expect(field).toHaveValue('Entwürfe'))

    await userEvent.clear(field)
    await userEvent.type(field, 'Saved Drafts')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(api.upsertEmailAccount).toHaveBeenCalledTimes(1))

    await userEvent.clear(field)
    await userEvent.type(field, 'Next Drafts')
    save.resolve({ ...ACCOUNT, drafts_folder: 'Saved Drafts' })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(field).toHaveValue('Next Drafts')
  })

  it('holds Test connection and Sync now until edits are saved, since both use the saved account', async () => {
    renderSection()
    const field = await screen.findByLabelText('Drafts folder')
    await waitFor(() => expect(field).toHaveValue('Entwürfe'))
    const test = screen.getByRole('button', { name: /Test connection/ })
    const sync = screen.getByRole('button', { name: /Sync now/ })
    expect(test).toBeEnabled()
    expect(sync).toBeEnabled()

    await userEvent.type(screen.getByLabelText('New password'), 'rotated-secret')
    expect(test).toBeDisabled()
    expect(sync).toBeDisabled()
    expect(test).toHaveAccessibleDescription(/unsaved changes/)

    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(test).toBeEnabled())
    expect(sync).toBeEnabled()
    expect(screen.getByLabelText('New password')).toHaveValue('')
  })

  it('reports a sync that failed some folders as a warning, not a success', async () => {
    vi.mocked(api.syncEmail).mockResolvedValue({
      imported: 2,
      skipped_duplicate: 1,
      errors: ['Sent: NO mailbox unavailable'],
      last_synced_at: '2026-12-12T08:00:00',
    } as never)
    renderSection()
    const sync = await screen.findByRole('button', { name: /Sync now/ })
    await waitFor(() => expect(sync).toBeEnabled())

    await userEvent.click(sync)

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    expect(toast.warning).toHaveBeenCalledWith('Sync finished with problems', {
      id: 'pending-email',
      description: 'Imported 2, skipped 1',
    })
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('does not offer to save defaults over a mailbox that failed to load', async () => {
    vi.mocked(api.getEmailAccount).mockRejectedValue(new Error('offline'))
    renderSection()

    await screen.findByText(/could not be loaded/)
    await userEvent.type(screen.getByRole('textbox', { name: /Email address/ }), 'office@example.com')
    await userEvent.type(screen.getByRole('textbox', { name: /IMAP username/ }), 'office@example.com')
    await userEvent.type(screen.getByLabelText(/^Password/), 'secret')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })
})
