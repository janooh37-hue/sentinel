import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { portal, PortalError, type Me } from './api'
import { PortalApp } from './PortalApp'
import { SignIn } from './SignIn'
import { Page } from './page'
import { resetSession } from './session'
import { STRINGS } from './strings'

const ME: Me = {
  employee_id: 'G9004',
  name_en: 'Huda Kareem',
  name_ar: 'هدى كريم',
  language: 'en',
  mobile_hint: '003',
  documents: [
    { doc_type: 'uae_id', on_file: true, expiry_date: '2027-01-13', days_remaining: 12 },
    { doc_type: 'passport', on_file: true, expiry_date: '2030-01-13', days_remaining: 1100 },
  ],
  balance: { annual_remaining: 18.4, annual_total: 30, annual_taken: 12, sick_remaining: 90, eligible: true },
  pending_requests: 0,
  pending_fields: [],
}

function renderSignIn(onDone = vi.fn()) {
  return render(
    <Page value={{ lang: 'en', s: STRINGS.en, go: vi.fn(), signedOut: vi.fn() }}>
      <SignIn reason={null} onDone={onDone} />
    </Page>,
  )
}

function popped(action: () => void): Promise<void> {
  const event = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  action()
  return event
}

beforeEach(() => {
  vi.restoreAllMocks()
  resetSession()
  localStorage.clear()
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000')
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  vi.unstubAllGlobals()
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

it('signs in through a deep link with Home beneath it and unwinds only the steps above the start', async () => {
  const user = userEvent.setup()
  localStorage.setItem('gssg.me.lang', 'en')
  window.location.hash = 'mobile'
  vi.spyOn(portal, 'me').mockRejectedValueOnce(new PortalError(401, 'PORTAL_SIGN_IN')).mockResolvedValue(ME)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode')
    .mockResolvedValueOnce({ needs_id: true })
    .mockResolvedValueOnce({ needs_id: false })
  vi.spyOn(portal, 'signIn').mockResolvedValue()
  const first = render(<PortalApp />)

  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  expect(await screen.findByLabelText('Write its last 4 digits')).toBeInTheDocument()
  window.history.back()
  expect(await screen.findByLabelText('Write the 6 digits here')).toHaveValue('123456')
  await user.click(screen.getByRole('button', { name: 'Next' }))

  expect(await screen.findByRole('textbox')).toBeInTheDocument()
  expect(window.location.hash).toBe('#mobile')
  const entries = window.history.length
  first.unmount()
  render(<PortalApp />)
  await screen.findByRole('textbox')
  expect(window.history.length).toBe(entries)
  window.history.back()
  expect(await screen.findByRole('heading', { name: 'Hello, Huda' })).toBeInTheDocument()
  expect(window.location.hash).toBe('')
})

it('shows the code step instead of the ID step when the code has expired', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  vi.spyOn(portal, 'signIn').mockRejectedValue(new PortalError(401, 'PORTAL_CODE_WRONG'))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321{Enter}')
  expect(await screen.findByLabelText('Write the 6 digits here')).toHaveValue('')

  const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  window.history.back()
  await popped
  await waitFor(() => expect(screen.queryByLabelText('Write its last 4 digits')).not.toBeInTheDocument())
  expect(screen.getByLabelText('Write the 6 digits here')).toBeInTheDocument()
})

it('shows the code step instead of a blank ID step after a resend cleared the code', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await screen.findByLabelText('Write its last 4 digits')
  window.history.back()
  expect(await screen.findByLabelText('Write the 6 digits here')).toHaveValue('123456')
  await user.click(screen.getByRole('button', { name: 'Send the code again' }))
  await waitFor(() => expect(screen.getByLabelText('Write the 6 digits here')).toHaveValue(''))

  const popped = new Promise<void>((resolve) => window.addEventListener('popstate', () => resolve(), { once: true }))
  window.history.forward()
  await popped
  await waitFor(() => expect(screen.queryByLabelText('Write its last 4 digits')).not.toBeInTheDocument())
  expect(screen.getByLabelText('Write the 6 digits here')).toHaveValue('')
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

it('keeps a corrected code when the earlier code attempt fails', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  let refuse!: (reason: unknown) => void
  vi.spyOn(portal, 'checkCode').mockReturnValue(new Promise((_, reject) => { refuse = reject }))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  const code = await screen.findByLabelText('Write the 6 digits here')
  await user.type(code, '123456{Enter}')
  await user.clear(code)
  await user.type(code, '654321')
  await act(async () => { refuse(new PortalError(401, 'PORTAL_CODE_WRONG')) })
  expect(code).toHaveValue('654321')
})

it('does not start a late code-only sign-in after the employee changes', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  let finish!: (answer: { needs_id: boolean }) => void
  vi.spyOn(portal, 'checkCode').mockReturnValue(new Promise((resolve) => { finish = resolve }))
  const signIn = vi.spyOn(portal, 'signIn').mockResolvedValue()
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await popped(() => window.history.back())
  await user.clear(await screen.findByLabelText('Your employee number'))
  await user.type(screen.getByLabelText('Your employee number'), '9007')
  await act(async () => { finish({ needs_id: false }) })
  expect(signIn).not.toHaveBeenCalled()
})

