import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { portal, PortalError, type Me, type Service } from './api'
import * as phoneKey from './phoneKey'
import { PortalApp } from './PortalApp'
import { openSession, resetSession, SESSION_END_KEY, sessionMarker } from './session'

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
const signedOut = new PortalError(401, 'PORTAL_SIGN_IN')

beforeEach(() => {
  vi.restoreAllMocks()
  resetSession()
  localStorage.clear()
  openSession('fixture')
  localStorage.setItem('gssg.me.lang', 'en')
  window.location.hash = ''
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('returns home on Back from an authenticated direct link', async () => {
  window.history.pushState(null, '', '/outside')
  window.history.pushState(null, '', '/#mobile')
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  render(<PortalApp />)
  await userEvent.click(await screen.findByRole('button', { name: 'Back' }))
  await waitFor(() => expect(window.location.hash).toBe(''))
  expect(window.location.pathname).toBe('/')
  expect(await screen.findByRole('button', { name: 'Sign out' })).toBeVisible()
})
it('keeps the requested screen through first sign-in', async () => {
  window.location.hash = 'mobile'
  vi.spyOn(portal, 'me').mockRejectedValueOnce(signedOut).mockResolvedValue(ME)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 60, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  vi.spyOn(portal, 'signIn').mockImplementation(async () => openSession(crypto.randomUUID()))
  render(<PortalApp />)
  await screen.findByLabelText('Your employee number')
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: 'changed' }))
  await userEvent.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await userEvent.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  expect(await screen.findByRole('button', { name: 'Send to the office' })).toBeVisible()
})

it('drops an unfinished request when another tab changes the account', async () => {
  window.location.hash = 'mobile'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  render(<PortalApp />)
  await userEvent.type(await screen.findByRole('textbox'), '0501234567')
  const marker = sessionMarker() ?? ''
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: marker }))
  expect(screen.queryByDisplayValue('0501234567')).toBeNull()
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
})

it.each(['pageshow', 'focus', 'visibilitychange'])('drops private text on %s without a storage event', async (event) => {
  resetSession()
  localStorage.removeItem('gssg.me.open')
  window.location.hash = 'mobile'
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(ME, { headers: { 'X-Portal-Page': 'old' } })))
  render(<PortalApp />)
  await userEvent.type(await screen.findByRole('textbox'), '0501234567')
  if (event === 'focus') localStorage.setItem('gssg.me.open', 'other')
  else localStorage.removeItem('gssg.me.open')
  if (event === 'pageshow') fireEvent(window, new PageTransitionEvent(event, { persisted: true }))
  else fireEvent(event === 'focus' ? window : document, new Event(event))
  expect(screen.queryByDisplayValue('0501234567')).toBeNull()
  expect(screen.getByLabelText('Your employee number')).toBeVisible()
  if (event === 'focus') expect(localStorage.getItem('gssg.me.open')).toBe('other')
})

it('still applies the in-memory deadline when the marker cannot be stored', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  localStorage.clear()
  localStorage.setItem('gssg.me.lang', 'en')
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException() })
  openSession('offline')
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  await act(async () => { render(<PortalApp />) })
  fireEvent(window, new PageTransitionEvent('pageshow', { persisted: true }))
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
  await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000) })
  expect(screen.getByLabelText('Your employee number')).toBeVisible()
})

it('ignores a refusal from a previous session after signing in again', async () => {
  const user = userEvent.setup()
  window.location.hash = 'mobile'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  let refuse!: (reason: unknown) => void
  vi.spyOn(portal, 'askMobile').mockReturnValue(new Promise((_, reject) => { refuse = reject }))
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 60, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  vi.spyOn(portal, 'signIn').mockImplementation(async () => openSession(crypto.randomUUID()))
  render(<PortalApp />)
  await user.type(await screen.findByRole('textbox'), '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  const marker = sessionMarker() ?? ''
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: marker }))
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await screen.findByRole('button', { name: 'Sign out' })
  await act(async () => { refuse(signedOut) })
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
})

