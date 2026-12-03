import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import source from '../../public/sw.js?raw'

function worker() {
  const handlers: Record<string, (event: unknown) => void> = {}
  const cache = { add: vi.fn().mockResolvedValue(undefined), put: vi.fn().mockResolvedValue(undefined) }
  const offline = new Response('static bilingual connection page')
  const caches = {
    open: vi.fn().mockResolvedValue(cache), match: vi.fn().mockResolvedValue(offline),
    keys: vi.fn().mockResolvedValue(['gssg-offline-v0', 'gssg-offline-v1', 'gssg-assets-v1', 'unrelated']),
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
    expect(caches.delete).toHaveBeenCalledExactlyOnceWith('gssg-offline-v0')
  })

  it('uses the static fallback only for thrown navigation failures and never stores HR pages', async () => {
    const { navigate, fetch, caches, cache, offline } = worker()
    const failure = new Response('server error', { status: 503 })
    fetch.mockResolvedValueOnce(failure)
    const online = navigate('/employees')
    expect(await online.mock.calls[0][0]).toBe(failure)
    expect(caches.match).not.toHaveBeenCalled()
    fetch.mockRejectedValueOnce(new TypeError('offline'))
    const disconnected = navigate('/books/42')
    expect(await disconnected.mock.calls[0][0]).toBe(offline)
    expect(caches.match).toHaveBeenCalledExactlyOnceWith('/offline.html')
    expect(cache.put).not.toHaveBeenCalled()
    expect(caches.open).not.toHaveBeenCalled()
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