it('uses the checked code when the code was edited while the check was pending', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  let checked!: (value: { needs_id: boolean }) => void
  vi.spyOn(portal, 'checkCode').mockReturnValue(new Promise((resolve) => { checked = resolve }))
  const signIn = vi.spyOn(portal, 'signIn').mockResolvedValue()
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  const code = await screen.findByLabelText('Write the 6 digits here')
  await user.type(code, '123456{Enter}')
  await user.clear(code)
  await user.type(code, '654321')
  await act(async () => { checked({ needs_id: true }) })
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321{Enter}')
  expect(signIn).toHaveBeenCalledWith({ employee_number: '9004', code: '123456', id_digits: '4321' }, expect.any(Function))
})

it('keeps corrected ID digits when an ID attempt fails', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  let refuse!: (reason: unknown) => void
  vi.spyOn(portal, 'signIn').mockReturnValue(new Promise((_, reject) => { refuse = reject }))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  const id = await screen.findByLabelText('Write its last 4 digits')
  await user.type(id, '4321{Enter}')
  await user.clear(id)
  await user.type(id, '6543')
  await act(async () => { refuse(new PortalError(401, 'PORTAL_ID_WRONG')) })
  expect(id).toHaveValue('6543')
})

it('opens a successful sign-in after Back while the employee number is unchanged', async () => {
  const user = userEvent.setup()
  const onDone = vi.fn()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  let finish!: () => void
  vi.spyOn(portal, 'signIn').mockReturnValue(new Promise((resolve) => { finish = resolve }))
  renderSignIn(onDone)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321{Enter}')
  await popped(() => window.history.back())
  await screen.findByLabelText('Write the 6 digits here')
  await act(async () => { finish() })
  await waitFor(() => expect(onDone).toHaveBeenCalledWith(true))
})

it('ignores an old sign-in success after another employee starts signing in', async () => {
  const user = userEvent.setup()
  const onDone = vi.fn()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  let finish!: () => void
  vi.spyOn(portal, 'signIn').mockReturnValue(new Promise((resolve) => { finish = resolve }))
  renderSignIn(onDone)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321{Enter}')
  await popped(() => window.history.back())
  await popped(() => window.history.back())
  const number = await screen.findByLabelText('Your employee number')
  await user.clear(number)
  await user.type(number, '9007')
  await act(async () => { finish() })
  expect(onDone).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Your employee number')).toHaveValue('9007')
})

it('ignores an old full-ID approval after another employee starts signing in', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  let approve!: (value: { state: 'waiting'; match: string }) => void
  vi.spyOn(portal, 'signInWithId').mockReturnValue(new Promise((resolve) => { approve = resolve }))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  await user.type(await screen.findByLabelText('Write the whole ID number, 15 digits'), '784198812399004{Enter}')
  await popped(() => window.history.back())
  const number = await screen.findByLabelText('Your employee number')
  await user.clear(number)
  await user.type(number, 'G9007{Enter}')
  expect(await screen.findByLabelText('Write the whole ID number, 15 digits')).toHaveValue('')
  await act(async () => { approve({ state: 'waiting', match: '4821' }) })
  expect(screen.queryByText('4821')).not.toBeInTheDocument()
  expect(screen.getByLabelText('Write the whole ID number, 15 digits')).toHaveValue('')
})

