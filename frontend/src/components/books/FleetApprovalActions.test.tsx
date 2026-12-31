import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError } from '@/lib/api'
import type { ApprovalLogItem, BookRead } from '@/lib/api'
import type * as ApiModule from '@/lib/api'
import i18n from '@/lib/i18n'
import { ApprovalPreviewActions } from '@/pages/books/ApprovalPreviewActions'
import { ForwardToBranchDialog } from './ForwardToBranchDialog'

const gates = vi.hoisted(() => ({ canApprove: true }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 7 } }) }))
vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: () => gates.canApprove }) }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/api', async (original) => {
  const actual = await original<typeof ApiModule>()
  return { ...actual, api: { ...actual.api, getBook: vi.fn(), getSigningClosing: vi.fn(), listBranchCandidates: vi.fn(), forwardToBranch: vi.fn(), signBook: vi.fn(), decideBook: vi.fn() } }
})

const pendingBook: BookRead = {
  id: 42, ref_number: 'FLEET-42', category_id: 'GS', subject: 'Fleet paper', direction: 'outgoing',
  stamp_style: null, created_at: '2026-11-01T09:00:00', deleted_at: null, priority: 'Normal',
  approval_state: 'pending', access_scope: 'assigned_revision', confidentiality: 'general',
  can_write: false, can_author: false, can_send: false, can_change_confidentiality: false, can_sign: true, can_review: false,
  is_draft: false, is_word_book: false, doc_manager_has_signature: true,
  included_papers_revision: 0, included_papers_fixed_page_count: 1, included_papers_total_page_count: 1,
  current_template_id: 'General Book', service_id: 'General Book', selected_version_id: 101,
  can_forward_to_branch: true,
  can_rebuild_vehicle_letter: false,
  versions: [{
    id: 101, version_no: 2, trigger: 'generated', status: 'pending', has_fields: true,
    template_id: 'General Book', document_id: 55, created_at: '2026-11-01T09:00:00', manager_sig_embedded: false,
    approval_steps: [{ id: 3, step_order: 0, stage_label: 'line_manager', assignee_user_id: 7, state: 'pending', note: null, decided_at: null, kind: 'approver' }],
  }],
}
const logItem: ApprovalLogItem = {
  book_id: 42, ref_number: 'FLEET-42', subject: 'Fleet paper', category_name_ar: null, category_name_en: null,
  status: 'pending', record_status: 'pending', priority: 'Normal', submitted_by_user_id: 8,
  submitted_by_name: 'Reporter', doc_manager_user_id: null, doc_manager_name: null, approver_name: 'Line manager',
  reviewer_names: [], submitted_at: '2026-11-01T09:00:00', decided_at: null, outcome_unseen: false, verdict: null,
  document_id: 55, version_id: 101, version_no: 2, assignment_version_no: 2, assigned_signer_user_id: 7, access_scope: 'assigned_revision',
}

beforeEach(async () => {
  vi.resetAllMocks()
  gates.canApprove = true
  await i18n.changeLanguage('en')
  vi.mocked(api.getBook).mockResolvedValue(pendingBook)
  vi.mocked(api.listBranchCandidates).mockResolvedValue([{ id: 9, name: 'Branch manager', name_ar: 'مدير الفرع', is_default: false, is_branch_manager: true }])
  vi.mocked(api.forwardToBranch).mockResolvedValue({ ...pendingBook, can_forward_to_branch: false })
})

it('forwards the chosen branch candidate and note against the current version', async () => {
  const onClose = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(client, 'invalidateQueries')
  render(<QueryClientProvider client={client}><ForwardToBranchDialog bookId={42} versionId={101} onClose={onClose} /></QueryClientProvider>)
  const picker = await screen.findByRole('combobox', { name: 'Branch Manager' })
  expect(api.listBranchCandidates).toHaveBeenCalledWith(42)
  await userEvent.selectOptions(picker, '9')
  await userEvent.type(screen.getByRole('textbox', { name: 'Note (optional)' }), 'Please review the vehicle allocation.')
  await userEvent.click(screen.getByRole('button', { name: 'Forward to branch manager' }))
  await waitFor(() => expect(api.forwardToBranch).toHaveBeenCalledWith(42, 101, 9, 'Please review the vehicle allocation.'))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['books'] })
})

