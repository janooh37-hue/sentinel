import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { portal } from './api'
import { resetSession } from './session'

beforeEach(() => {
  resetSession()
  localStorage.clear()
})

afterEach(() => { vi.unstubAllGlobals() })

it('keeps the newer employee on the next submission when the first sign-in is slow', async () => {
  let release!: (response: Response) => void
  const slow = new Promise<Response>((resolve) => { release = resolve })
  const opened = (marker: string) => new Response(null, { status: 204, headers: { 'X-Portal-Page': marker } })
  const send = vi.fn().mockReturnValueOnce(slow).mockResolvedValueOnce(opened('second'))
    .mockResolvedValueOnce(Response.json({ id: 1 }))
  vi.stubGlobal('fetch', send)
  const first = portal.signIn({ employee_number: 'G9004', code: '123456' })
  const second = portal.signIn({ employee_number: 'G9007', code: '654321' })
  await Promise.resolve()
  const started = send.mock.calls.length
  release(opened('first'))
  await Promise.all([first, second])
  await portal.askMobile('0501234567')
  expect(new Headers(send.mock.calls[2][1].headers).get('X-Portal-Page')).toBe('second')
  expect(started).toBe(1)
})

it('keeps a newer deadline when an earlier page read finishes before the storage event', async () => {
  let release!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise<Response>(resolve => { release = resolve })))
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const earlier = portal.me()
    vi.setSystemTime(Date.now() + 120_000)
    const renewed = `page:${Date.now()}:${Date.now() + 1_800_000}`
    localStorage.setItem('gssg.me.open', 'page')
    localStorage.setItem('gssg.me.deadline', renewed)
    release(Response.json({ employee_id: 'G9004' }, { headers: {
      'X-Portal-Page': 'page', 'X-Portal-Seconds-Left': '1800',
    } }))
    await earlier
    expect(localStorage.getItem('gssg.me.deadline')).toBe(renewed)
  } finally {
    vi.useRealTimers()
  }
})

it('closes a cancelled ID sign-in even when the body breaks after Set-Cookie', async () => {
  const send = vi.fn()
    .mockResolvedValueOnce(new Response('{"state":', { headers: { 'X-Portal-Page': 'cancelled' } }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  const result = portal.signInWithId({ employee_number: 'G9004', emirates_id: '784198812399004' }, () => false)
  await expect(result).rejects.toMatchObject({ name: 'SyntaxError' })
  expect(send.mock.calls.map(([url]) => url)).toEqual(['/api/v1/portal/sign-in/id', '/api/v1/portal/logout'])
  expect(new Headers(send.mock.calls[1][1].headers).get('X-Portal-Page')).toBe('cancelled')
  expect(localStorage.getItem('gssg.me.session')).toBe('cancelled')
})

async function secondTab() {
  // A static import shares the first tab's module-local promise queue.
  vi.resetModules()
  const { portal: other } = await import('./api')
  let tail = Promise.resolve()
  vi.stubGlobal('navigator', { locks: {
    request: (_name: string, work: () => Promise<void>) => {
      const next = tail.then(work)
      tail = next
      return next
    },
  } })
  return other
}

it('keeps both codes usable when two fresh tabs request them together', async () => {
  const other = await secondTab()
  let cookie: string | undefined
  const issued = new Map<string, string>()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const { employee_number: employee } = JSON.parse(String(init.body))
    if (url.endsWith('/code/check')) {
      return issued.get(employee) === cookie
        ? Response.json({ needs_id: false })
        : Response.json({ error: { code: 'PORTAL_CODE_WRONG' } }, { status: 401 })
    }
    const browser = cookie ?? `browser-${issued.size}`
    issued.set(employee, browser)
    await Promise.resolve()
    cookie = browser
    return Response.json({ way: 'code', resend_after_seconds: 60, valid_minutes: 10 })
  }))
  await Promise.all([portal.askCode('G9004'), other.askCode('G9007')])
  await expect(portal.checkCode({ employee_number: 'G9004', code: '123456' })).resolves.toEqual({ needs_id: false })
  await expect(other.checkCode({ employee_number: 'G9007', code: '654321' })).resolves.toEqual({ needs_id: false })
})

