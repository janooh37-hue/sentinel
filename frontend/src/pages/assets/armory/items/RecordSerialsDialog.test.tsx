import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { I18nextProvider } from 'react-i18next'
import { expect, it, vi } from 'vitest'

import { ApiError, api, type ArmoryItemDetailRead, type ArmoryPersonCandidateRead, type ArmorySafeRead, type ArmoryStockTotals } from '@/lib/api'
import i18n from '@/lib/i18n'
import { RecordSerialsDialog } from './RecordSerialsDialog'

vi.mock('@/lib/useCapabilities', () => ({ useCapabilities: () => ({ has: (cap: string) => cap === 'armory.view' || cap === 'armory.edit' }) }))
vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 1, email: 'armorer@example.test', employee_id: 'T-0001' }, status: 'authed' }) }))

const safe: ArmorySafeRead = {
  id: 11, name_en: 'Test Safe', name_ar: 'خزنة اختبار', created_at: '2026-11-01T09:00:00Z', vehicle_site: null, duty_post: null,
}
const totals: ArmoryStockTotals = {
  opening_qty: 2, received_qty: 0, known_in_safe: 2, in_safe: 2, available_qty: 0, unrecorded_qty: 2, out_on_shift: 0,
  in_custody: 0, in_repair: 0, missing: 0, lost: 0, written_off: 0, awaiting_rounds_decision: null, expended_rounds: null,
  lost_rounds: null, settled_rounds: null, expired_qty: null, book_total: 2,
}
const item: ArmoryItemDetailRead = {
  id: 31, name_en: 'Test firearm', name_ar: 'سلاح اختبار', kind: 'firearm', drawing: 'rifle', category: 'firearms',
  preset_key: null, optional_kit_ids: [], totals, stock: [{ ...totals, safe }], serials: [], batches: [], recent_movements: [],
}
const witness: ArmoryPersonCandidateRead = {
  person: { employee_id: 'T-0002', name_en: 'Test Witness', name_ar: 'شاهد اختبار', employee_status: 'Active', is_former: false },
  on_duty_here: true, course_round: null, licence_status: 'missing', licence_expires_on: null, open_firearm: null,
}

function mount() {
  const onOpenChange = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const user = userEvent.setup()
  render(<QueryClientProvider client={client}><I18nextProvider i18n={i18n}>
    <RecordSerialsDialog open item={item} initialSafeId={safe.id} onOpenChange={onOpenChange} onSaved={vi.fn()}
      returnFocusRef={createRef<HTMLElement>()} fallbackFocusRef={createRef<HTMLElement>()} />
  </I18nextProvider></QueryClientProvider>)
  return { client, onOpenChange, user }
}

it('drops the draft and the chosen witness when the witness list refresh returns 403', async () => {
  await i18n.changeLanguage('en')
  const people = vi.spyOn(api, 'listArmoryPeople').mockResolvedValueOnce([witness])
  const post = vi.spyOn(api, 'recordArmorySerials')
  const { client, user } = mount()

  const serialLabel = i18n.t('assets.armory.serialEntryLabel')
  const referenceLabel = i18n.t('assets.armory.reference')
  const saveLabel = i18n.t('assets.armory.save')
  await user.type(screen.getByRole('textbox', { name: serialLabel }), 'TEST-S-001')
  await user.type(screen.getByRole('textbox', { name: referenceLabel }), 'TEST-REF-001')
  const choice = await screen.findByRole('button', { name: /Test Witness/ })
  let deny!: (error: Error) => void
  people.mockReturnValueOnce(new Promise((_, reject) => { deny = reject }))
  void client.invalidateQueries({ queryKey: ['armory'] })
  await waitFor(() => expect(people).toHaveBeenCalledTimes(2))
  await user.click(choice)
  expect(screen.getByRole('button', { name: saveLabel })).toBeEnabled()
  deny(new ApiError(403, 'forbidden', 'Untranslated backend message'))

  expect(await screen.findByRole('alert')).toHaveTextContent(/^Something went wrong$/)
  expect(screen.queryByText('Test Witness')).not.toBeInTheDocument()
  expect(screen.queryByText('TEST-S-001')).not.toBeInTheDocument()
  expect(screen.queryByDisplayValue('TEST-REF-001')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: saveLabel })).not.toBeInTheDocument()
  expect(post).not.toHaveBeenCalled()
})

it('asks before closing a dirty registration and keeps the entries', async () => {
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'listArmoryPeople').mockResolvedValueOnce([witness])
  const { onOpenChange, user } = mount()
  const serialLabel = i18n.t('assets.armory.serialEntryLabel')
  const referenceLabel = i18n.t('assets.armory.reference')
  await user.type(screen.getByRole('textbox', { name: serialLabel }), 'TEST-S-001')
  await user.type(screen.getByRole('textbox', { name: referenceLabel }), 'TEST-REF-001')
  await user.click(await screen.findByRole('button', { name: /Test Witness/ }))
  // Move focus out of the witness picker before exercising the dialog's Escape handling.
  await user.click(screen.getByRole('textbox', { name: referenceLabel }))
  await user.keyboard('{Escape}')

  const confirmation = screen.getByRole('dialog', { name: 'Discard these serial numbers?' })
  expect(onOpenChange).not.toHaveBeenCalled()
  await user.click(within(confirmation).getByRole('button', { name: 'Cancel' }))

  expect(screen.queryByRole('dialog', { name: 'Discard these serial numbers?' })).not.toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: serialLabel })).toHaveValue('TEST-S-001')
  expect(screen.getByRole('textbox', { name: referenceLabel })).toHaveValue('TEST-REF-001')
  expect(screen.getByText('Test Witness')).toBeInTheDocument()
  expect(onOpenChange).not.toHaveBeenCalled()
})

it('closes a dirty registration only after confirming discard from Cancel', async () => {
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'listArmoryPeople').mockResolvedValueOnce([witness])
  const { onOpenChange, user } = mount()
  await user.type(screen.getByRole('textbox', { name: i18n.t('assets.armory.serialEntryLabel') }), 'TEST-S-001')
  await user.click(screen.getByRole('button', { name: 'Cancel' }))

  const confirmation = screen.getByRole('dialog', { name: 'Discard these serial numbers?' })
  expect(onOpenChange).not.toHaveBeenCalled()
  await user.click(within(confirmation).getByRole('button', { name: 'Discard' }))
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
})

it('closes a clean registration on Escape without asking for confirmation', async () => {
  await i18n.changeLanguage('en')
  vi.spyOn(api, 'listArmoryPeople').mockResolvedValueOnce([witness])
  const { onOpenChange, user } = mount()
  await user.keyboard('{Escape}')

  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
  expect(screen.queryByRole('dialog', { name: 'Discard these serial numbers?' })).not.toBeInTheDocument()
})
