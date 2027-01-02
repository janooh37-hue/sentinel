import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import source from '../../public/sw.js?raw'

function worker() {
  const handlers: Record<string, (event: unknown) => void> = {}
  const cache = { add: vi.fn().mockResolvedValue(undefined), put: vi.fn().mockResolvedValue(undefined) }
  const offline = new Response('static bilingual connection page')
  const caches = {
    open: vi.fn().mockResolvedValue(cache), match: vi.fn().mockResolvedValue(offline),
    keys: vi.fn().mockResolvedValue(['gssg-offline-v1', 'gssg-offline-v2', 'gssg-assets-v1', 'unrelated']),
    delete: vi.fn().mockResolvedValue(true),
  }
  const fetch = vi.fn().mockResolvedValue(new Response('online'))
  const self = {
    location: { origin: 'https://gssg.invalid' },
    addEventListener: (name: string, callback: (event: unknown) => void) => { handlers[name] = callback },
    skipWaiting: vi.fn().mockResolvedValue(undefined), clients: { claim: vi.fn() },
  }
  runInNewContext(source, { self, caches, fetch, URL })
  function navigate(path: string, mode = 'navigate') {
    const respondWith = vi.fn<(response: Promise<Response>) => void>()
    handlers.fetch({ request: { url: new URL(path, self.location.origin).href, method: 'GET', mode }, respondWith })
    return respondWith
  }
  return { handlers, cache, caches, fetch, offline, navigate }
}

describe('offline launch service worker', () => {
  it('precaches only the static fallback and removes old offline cache versions', async () => {
    const { handlers, cache, caches } = worker()
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>()
    handlers.install({ waitUntil })
    await waitUntil.mock.calls[0][0]
    expect(cache.add).toHaveBeenCalledExactlyOnceWith('/offline.html')
    handlers.activate({ waitUntil })
    await waitUntil.mock.calls[1][0]
    expect(caches.delete).toHaveBeenCalledExactlyOnceWith('gssg-offline-v1')
  })

  it('uses the static fallback when the server cannot be reached or is down, and never stores HR pages', async () => {
    const { navigate, fetch, caches, cache, offline } = worker()
    const missing = new Response('not found', { status: 404 })
    fetch.mockResolvedValueOnce(missing)
    expect(await navigate('/employees').mock.calls[0][0]).toBe(missing)
    expect(caches.match).not.toHaveBeenCalled()
    fetch.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
    expect(await navigate('/employees').mock.calls[0][0]).toBe(offline)
    fetch.mockRejectedValueOnce(new TypeError('offline'))
    expect(await navigate('/books/42').mock.calls[0][0]).toBe(offline)
    expect(caches.match).toHaveBeenCalledWith('/offline.html')
    expect(cache.put).not.toHaveBeenCalled()
    expect(caches.open).not.toHaveBeenCalled()
  })

  it('passes the server answer, or the failure, through when no fallback is stored', async () => {
    const { navigate, fetch, caches } = worker()
    caches.match.mockResolvedValue(undefined)
    const down = new Response('bad gateway', { status: 502 })
    fetch.mockResolvedValueOnce(down)
    expect(await navigate('/employees').mock.calls[0][0]).toBe(down)
    const failure = new TypeError('offline')
    fetch.mockRejectedValueOnce(failure)
    await expect(navigate('/employees').mock.calls[0][0]).rejects.toBe(failure)
  })

  it('leaves API and cross-origin navigations untouched', () => {
    const { navigate, fetch, caches } = worker()
    for (const path of ['/api', '/api/v1/employees', 'https://elsewhere.invalid/']) {
      expect(navigate(path)).not.toHaveBeenCalled()
    }
    expect(fetch).not.toHaveBeenCalled()
    expect(caches.match).not.toHaveBeenCalled()
  })
})