it.each(['success', 'refusal'])('ignores a late phone setup %s from a previous sign-in', async (outcome) => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValueOnce(signedOut).mockResolvedValue(ME)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  vi.spyOn(portal, 'signIn').mockImplementation(async () => openSession(crypto.randomUUID()))
  vi.spyOn(phoneKey, 'phoneCanDoIt').mockResolvedValue(true)
  let finish!: () => void
  vi.spyOn(phoneKey, 'setUpPhone').mockReturnValueOnce(new Promise<boolean>((resolve, reject) => {
    finish = () => outcome === 'success' ? resolve(true) : reject(signedOut)
  })).mockRejectedValue(signedOut)
  render(<PortalApp />)
  const signIn = async () => {
    await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
    await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
    return screen.findByRole('button', { name: 'Yes, use this phone' })
  }
  await user.click(await signIn())
  const marker = sessionMarker() ?? ''
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: marker }))
  const current = await signIn()
  await act(async () => { finish() })
  expect(current).toBeVisible()
  await user.click(current)
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
})

it('does not unlock with a previous phone after switching sign-in methods', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValue(signedOut)
  vi.spyOn(phoneKey, 'rememberedPhone').mockReturnValue('key')
  vi.spyOn(portal, 'unlockOptions').mockResolvedValue({ options: { challenge: 'YWJj' } })
  const unlock = vi.spyOn(portal, 'unlock').mockResolvedValue()
  let answer!: (value: unknown) => void
  const get = vi.fn().mockReturnValue(new Promise((resolve) => { answer = resolve }))
  vi.stubGlobal('navigator', { credentials: { get } })
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Sign in another way' }))
  await screen.findByLabelText('Your employee number')
  window.history.back()
  await user.click(await screen.findByRole('button', { name: 'Open my page' }))
  await waitFor(() => expect(get).toHaveBeenCalledOnce())
  window.history.forward()
  await screen.findByLabelText('Your employee number')
  const bytes = new Uint8Array([1]).buffer
  await act(async () => {
    answer({ id: 'key', rawId: bytes, type: 'public-key', response: {
      clientDataJSON: bytes, authenticatorData: bytes, signature: bytes,
    } })
  })
  expect(unlock).not.toHaveBeenCalled()
})

it('allows another sign-in method after the unlocked session is refused', async () => {
  const user = userEvent.setup()
  vi.spyOn(phoneKey, 'rememberedPhone').mockReturnValue('remembered')
  vi.spyOn(phoneKey, 'unlockWithPhone').mockResolvedValue(true)
  const me = vi.spyOn(portal, 'me').mockRejectedValue(signedOut)
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Open my page' }))
  await waitFor(() => expect(me).toHaveBeenCalledTimes(2))
  await user.click(await screen.findByRole('button', { name: 'Sign in another way' }))
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
})

it.each(['success', 'error'])('ignores an earlier logout %s after another sign-in', async (result) => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  vi.spyOn(portal, 'signIn').mockImplementation(async () => openSession(crypto.randomUUID()))
  let finish!: () => void
  vi.spyOn(portal, 'logout').mockReturnValue(new Promise<void>((resolve, reject) => {
    finish = () => result === 'success' ? resolve() : reject(new PortalError(503, 'UNKNOWN'))
  }))
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Sign out' }))
  const marker = sessionMarker() ?? ''
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: marker }))
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Add my mobile' }))
  await user.type(await screen.findByRole('textbox'), '0501234567')
  await act(async () => { finish() })
  expect(screen.getByDisplayValue('0501234567')).toBeVisible()
})

it('sends the original page marker with form data after the cookie changes', async () => {
  resetSession()
  const send = vi.fn().mockResolvedValueOnce(Response.json(ME, { headers: { 'X-Portal-Page': 'original' } }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'PORTAL_SIGN_IN' } }, { status: 401 }))
  vi.stubGlobal('fetch', send)
  await portal.me()
  await expect(portal.askMobile('0501234567')).rejects.toMatchObject({ status: 401 })
  expect(new Headers(send.mock.calls[1][1].headers).get('X-Portal-Page')).toBe('original')
})

