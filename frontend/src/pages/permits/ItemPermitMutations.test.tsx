import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import type * as ApiModule from '@/lib/api'
import { api, type ItemPermitRead } from '@/lib/api'
import { ItemPermitFormDialog } from './ItemPermitFormDialog'
import { ItemPermitDetailDialog } from './ItemPermitDetailDialog'

import i18n from '@/lib/i18n'
import { toast } from '@/lib/toast'

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => true }) }))
vi.mock('@/pages/application/EmployeePicker', () => ({
  EmployeePicker: ({ onSelect }: { onSelect: (id: string) => void }) => (
    <button type="button" onClick={() => onSelect('G1')}>Pick employee</button>
  ),
}))
vi.mock('./PermitDocumentVersions', () => ({ PermitDocumentVersions: () => null }))
vi.mock('./PermitSendButton', () => ({ PermitSendButton: () => null }))
vi.mock('@/lib/api', async (importOriginal) => {
  const mod = await importOriginal<typeof ApiModule>()
  return { ...mod, api: { ...mod.api,
    listManagers: vi.fn(),
    getItemPermit: vi.fn(), createItemPermit: vi.fn(), updateItemPermit: vi.fn(),
    submitItemPermitApproval: vi.fn(), deleteItemPermit: vi.fn(),
  } }
})

const permit: ItemPermitRead = {
  id: 1, employee_id: 'G1', employee_name: 'Aisha', employee_name_en: 'Aisha',
  employee_title: null, recipient: 'Security', zones: ['red'], site: 'Site',
  items: [{ name: 'Laptop', quantity: 1 }], manager_id: null,
  book_id: 10, book_ref: 'REF-1', approval_state: 'none',
  created_at: '2026-10-01T00:00:00', updated_at: null,
}
const zones = [undefined, 'red', 'green', 'work_residence']
beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(api.listManagers).mockResolvedValue([
    { id: 5, name_en: 'Chosen Manager', active: true, user_id: 50 },
  ] as never)
  vi.mocked(api.getItemPermit).mockResolvedValue(permit)
  vi.mocked(api.createItemPermit).mockResolvedValue(permit)
  vi.mocked(api.updateItemPermit).mockResolvedValue(permit)
  vi.mocked(api.submitItemPermitApproval).mockResolvedValue(permit)
  vi.mocked(api.deleteItemPermit).mockResolvedValue(undefined)
})

it.each([
  ['approved', 'pending', 'editRestart'],
  ['none', 'none', 'editDraft'],
  [null, null, 'editUnknown'],
] as const)('reports the returned letter state when editing from %s', async (before, after, notice) => {
  const original = { ...permit, approval_state: before, book_ref: before ? permit.book_ref : null, book_id: before ? permit.book_id : null }
  vi.mocked(api.updateItemPermit).mockResolvedValue({ ...original, approval_state: after })
  render(<QueryClientProvider client={new QueryClient()}>
    <ItemPermitFormDialog open permit={original} onOpenChange={vi.fn()} />
  </QueryClientProvider>)
  expect(screen.getByRole('dialog')).toHaveAccessibleDescription(i18n.t(`permits.form.${notice}`))
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => {
    if (after) {
      expect(toast.success).toHaveBeenCalledWith(
        i18n.t('permits.form.letterSaved', { status: i18n.t(`permits.approval.${after}`) }),
        { reference: permit.book_ref },
      )
    } else {
      expect(toast.success).toHaveBeenCalledWith(i18n.t('permits.form.savedUnknown'))
    }
  })
})

it('changes the signing manager of a saved item permit', async () => {
  render(<QueryClientProvider client={new QueryClient()}>
    <ItemPermitFormDialog open permit={permit} onOpenChange={vi.fn()} />
  </QueryClientProvider>)
  await screen.findByRole('option', { name: 'Chosen Manager' })
  await userEvent.selectOptions(screen.getByRole('combobox', { name: /signing manager/i }), '5')
  await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  await waitFor(() => expect(api.updateItemPermit).toHaveBeenCalledWith(1, expect.objectContaining({ manager_id: 5 })))
})

it('asks for another manager before saving when the item permit\u2019s own no longer signs', async () => {
  render(<QueryClientProvider client={new QueryClient()}>
    <ItemPermitFormDialog open permit={{ ...permit, manager_id: 4 }} onOpenChange={vi.fn()} />
  </QueryClientProvider>)
  const save = screen.getByRole('button', { name: 'Save changes' })
  const signer = screen.getByRole('combobox', { name: /signing manager/i })
  await waitFor(() => expect(signer).toBeInvalid())
  expect(save).toBeDisabled()

  await userEvent.selectOptions(signer, '5')
  await userEvent.click(save)
  await waitFor(() => expect(api.updateItemPermit).toHaveBeenCalledWith(1, expect.objectContaining({ manager_id: 5 })))
})