it('offers Word on a writable review preview without exposing signer decisions', async () => {
  vi.mocked(api.getBook).mockResolvedValue({
    ...pendingBook, access_scope: 'full', can_write: true, can_author: true,
    versions: pendingBook.versions!.map(v => ({ ...v, docx_url: '/55.docx' })),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<MemoryRouter><QueryClientProvider client={client}>
    <ApprovalPreviewActions item={{ ...logItem, access_scope: 'full' }} reviewOnly onClose={vi.fn()} />
  </QueryClientProvider></MemoryRouter>)
  expect(await screen.findByRole('button', { name: /Edit in Word.*new version/ })).toBeEnabled()
  expect(screen.queryByRole('button', { name: 'Approve and finish' })).toBeNull()
})

it('preview offers no decision on a pending-looking step the server does not let this user sign', async () => {
  vi.mocked(api.getBook).mockResolvedValue({ ...pendingBook, can_sign: false, can_forward_to_branch: false })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container } = render(<QueryClientProvider client={client}><ApprovalPreviewActions item={logItem} onClose={vi.fn()} /></QueryClientProvider>)
  await waitFor(() => expect(client.getQueryState(['books', 'detail', 42, 101])?.status).toBe('success'))
  expect(container).toBeEmptyDOMElement()
})

it('preview discards confirmation if the closing changes under the same version', async () => {
  const word = { ...pendingBook, can_forward_to_branch: false, versions: pendingBook.versions!.map(v => ({ ...v, has_fields: false })) }
  vi.mocked(api.getBook).mockResolvedValue(word)
  vi.mocked(api.signBook).mockResolvedValue(word)
  const closing = {
    action: 'keep' as const, written_name: '', name: '', title: '', requires_confirmation: true,
    closing_lines: ['Nasser', 'Operations Manager'], closing_digest: 'a'.repeat(64),
  }
  vi.mocked(api.getSigningClosing).mockResolvedValue(closing)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ApprovalPreviewActions item={logItem} onClose={vi.fn()} /></QueryClientProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
  const dialog = within(await screen.findByRole('dialog'))
  await userEvent.click(await dialog.findByRole('checkbox'))
  const sign = dialog.getByRole('button', { name: 'Sign' })
  expect(sign).toBeEnabled()
  const digest = 'b'.repeat(64)
  vi.mocked(api.getSigningClosing).mockResolvedValue({ ...closing, closing_lines: ['Nasser', 'New title'], closing_digest: digest })
  await act(async () => { await client.refetchQueries({ queryKey: ['books', 'signing-closing'] }) })
  await dialog.findByText(/New title/)
  expect(sign).toBeDisabled()
  await userEvent.click(dialog.getByRole('checkbox'))
  await userEvent.click(sign)
  await waitFor(() => expect(api.signBook).toHaveBeenCalledWith(42, 101, undefined, undefined, digest))
})

it('preview closes the sign confirmation when the revision changes, even to another signable one', async () => {
  const legacyItem = { ...logItem, version_id: null }
  vi.mocked(api.getBook).mockResolvedValue({ ...pendingBook, can_forward_to_branch: false })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ApprovalPreviewActions item={legacyItem} onClose={vi.fn()} /></QueryClientProvider>)
  await userEvent.click(await screen.findByRole('button', { name: 'Sign' }))
  expect(await screen.findByText('Sign this record?')).toBeVisible()

  const next = { ...pendingBook.versions![0], id: 102, version_no: 3 }
  client.setQueryData(['books', 'detail', 42, null], { ...pendingBook, can_forward_to_branch: false, selected_version_id: 102, versions: [pendingBook.versions![0], next] })

  await waitFor(() => expect(screen.queryByText('Sign this record?')).not.toBeInTheDocument())
  expect(api.signBook).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'Sign' })).toBeVisible()
})