it('hides the editor when the protected photo read is refused', async () => {
  window.location.hash = 'photo'
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, photo_version: '7' })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 'PORTAL_SIGN_IN' } }, { status: 401 })))
  render(<PortalApp />)
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
  expect(screen.queryByLabelText('Choose a picture: My photo')).toBeNull()
})

it('reads the missing mobile warning rather than an all-clear', async () => {
  const speak = vi.fn()
  vi.stubGlobal('speechSynthesis', { getVoices: () => [{ lang: 'en' }], cancel: vi.fn(), speak })
  vi.stubGlobal('SpeechSynthesisUtterance', class { text: string; constructor(text: string) { this.text = text } })
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null, documents: [] })
  render(<PortalApp />)
  await userEvent.click(await screen.findByRole('button', { name: 'Read this to me' }))
  expect(speak.mock.calls[0][0].text).toContain('does not have your mobile')
  expect(speak.mock.calls[0][0].text).not.toContain('Everything is in order')
})

it('requests the current organization month even when the device is on a different date', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubEnv('TZ', 'Pacific/Kiritimati')
  vi.setSystemTime(new Date('2026-12-31T10:30:00Z'))
  openSession('fixture')
  try {
    window.location.hash = 'attendance'
    vi.spyOn(portal, 'me').mockResolvedValue(ME)
    const attendance = vi.spyOn(portal, 'attendance').mockResolvedValue({ month: '2026-12', linked: false, days: [] })
    render(<PortalApp />)
    await waitFor(() => expect(attendance).toHaveBeenCalledWith('2026-12'))
  } finally {
    vi.unstubAllEnvs()
  }
})

it('shows the date the phone was registered in the organization', async () => {
  window.location.hash = 'details'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  const stamp = '2026-12-31T21:30:00'
  vi.spyOn(portal, 'phones').mockResolvedValue([{ id: 1, label: 'Tablet', current: false, created_at: stamp, last_used_at: stamp }])
  render(<PortalApp />)
  expect(await screen.findByText(/since 1 January 2027/)).toBeVisible()
})

it('returns to sign-in when the session already expired before sign-out', async () => {
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'logout').mockRejectedValue(signedOut)
  render(<PortalApp />)
  await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
})

it('blocks the next employee until Retry closes a cancelled sign-in, even after a remount', async () => {
  const user = userEvent.setup()
  const me = vi.spyOn(portal, 'me').mockRejectedValueOnce(signedOut).mockResolvedValue(ME)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  let open!: (response: Response) => void
  const send = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { open = resolve }))
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const first = render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  window.history.back()
  const number = await screen.findByLabelText('Your employee number')
  await user.clear(number)
  await user.type(number, '9007')
  await act(async () => { open(new Response(null, { status: 204, headers: { 'X-Portal-Page': 'first' } })) })
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.queryByDisplayValue('9007')).toBeNull()
  expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
  first.unmount()
  resetSession() // A reload also loses the in-memory marker.
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Try again' }))
  expect(await screen.findByLabelText('Your employee number')).toHaveValue('')
  expect(me).toHaveBeenCalledOnce()
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/portal/sign-in', '/api/v1/portal/logout', '/api/v1/portal/logout',
  ])
  expect(new Headers(send.mock.calls[2][1].headers).get('X-Portal-Page')).toBe('first')
  expect(sessionMarker()).toBeNull()
})

it('does not open the cancelled employee page if reloaded while cleanup is waiting', async () => {
  resetSession()
  localStorage.removeItem('gssg.me.open')
  const me = vi.spyOn(portal, 'me').mockResolvedValue(ME)
  let finish!: (response: Response) => void
  const send = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 204, headers: { 'X-Portal-Page': 'cancelled' } }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
  vi.stubGlobal('fetch', send)
  const cancelled = portal.signIn({ employee_number: 'G9004', code: '123456' }, () => false)
  try {
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    resetSession()
    render(<PortalApp />)
    expect(me).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeVisible()
  } finally {
    finish(new Response(null, { status: 401 }))
    await cancelled
  }
})

