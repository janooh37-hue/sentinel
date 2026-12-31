import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import { portal, PortalError } from './api'
import { PortalApp } from './PortalApp'
import { SignIn } from './SignIn'
import { Page } from './page'
import { STRINGS } from './strings'

function renderSignIn(onDone = vi.fn()) {
  return render(
    <Page value={{ lang: 'en', s: STRINGS.en, go: vi.fn(), signedOut: vi.fn() }}>
      <SignIn reason={null} onDone={onDone} />
    </Page>,
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000')
  window.history.replaceState(null, '', '/')
})

it('keeps a T or G prefix, leading zeros and Arabic digits in the employee number', async () => {
  const user = userEvent.setup()
  const ask = vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  const first = renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 't٠١٢٣{Enter}')
  expect(ask).toHaveBeenCalledWith('T0123')

  first.unmount()
  ask.mockClear()
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), '0123{Enter}')
  expect(ask).toHaveBeenCalledWith('0123')
})

it('refuses an unsupported prefix instead of turning it into a G number', async () => {
  const user = userEvent.setup()
  const ask = vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  renderSignIn()
  const input = await screen.findByLabelText('Your employee number')
  await user.type(input, 'X0123')
  expect(input).toHaveValue('X0123')
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  await user.type(input, '{Enter}')
  expect(ask).not.toHaveBeenCalled()
})

it('follows the way returned when the code is sent again', async () => {
  const user = userEvent.setup()
  const ask = vi
    .spyOn(portal, 'askCode')
    .mockResolvedValueOnce({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
    .mockResolvedValueOnce({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Send the code again' }))
  expect(await screen.findByLabelText('Write the whole ID number, 15 digits')).toBeInTheDocument()
  expect(screen.queryByLabelText('Write the 6 digits here')).not.toBeInTheDocument()
  expect(ask).toHaveBeenCalledTimes(2)
  expect(ask).toHaveBeenLastCalledWith('T0123')
})

it('moves to the office screen when a resend returns that way', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode')
    .mockResolvedValueOnce({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
    .mockResolvedValueOnce({ way: 'office', resend_after_seconds: 0, valid_minutes: 10 })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Send the code again' }))
  expect(await screen.findByRole('heading', { name: 'Please visit the office' })).toBeInTheDocument()
})

it('clears an old code when a resend stays on the code screen', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  const code = await screen.findByLabelText('Write the 6 digits here')
  await user.type(code, '123456')
  await user.click(screen.getByRole('button', { name: 'Send the code again' }))
  await waitFor(() => expect(code).toHaveValue(''))
})

it('restores earlier steps and their input on browser back and forward without history secrets', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321')

  const historyText = () => `${window.location.href} ${JSON.stringify(window.history.state)}`
  expect(historyText()).not.toContain('T0123')
  expect(historyText()).not.toContain('123456')
  expect(historyText()).not.toContain('4321')

  window.history.back()
  expect(await screen.findByLabelText('Write the 6 digits here')).toHaveValue('123456')
  expect(screen.getByText('T0123')).toBeInTheDocument()

  window.history.back()
  expect(await screen.findByLabelText('Your employee number')).toHaveValue('T0123')

  window.history.forward()
  expect(await screen.findByLabelText('Write the 6 digits here')).toHaveValue('123456')

  window.history.forward()
  expect(await screen.findByLabelText('Write its last 4 digits')).toHaveValue('4321')
})

it('restores the whole Emirates ID input after going back and forward', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  await user.type(await screen.findByLabelText('Write the whole ID number, 15 digits'), '784198812399004')
  window.history.back()
  expect(await screen.findByLabelText('Your employee number')).toHaveValue('T0123')
  window.history.forward()
  expect(await screen.findByLabelText('Write the whole ID number, 15 digits')).toHaveValue('784-1988-1239900-4')
})

it('drops the earlier employee ID and approval match when the number is edited', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'signInWithId').mockResolvedValue({ state: 'waiting', match: '4821' })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  await user.type(await screen.findByLabelText('Write the whole ID number, 15 digits'), '784198812399004{Enter}')
  expect(await screen.findByText('4821')).toBeInTheDocument()

  window.history.back()
  const number = await screen.findByLabelText('Your employee number')
  expect(number).toHaveValue('G9004')
  await user.clear(number)
  await user.type(number, 'G9007')
  const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  window.history.forward()
  await popped
  await waitFor(() => expect(screen.queryByText('4821')).not.toBeInTheDocument())
  expect(screen.queryByLabelText('Write the whole ID number, 15 digits')).not.toBeInTheDocument()
  expect(screen.getByLabelText('Your employee number')).toHaveValue('G9007')
})

it('starts a new number without the previous last-four ID digits', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321')
  window.history.back()
  await screen.findByLabelText('Write the 6 digits here')
  window.history.back()
  const number = await screen.findByLabelText('Your employee number')
  await user.clear(number)
  await user.type(number, 'G9007{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '654321{Enter}')
  expect(await screen.findByLabelText('Write its last 4 digits')).toHaveValue('')
})

it('does not bring an old session step back after a new sign-in starts', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  const first = renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  expect(await screen.findByLabelText('Write the 6 digits here')).toBeInTheDocument()
  first.unmount()

  renderSignIn()
  expect(await screen.findByLabelText('Your employee number')).toHaveValue('')
  const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  window.history.back()
  await popped
  await waitFor(() => expect(screen.queryByLabelText('Write the 6 digits here')).not.toBeInTheDocument())
  expect(screen.getByLabelText('Your employee number')).toBeInTheDocument()
})

it('keeps the requested portal address while signing in', async () => {
  const user = userEvent.setup()
  localStorage.setItem('gssg.me.lang', 'en')
  window.location.hash = 'ask/leave'
  vi.spyOn(portal, 'me').mockRejectedValue(new PortalError(401, 'PORTAL_SIGN_IN'))
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  expect(await screen.findByLabelText('Write the 6 digits here')).toBeInTheDocument()
  expect(window.location.hash).toBe('#ask/leave')
  window.history.back()
  expect(await screen.findByLabelText('Your employee number')).toHaveValue('T0123')
  expect(window.location.hash).toBe('#ask/leave')
})