it('serializes a logout and a new sign-in from independent tabs using the same cookie', async () => {
  const other = await secondTab()
  const calls: string[] = []
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/logout')) {
      await pending
      calls.push('signed out')
      return new Response(null, { status: 204 })
    }
    calls.push('signed in')
    return new Response(null, { status: 204, headers: { 'X-Portal-Page': 'new' } })
  }))
  const exiting = portal.logout()
  const entering = other.signIn({ employee_number: 'G9007', code: '654321' })
  await Promise.resolve()
  finish()
  await Promise.all([exiting, entering])
  expect(calls).toEqual(['signed out', 'signed in'])
})

it('ends the previous tab’s session when a signed-out tab replaces its cookie', async () => {
  const opened = (marker: string) => new Response(null, { status: 204, headers: { 'X-Portal-Page': marker } })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(opened('alice')).mockResolvedValueOnce(opened('bob')))
  await portal.signIn({ employee_number: 'G9004', code: '123456' })
  // A different tab has no in-memory marker, but shares cookies and storage.
  resetSession()
  await portal.signIn({ employee_number: 'G9007', code: '654321' })
  expect(localStorage.getItem('gssg.me.session')).toBe('alice')
})

it('notifies the displaced tab even when the new sign-in is cancelled', async () => {
  const opened = (marker: string) => new Response(null, { status: 204, headers: { 'X-Portal-Page': marker } })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(opened('first')).mockResolvedValueOnce(opened('second'))
    .mockResolvedValueOnce(new Response(null, { status: 204 })))
  await portal.signIn({ employee_number: 'G9004', code: '123456' })
  resetSession()
  const store = vi.spyOn(Storage.prototype, 'setItem')
  try {
    await portal.signIn({ employee_number: 'G9007', code: '654321' }, () => false)
    expect(store).toHaveBeenCalledWith('gssg.me.session', 'first')
    expect(localStorage.getItem('gssg.me.session')).toBe('second')
  } finally {
    store.mockRestore()
  }
})

it('logs out an unwanted sign-in in the same queue slot before the next sign-in runs', async () => {
  let release!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { release = resolve })
  const calls: { path: string; marker: string | null }[] = []
  const send = vi.fn((url: string, init: RequestInit) => {
    const path = url.replace('/api/v1/portal/', '')
    calls.push({ path, marker: new Headers(init.headers).get('X-Portal-Page') })
    if (calls.length === 1) return pending
    if (path === 'logout') return Promise.resolve(new Response(null, { status: 204 }))
    if (path === 'sign-in') return Promise.resolve(new Response(null, { status: 204, headers: { 'X-Portal-Page': 'second' } }))
    return Promise.resolve(Response.json({ id: 1 }))
  })
  vi.stubGlobal('fetch', send)
  let wanted = true
  const first = portal.signIn({ employee_number: 'G9004', code: '123456' }, () => wanted)
  wanted = false
  const second = portal.signIn({ employee_number: 'G9007', code: '654321' })
  await Promise.resolve()
  expect(calls.map((call) => call.path)).toEqual(['sign-in'])
  release(new Response(null, { status: 204, headers: { 'X-Portal-Page': 'first' } }))
  await Promise.all([first, second])
  expect(calls.map((call) => `${call.path}:${call.marker ?? ''}`)).toEqual(['sign-in:', 'logout:first', 'sign-in:'])
  await portal.askMobile('0501234567')
  expect(calls.at(-1)).toEqual({ path: 'mobile', marker: 'second' })
  expect(localStorage.getItem('gssg.me.session')).toBe('first')
})