it.each(['load', 'retry'])('waits for another tab to accept a wanted ID sign-in on %s', async (action) => {
  resetSession()
  const me = vi.spyOn(portal, 'me').mockResolvedValue(ME)
  if (action === 'retry') {
    me.mockRejectedValueOnce(new PortalError(0, 'OFFLINE'))
    render(<PortalApp />)
    await screen.findByRole('button', { name: 'Try again' })
  }
  localStorage.setItem('gssg.me.open', 'approved')
  localStorage.setItem('gssg.me.exit', 'approved')
  let accept!: () => void
  const pending = new Promise<void>(resolve => { accept = resolve })
  vi.stubGlobal('navigator', { locks: {
    request: (_name: string, work: () => Promise<void>) => pending.then(work),
  } })
  await act(async () => {
    if (action === 'retry') fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    else render(<PortalApp />)
  })
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  localStorage.removeItem('gssg.me.exit')
  await act(async () => { accept() })
  expect(await screen.findByRole('button', { name: 'Sign out' })).toBeVisible()
})

it('offers Retry when another tab needs to finish signing out during sign-in', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValue(signedOut)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
  vi.stubGlobal('fetch', send)
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9007{Enter}')
  localStorage.setItem('gssg.me.open', 'other')
  localStorage.setItem('gssg.me.exit', 'other')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  expect(send).not.toHaveBeenCalled()
  await user.click(await screen.findByRole('button', { name: 'Try again' }))
  expect(await screen.findByLabelText('Your employee number')).toHaveValue('')
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0][0]).toBe('/api/v1/portal/logout')
  expect(new Headers(send.mock.calls[0][1].headers).get('X-Portal-Page')).toBe('other')
  expect(localStorage.getItem('gssg.me.exit')).toBeNull()
})

it('retries sign-out instead of opening the page again after a connection failure', async () => {
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  const logout = vi.spyOn(portal, 'logout').mockRejectedValueOnce(new PortalError(0, 'OFFLINE')).mockResolvedValue()
  render(<PortalApp />)
  await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
  expect(logout).toHaveBeenCalledTimes(2)
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
})

it('does not describe a server failure as lost internet', async () => {
  vi.spyOn(portal, 'me').mockRejectedValue(new PortalError(500, 'INTERNAL_ERROR'))
  render(<PortalApp />)
  expect(await screen.findByRole('alert')).not.toHaveTextContent(/no internet/i)
})

it('shows the Arabic zero-day balance', async () => {
  localStorage.setItem('gssg.me.lang', 'ar')
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, balance: { ...ME.balance!, annual_remaining: 0 } })
  render(<PortalApp />)
  expect(await screen.findByText('0 يوم')).toBeVisible()
})

it('asks for the number, the code and the ID digits, and accepts Arabic digits', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValueOnce(signedOut).mockResolvedValue(ME)
  const ask = vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 60, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  const signIn = vi
    .spyOn(portal, 'signIn')
    .mockRejectedValueOnce(new PortalError(401, 'PORTAL_ID_WRONG'))
    .mockResolvedValue()
  render(<PortalApp />)

  await user.type(await screen.findByLabelText('Your employee number'), '٩٠٠٤{Enter}')
  expect(ask).toHaveBeenCalledWith('9004')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  const id = await screen.findByLabelText('Write its last 4 digits')
  await user.type(id, '1111{Enter}')
  expect(await screen.findByRole('alert')).toHaveTextContent(/could not verify your Emirates ID/i)
  await user.type(screen.getByLabelText('Write its last 4 digits'), '٤٣٢١{Enter}')
  // This test browser has no fingerprint, so the page opens without offering it.
  expect(await screen.findByRole('heading', { name: 'Hello, Huda' })).toBeInTheDocument()
  expect(signIn).toHaveBeenLastCalledWith({ employee_number: '9004', code: '123456', id_digits: '4321' }, expect.any(Function))
  expect(screen.getByText('18 days')).toBeInTheDocument()
  expect(screen.getByText('Your Emirates ID expires in 12 days')).toBeInTheDocument()
})