it('keeps an entered code on a temporary check failure and clears it on a wrong code', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode')
    .mockRejectedValueOnce(new PortalError(503, 'PORTAL_UNAVAILABLE'))
    .mockRejectedValueOnce(new PortalError(401, 'PORTAL_CODE_WRONG'))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  const code = await screen.findByLabelText('Write the 6 digits here')
  await user.type(code, '123456{Enter}')
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(code).toHaveValue('123456')
  await user.type(code, '{Enter}')
  await waitFor(() => expect(code).toHaveValue(''))
})

it('keeps an entered code on a temporary sign-in failure and clears it on a wrong code', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  vi.spyOn(portal, 'signIn')
    .mockRejectedValueOnce(new PortalError(0, 'OFFLINE'))
    .mockRejectedValueOnce(new PortalError(401, 'PORTAL_CODE_WRONG'))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'T0123{Enter}')
  const code = await screen.findByLabelText('Write the 6 digits here')
  await user.type(code, '123456{Enter}')
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(code).toHaveValue('123456')
  await user.type(code, '{Enter}')
  await waitFor(() => expect(code).toHaveValue(''))
})

it('keeps entered ID digits on a temporary failure and clears them when the ID is wrong', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  vi.spyOn(portal, 'signIn')
    .mockRejectedValueOnce(new PortalError(0, 'OFFLINE'))
    .mockRejectedValueOnce(new PortalError(401, 'PORTAL_ID_WRONG'))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  const id = await screen.findByLabelText('Write its last 4 digits')
  await user.type(id, '4321{Enter}')
  expect(await screen.findByRole('alert')).toBeInTheDocument()
  expect(id).toHaveValue('4321')
  await user.type(id, '{Enter}')
  await waitFor(() => expect(id).toHaveValue(''))
})

it('locks the full ID while checking and uses the submitted ID for Check', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  let approve!: (value: { state: 'waiting'; match: string }) => void
  const check = vi
    .spyOn(portal, 'signInWithId')
    .mockReturnValueOnce(new Promise((resolve) => { approve = resolve }))
    .mockResolvedValue({ state: 'waiting', match: '4821' })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  const input = await screen.findByLabelText('Write the whole ID number, 15 digits')
  await user.type(input, '784198812399004{Enter}')
  expect(input).toBeDisabled()
  await user.type(input, '{Backspace}5')
  expect(input).toHaveValue('784-1988-1239900-4')
  await act(async () => { approve({ state: 'waiting', match: '4821' }) })
  await user.click(await screen.findByRole('button', { name: /Check now/ }))
  await waitFor(() => expect(check).toHaveBeenCalledTimes(2))
  expect(check).toHaveBeenLastCalledWith({ employee_number: 'G9004', emirates_id: '784198812399004' }, expect.any(Function))
})

it.each([false, true])('keeps a full-ID error with the original employee (late: %s)', async (late) => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  let refuse!: () => void
  vi.spyOn(portal, 'signInWithId').mockReturnValue(new Promise((_, reject) => {
    refuse = () => reject(new PortalError(401, 'PORTAL_ID_WRONG'))
  }))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  const label = 'Write the whole ID number, 15 digits'
  await user.type(await screen.findByLabelText(label), '784198812399004{Enter}')
  if (!late) {
    await act(async () => { refuse() })
    expect(await screen.findByRole('alert')).toBeVisible()
  }
  await popped(() => window.history.back())
  const number = await screen.findByLabelText('Your employee number')
  await user.clear(number)
  await user.type(number, 'G9007{Enter}')
  expect(await screen.findByLabelText(label)).toHaveValue('')
  if (late) await act(async () => { refuse() })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('shows the waiting number after Back and Forward while approval is pending', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  let finish!: (result: { state: 'waiting'; match: string }) => void
  const signIn = vi.spyOn(portal, 'signInWithId').mockReturnValue(new Promise(resolve => { finish = resolve }))
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  const label = 'Write the whole ID number, 15 digits'
  await user.type(await screen.findByLabelText(label), '784198812399004{Enter}')
  await popped(() => window.history.back())
  await screen.findByLabelText('Your employee number')
  await popped(() => window.history.forward())
  await screen.findByLabelText(label)
  await act(async () => { finish({ state: 'waiting', match: '4821' }) })
  expect(screen.getByText('4821')).toBeVisible()
  expect(signIn).toHaveBeenCalledOnce()
})