describe('preview Return reason stays bound to its revision', () => {
  const legacyItem = { ...logItem, version_id: null }
  const signable = { ...pendingBook, can_forward_to_branch: false }
  async function openReturn(client: QueryClient): Promise<void> {
    render(<QueryClientProvider client={client}><ApprovalPreviewActions item={legacyItem} onClose={vi.fn()} /></QueryClientProvider>)
    await userEvent.click(await screen.findByRole('button', { name: 'Return for changes' }))
    await userEvent.type(screen.getByRole('textbox'), 'Wrong vehicle')
  }

  it.each([503, 401, 403, 404])('hides decisions on HTTP %i and restores only an authorized draft after retry', async (status) => {
    vi.mocked(api.getBook).mockResolvedValue(signable)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await openReturn(client)

    vi.mocked(api.getBook).mockRejectedValueOnce(new ApiError(status, `HTTP_${status}`, 'Refresh failed'))
    await act(async () => { await client.refetchQueries({ type: 'active' }) })
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Return for changes' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: i18n.t('common.retry') }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    if (status === 503) {
      expect(await screen.findByRole('textbox')).toHaveValue('Wrong vehicle')
    } else {
      await userEvent.click(await screen.findByRole('button', { name: 'Return for changes' }))
      expect(screen.getByRole('textbox')).toHaveValue('')
    }
    expect(api.decideBook).not.toHaveBeenCalled()
  })

  it('drops the open form and its reason when another signable revision lands', async () => {
    vi.mocked(api.getBook).mockResolvedValue(signable)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await openReturn(client)

    const next = { ...pendingBook.versions![0], id: 102, version_no: 3 }
    client.setQueryData(['books', 'detail', 42, null], { ...signable, selected_version_id: 102, versions: [pendingBook.versions![0], next] })

    await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument())
    await userEvent.click(screen.getByRole('button', { name: 'Return for changes' }))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(api.decideBook).not.toHaveBeenCalled()
  })

  it('does not bring a withdrawn form back when the decision returns', async () => {
    vi.mocked(api.getBook).mockResolvedValue(signable)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await openReturn(client)

    client.setQueryData(['books', 'detail', 42, null], { ...signable, can_sign: false })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Return for changes' })).not.toBeInTheDocument())
    client.setQueryData(['books', 'detail', 42, null], signable)

    expect(await screen.findByRole('button', { name: 'Return for changes' })).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('keeps the reason through a same-revision refetch and returns that revision', async () => {
    vi.mocked(api.getBook).mockResolvedValue(signable)
    vi.mocked(api.decideBook).mockResolvedValue({ ...signable, approval_state: 'returned' })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    await openReturn(client)

    client.setQueryData(['books', 'detail', 42, null], { ...signable })
    expect(screen.getByRole('textbox')).toHaveValue('Wrong vehicle')
    const confirm = screen.getAllByRole('button', { name: 'Return for changes' })
    await userEvent.click(confirm[confirm.length - 1]!)
    await waitFor(() => expect(api.decideBook).toHaveBeenCalledExactlyOnceWith(42, 101, 'return', 'Wrong vehicle'))
  })
})

it.each([true, false])('preview exposes Forward only when the detail flag is %s', async (can_forward_to_branch) => {
  vi.mocked(api.getBook).mockResolvedValue({ ...pendingBook, can_forward_to_branch })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ApprovalPreviewActions item={logItem} onClose={vi.fn()} /></QueryClientProvider>)
  expect(await screen.findByRole('button', { name: can_forward_to_branch ? 'Approve and finish' : 'Sign' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Return for changes' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Reject' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Forward to branch manager' }) !== null).toBe(can_forward_to_branch)
  expect(api.getBook).toHaveBeenCalledWith(42, 101)
})

it('hides all approval controls and avoids loading detail without books.approve', () => {
  gates.canApprove = false
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ApprovalPreviewActions item={logItem} onClose={vi.fn()} /></QueryClientProvider>)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(api.getBook).not.toHaveBeenCalled()
})