it('goes back to the code when it ran out while looking for the card', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValue(signedOut)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: true })
  vi.spyOn(portal, 'signIn').mockRejectedValue(new PortalError(401, 'PORTAL_CODE_WRONG'))
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await user.type(await screen.findByLabelText('Write its last 4 digits'), '4321{Enter}')
  expect(await screen.findByLabelText('Write the 6 digits here')).toHaveValue('')
  expect(screen.getByRole('button', { name: 'Send the code again' })).toBeEnabled()
  expect(screen.getByRole('alert')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Send the code again' }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

it('opens with the code alone when the office has no Emirates ID number', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValueOnce(signedOut).mockResolvedValue(ME)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 60, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  const signIn = vi.spyOn(portal, 'signIn').mockResolvedValue()
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  expect(await screen.findByRole('heading', { name: 'Hello, Huda' })).toBeInTheDocument()
  expect(signIn).toHaveBeenCalledWith({ employee_number: '9004', code: '123456' }, expect.any(Function))
})

it('uses the whole Emirates ID number for someone without WhatsApp, then asks for a mobile', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValueOnce(signedOut).mockResolvedValue({ ...ME, mobile_hint: null })
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 60, valid_minutes: 10 })
  const signIn = vi
    .spyOn(portal, 'signInWithId')
    .mockResolvedValueOnce({ state: 'waiting', match: '4821' })
    .mockResolvedValue({ state: 'open' })
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  const id = await screen.findByLabelText('Write the whole ID number, 15 digits')
  await user.type(id, '784-1988-1239900-4')
  expect(id).toHaveValue('784-1988-1239900-4')
  await user.type(id, '{Enter}')
  // The office approves this phone first.
  expect(await screen.findByText('4821')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: /Check now/ }))
  expect(await screen.findByRole('button', { name: 'Add my mobile' })).toBeInTheDocument()
  expect(signIn).toHaveBeenCalledWith({ employee_number: '9004', emirates_id: '784198812399004' }, expect.any(Function))
})

it('says why the office refused this phone', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValue(signedOut)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'id', resend_after_seconds: 60, valid_minutes: 10 })
  vi.spyOn(portal, 'signInWithId').mockResolvedValue({ state: 'declined', decline_reason: 'Not your phone' })
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the whole ID number, 15 digits'), '784198812399004{Enter}')
  expect(await screen.findByRole('heading', { name: 'The office did not approve this phone' })).toBeInTheDocument()
  expect(screen.getByText('Not your phone')).toBeInTheDocument()
})

it('sends a new photo of the person to the office, pictures only', async () => {
  const user = userEvent.setup()
  window.location.hash = 'photo'
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, photo_version: '7' })
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }))
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(new Blob(['portrait'], { type: 'image/jpeg' }))))
  const ask = vi.spyOn(portal, 'askPhoto').mockResolvedValue({
    id: 1, kind: 'profile', status: 'pending', created_at: '2026-12-31T08:00:00',
  })
  render(<PortalApp />)
  expect(await screen.findByRole('img', { name: 'Your photo now' })).toBeInTheDocument()
  const input = screen.getByLabelText('Choose a picture: My photo')
  expect(input).toHaveAttribute('accept', 'image/jpeg,image/png')
  await user.upload(input, new File(['x'], 'me.jpg', { type: 'image/jpeg' }))
  await screen.findByRole('img', { name: 'Your photo' })
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(ask).toHaveBeenCalledOnce()
  vi.unstubAllGlobals()
})

it('sends someone with neither to the office', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockRejectedValue(signedOut)
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'office', resend_after_seconds: 60, valid_minutes: 10 })
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Your employee number'), '9007{Enter}')
  expect(await screen.findByRole('heading', { name: 'Please visit the office' })).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Change the number' }))
  expect(screen.getByLabelText('Your employee number')).toHaveValue('9007')
})

const TRANSFER: Service = {
  key: 'salary_transfer',
  fields: [
    { key: 'bank_name', kind: 'text', required: true, options: [] },
    { key: 'iban', kind: 'iban', required: true, options: [] },
  ],
  papers: [
    { key: 'iban_letter', required: true, may_lack: false, only_if: null },
    { key: 'old_bank_clearance', required: true, may_lack: true, only_if: null },
  ],
}