it('lets the employee retry a declined phone after Back and Next', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  const check = vi.spyOn(portal, 'signInWithId')
    .mockResolvedValueOnce({ state: 'declined', decline_reason: 'Please visit' })
    .mockResolvedValue({ state: 'waiting', match: '4821' })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  const label = 'Write the whole ID number, 15 digits'
  await user.type(await screen.findByLabelText(label), '784198812399004{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Back' }))
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  const input = await screen.findByLabelText(label)
  expect(input).toHaveValue('')
  await user.type(input, '784198812399004{Enter}')
  expect(await screen.findByText('4821')).toBeVisible()
  expect(check).toHaveBeenCalledTimes(2)
})

it('checks the submitted ID after Back and Next while waiting for the phone number', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  let finish!: (result: { state: 'waiting'; match: string }) => void
  const check = vi.spyOn(portal, 'signInWithId')
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValue({ state: 'open' })
  renderSignIn()
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  const label = 'Write the whole ID number, 15 digits'
  await user.type(await screen.findByLabelText(label), '784198812399004{Enter}')
  await popped(() => window.history.back())
  await user.click(await screen.findByRole('button', { name: 'Next' }))
  await screen.findByLabelText(label)
  await act(async () => { finish({ state: 'waiting', match: '4821' }) })
  await user.click(await screen.findByRole('button', { name: /Check now/ }))
  expect(check).toHaveBeenLastCalledWith({ employee_number: 'G9004', emirates_id: '784198812399004' }, expect.any(Function))
})

it('keeps a full-ID sign-in pending through Back and Forward', async () => {
  const user = userEvent.setup()
  const onDone = vi.fn()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 0, valid_minutes: 10 })
  let finish!: (result: { state: 'open' }) => void
  const signIn = vi.spyOn(portal, 'signInWithId').mockReturnValue(new Promise(resolve => { finish = resolve }))
  renderSignIn(onDone)
  await user.type(await screen.findByLabelText('Your employee number'), 'G9004{Enter}')
  const label = 'Write the whole ID number, 15 digits'
  await user.type(await screen.findByLabelText(label), '784198812399004{Enter}')
  await popped(() => window.history.back())
  await screen.findByLabelText('Your employee number')
  await popped(() => window.history.forward())
  expect(await screen.findByLabelText(label)).toBeDisabled()
  await act(async () => { finish({ state: 'open' }) })
  await waitFor(() => expect(onDone).toHaveBeenCalledOnce())
  expect(signIn).toHaveBeenCalledOnce()
})

it('closes an unwanted sign-in when another employee starts before the answer returns', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  let release!: (response: Response) => void
  const calls: { path: string; marker: string | null }[] = []
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    const path = String(url).replace('/api/v1/portal/', '')
    calls.push({ path, marker: new Headers(init.headers).get('X-Portal-Page') })
    if (path === 'sign-in') return new Promise<Response>((resolve) => { release = resolve })
    return Promise.resolve(new Response(null, { status: 204 }))
  }))
  const onDone = vi.fn()
  renderSignIn(onDone)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321{Enter}')
  await popped(() => window.history.back())
  await popped(() => window.history.back())
  const number = await screen.findByLabelText('Your employee number')
  await user.clear(number)
  await user.type(number, '9007')
  await act(async () => {
    release(new Response(null, { status: 204, headers: { 'X-Portal-Page': 'A' } }))
    await Promise.resolve()
  })
  await waitFor(() => expect(calls.some((call) => call.path === 'logout')).toBe(true))
  expect(calls.find((call) => call.path === 'logout')?.marker).toBe('A')
  expect(onDone).not.toHaveBeenCalled()
  expect(screen.getByLabelText('Your employee number')).toHaveValue('9007')
})
