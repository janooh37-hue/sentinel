import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '@/lib/api'
import i18n from '@/lib/i18n'
import { SecretClearancePage } from './SecretClearancePage'

vi.mock('@/lib/authContext', () => ({ useAuth: () => ({ user: { id: 10 } }) }))

afterEach(() => { vi.restoreAllMocks() })

it.each([false, true])('confirms the exact account before changing clearance from %s', async (cleared) => {
  const row = { user_id: 12, g_number: cleared ? null : 'G-012', name: 'Amal', name_ar: 'أمل', role: 'operator', cleared, locked: false }
  vi.spyOn(api, 'listSecretClearance').mockResolvedValue([
    { ...row, user_id: 10, name: 'Self', name_ar: null },
    { ...row, user_id: 11, name: 'Admin', name_ar: null, locked: true },
    row,
  ])
  const save = vi.spyOn(api, 'setSecretClearance').mockResolvedValue(undefined)
  render(<QueryClientProvider client={new QueryClient()}><SecretClearancePage /></QueryClientProvider>)
  const target = await screen.findByRole('switch', { name: /Amal|أمل/ })
  expect(screen.getByRole('switch', { name: 'Self' })).toBeDisabled()
  expect(screen.getByRole('switch', { name: 'Admin' })).toBeDisabled()
  await userEvent.click(target)
  const dialog = screen.getByRole('dialog')
  expect(dialog).toHaveTextContent(/Amal|أمل/)
  expect(dialog).toHaveTextContent('#12')
  if (row.g_number) expect(dialog).toHaveTextContent(row.g_number)
  await userEvent.click(within(dialog).getByRole('button', { name: i18n.t('common.cancel') }))
  expect(save).not.toHaveBeenCalled()
  expect(target).toHaveAttribute('aria-checked', String(cleared))
  await userEvent.click(target)
  await userEvent.click(screen.getByRole('button', { name: i18n.t(cleared ? 'access.secretClearance.remove' : 'access.secretClearance.grant') }))
  await waitFor(() => expect(save).toHaveBeenCalledWith(12, !cleared))
})