it('sends a salary transfer only with both papers, or a word about the missing clearance', async () => {
  const user = userEvent.setup()
  window.location.hash = 'ask/salary_transfer'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'services').mockResolvedValue([TRANSFER])
  const ask = vi.spyOn(portal, 'ask').mockResolvedValue({
    id: 1, kind: 'salary_transfer', status: 'pending', created_at: '2026-12-31T08:00:00',
  })
  render(<PortalApp />)
  await user.type(await screen.findByLabelText('Name of the new bank'), 'New Bank')
  expect(screen.getByLabelText(/New account/)).toHaveAccessibleDescription('AE and then 21 digits')
  await user.type(screen.getByLabelText(/New account/), '070331234567890123456')
  const send = screen.getByRole('button', { name: 'Send to the office' })
  expect(send).toBeDisabled()
  // A computer has no camera button; a PDF is accepted.
  expect(screen.queryByLabelText(/Take a photo/)).not.toBeInTheDocument()
  const letter = new File(['%PDF-'], 'my iban.pdf', { type: 'application/pdf' })
  await user.upload(screen.getByLabelText('Choose a file: IBAN certificate from the new bank'), letter)
  expect(screen.getByText('my iban.pdf')).toBeInTheDocument()
  expect(send).toBeDisabled()
  await user.click(screen.getByRole('checkbox', { name: /I do not have one/ }))
  await user.click(send)
  expect(await screen.findByRole('heading', { name: 'Sent to the office' })).toBeInTheDocument()
  expect(ask).toHaveBeenCalledWith(
    'salary_transfer',
    { bank_name: 'New Bank', iban: 'AE070331234567890123456' },
    [['iban_letter', letter]],
    ['old_bank_clearance'],
  )
})

it('does not tell someone they have no leave when only the start date is missing', async () => {
  const none = { annual_remaining: 0, annual_total: 0, annual_taken: 0, sick_remaining: 0, eligible: false }
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, joined: null, balance: none })
  render(<PortalApp />)
  expect(await screen.findByText(/has not recorded the day you started/)).toBeInTheDocument()
  expect(screen.queryByText(/cannot take annual leave yet/)).not.toBeInTheDocument()
})

it('shows the expiry message on the unlock screen after the session ends', async () => {
  const user = userEvent.setup()
  vi.spyOn(phoneKey, 'rememberedPhone').mockReturnValue('remembered')
  window.location.hash = 'mobile'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'askMobile').mockRejectedValue(signedOut)
  render(<PortalApp />)
  await user.type(await screen.findByRole('textbox'), '0501234567')
  await user.click(screen.getByRole('button', { name: 'Send to the office' }))
  expect(await screen.findByRole('button', { name: 'Open my page' })).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Please sign in again. If you had an unsent form, fill it in again.',
  )
})

it('respects a shorter server deadline when reopening a mobile draft near the session limit', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  window.history.replaceState(null, '', '/#mobile')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(ME, { headers: {
    'X-Portal-Page': 'fixture', 'X-Portal-Seconds-Left': '30',
  } })))
  await act(async () => { render(<PortalApp />) })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '0501234567' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(29_000) })
  expect(screen.getByDisplayValue('0501234567')).toBeVisible()
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(screen.queryByDisplayValue('0501234567')).toBeNull()
  expect(screen.getByLabelText('Your employee number')).toBeVisible()
})

it.each(['validation', 'other tab'])('keeps the form through the original deadline after renewal by %s', async (via) => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const now = Date.now()
  openSession('renewed')
  window.history.replaceState(null, '', '/#mobile')
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  await act(async () => { render(<PortalApp />) })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '0501234567' } })
  await act(async () => { await vi.advanceTimersByTimeAsync(25 * 60_000) })
  if (via === 'other tab') {
    // A suspended tab can resume before the storage event arrives.
    localStorage.setItem('gssg.me.deadline', `renewed:${Date.now()}:${now + 55 * 60_000}`)
  } else {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'PORTAL_MOBILE' } }, {
      status: 422, headers: { 'X-Portal-Page': 'renewed', 'X-Portal-Seconds-Left': '1800' },
    })))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send to the office' })) })
    expect(screen.getByRole('alert')).toBeVisible()
  }
  vi.setSystemTime(now + 31 * 60_000)
  fireEvent(window, new Event('pageshow'))
  expect(screen.getByDisplayValue('0501234567')).toBeVisible()
  vi.setSystemTime(now + 56 * 60_000)
  fireEvent(window, new Event('focus'))
  expect(screen.queryByDisplayValue('0501234567')).toBeNull()
})