it('starts a new permit without the signer trouble of the one edited before', async () => {
  const client = new QueryClient()
  const form = (open: boolean, edited: ItemPermitRead | null): React.JSX.Element => (
    <QueryClientProvider client={client}>
      <ItemPermitFormDialog open={open} permit={edited} onOpenChange={vi.fn()} />
    </QueryClientProvider>
  )
  const { rerender } = render(form(true, { ...permit, manager_id: 4 }))
  await screen.findByText(i18n.t('application.signerDropped'))
  rerender(form(false, null))
  rerender(form(true, null))

  await screen.findByRole('option', { name: 'Chosen Manager' })
  expect(screen.getByRole('combobox', { name: /signing manager/i })).toBeValid()
  expect(screen.queryByText(i18n.t('application.signerDropped'))).not.toBeInTheDocument()
})

it('closes the send panel when an edit starts, and then offers the manager it saved', async () => {
  const user = userEvent.setup()
  vi.mocked(api.listManagers).mockResolvedValue([
    { id: 4, name_en: 'First Manager', active: true, user_id: 40 }, { id: 5, name_en: 'Chosen Manager', active: true, user_id: 50 },
  ] as never)
  vi.mocked(api.getItemPermit).mockResolvedValue({ ...permit, manager_id: 4 })
  const client = new QueryClient()
  render(<QueryClientProvider client={client}>
    <ItemPermitDetailDialog open permitId={permit.id} onOpenChange={vi.fn()} onEdit={vi.fn()} onNotFound={vi.fn()} />
  </QueryClientProvider>)
  await user.click(await screen.findByRole('button', { name: 'Send for approval' }))
  await user.click(screen.getByRole('button', { name: 'Edit' }))
  expect(screen.queryByRole('button', { name: 'Send to manager' })).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Send for approval' }))
  vi.mocked(api.getItemPermit).mockResolvedValue({ ...permit, manager_id: 5 })
  await client.invalidateQueries({ queryKey: ['item-permit', permit.id] })
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Signing manager' })).toHaveValue('5'))
  await user.click(screen.getByRole('button', { name: 'Send to manager' }))
  await waitFor(() => expect(api.submitItemPermitApproval).toHaveBeenCalledWith(1, 5))
})

it.each(['create', 'edit', 'submit', 'delete'] as const)('%s invalidates every cached item-permit summary zone', async (action) => {
  const user = userEvent.setup()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } })
  for (const zone of zones) client.setQueryData(['item-permits-summary', zone], { none: 1 })
  client.setQueryData(['unrelated-summary'], { count: 1 })
  render(<QueryClientProvider client={client}>
    {action === 'create' || action === 'edit'
      ? <ItemPermitFormDialog open permit={action === 'edit' ? permit : undefined} onOpenChange={vi.fn()} />
      : <ItemPermitDetailDialog open permitId={permit.id} onOpenChange={vi.fn()} onEdit={vi.fn()} onNotFound={vi.fn()} />}
  </QueryClientProvider>)
  if (action === 'create') {
    await user.click(screen.getByRole('button', { name: 'Pick employee' }))
    await user.type(screen.getByLabelText('Item 1'), 'Laptop')
    await user.click(screen.getByRole('button', { name: 'Create permit' }))
  } else if (action === 'edit') {
    await user.click(screen.getByRole('button', { name: 'Save changes' }))
  } else if (action === 'submit') {
    await user.click(await screen.findByRole('button', { name: 'Send for approval' }))
    const send = screen.getByRole('button', { name: 'Send to manager' })
    expect(send).toBeDisabled()
    await screen.findByRole('option', { name: 'Chosen Manager' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Signing manager' }), '5')
    await user.click(send)
    await waitFor(() => expect(api.submitItemPermitApproval).toHaveBeenCalledWith(1, 5))
  } else {
    await user.click(await screen.findByRole('button', { name: 'Delete' }))
    const confirm = screen.getByRole('dialog', { name: 'Delete item permit' })
    await user.click(within(confirm).getByRole('button', { name: 'Delete' }))
  }
  await waitFor(() => {
    for (const zone of zones) expect(client.getQueryState(['item-permits-summary', zone])?.isInvalidated).toBe(true)
  })
  expect(client.getQueryState(['unrelated-summary'])?.isInvalidated).toBe(false)
})
