import { afterEach, expect, it, vi } from 'vitest'

import { portal } from './api'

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