it('closes only for its own session marker', async () => {
  vi.spyOn(portal, 'me').mockResolvedValue({ ...ME, mobile_hint: null })
  render(<PortalApp />)
  await screen.findByRole('button', { name: 'Sign out' })
  const mine = sessionMarker() ?? ''
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: 'someone-else' }))
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible()
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: mine }))
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
})

it('broadcasts the ended session when retrying sign-out finds it expired', async () => {
  const user = userEvent.setup()
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'logout')
    .mockRejectedValueOnce(new PortalError(0, 'OFFLINE'))
    .mockRejectedValueOnce(signedOut)
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Sign out' }))
  const mine = sessionMarker() ?? ''
  await user.click(await screen.findByRole('button', { name: 'Try again' }))
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
  expect(localStorage.getItem(SESSION_END_KEY)).toBe(mine)
})

it('forgets only the phone key held when removing the current phone', async () => {
  const user = userEvent.setup()
  window.location.hash = 'details'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'phones').mockResolvedValue([
    { id: 1, label: 'Tablet', current: true, created_at: '2026-12-31T08:00:00', last_used_at: '2026-12-31T08:00:00' },
  ])
  let finish!: () => void
  vi.spyOn(portal, 'removePhone').mockReturnValue(new Promise<void>((resolve) => { finish = resolve }))
  vi.spyOn(portal, 'askCode').mockResolvedValue({ way: 'code', resend_after_seconds: 0, valid_minutes: 10 })
  vi.spyOn(portal, 'checkCode').mockResolvedValue({ needs_id: false })
  vi.spyOn(portal, 'signIn').mockImplementation(async () => openSession(crypto.randomUUID()))
  localStorage.setItem('gssg.me.key', 'old-key')
  render(<PortalApp />)
  await user.click(await screen.findByRole('button', { name: 'Remove: Tablet' }))
  const mine = sessionMarker() ?? ''
  fireEvent(window, new StorageEvent('storage', { key: SESSION_END_KEY, newValue: mine }))
  await user.click(await screen.findByRole('button', { name: 'Sign in another way' }))
  await user.type(await screen.findByLabelText('Your employee number'), '9004{Enter}')
  await user.type(await screen.findByLabelText('Write the 6 digits here'), '123456{Enter}')
  await screen.findByRole('heading', { name: 'Hello, Huda' })
  expect(sessionMarker()).not.toBe(mine)
  localStorage.setItem('gssg.me.key', 'next-key')
  await act(async () => { finish() })
  expect(localStorage.getItem('gssg.me.key')).toBe('next-key')
})

it('signs out and broadcasts when the current phone is removed', async () => {
  const user = userEvent.setup()
  window.location.hash = 'details'
  vi.spyOn(portal, 'me').mockResolvedValue(ME)
  vi.spyOn(portal, 'phones').mockResolvedValue([
    { id: 1, label: 'Tablet', current: true, created_at: '2026-12-31T08:00:00', last_used_at: '2026-12-31T08:00:00' },
  ])
  vi.spyOn(portal, 'removePhone').mockResolvedValue()
  localStorage.setItem('gssg.me.key', 'old-key')
  render(<PortalApp />)
  await screen.findByRole('button', { name: 'Remove: Tablet' })
  const mine = sessionMarker() ?? ''
  await user.click(screen.getByRole('button', { name: 'Remove: Tablet' }))
  expect(await screen.findByLabelText('Your employee number')).toBeVisible()
  expect(localStorage.getItem('gssg.me.key')).toBeNull()
  expect(localStorage.getItem(SESSION_END_KEY)).toBe(mine)
})
