// GSSG Manager service worker.
const OFFLINE_CACHE = 'gssg-offline-v2'

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(OFFLINE_CACHE)
    await cache.add('/offline.html')
    await self.skipWaiting()
  })())
})

// Hashed build assets (/assets/*) are content-addressed and immutable, so
// they are cached cache-first under a versioned name. Everything else —
// /api/ and HR data — is never cached here. (The page itself keeps a short,
// encrypted copy of a few screens: src/lib/deviceCache.ts, ADR 0013.)
// Navigations get a static offline fallback.
const ASSETS_CACHE = 'gssg-assets-v1'

self.addEventListener('activate', (e) =>
  e.waitUntil(
    (async () => {
      // Drop asset caches from older SW versions so stale chunks can't pile up.
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter((k) => (k.startsWith('gssg-assets-') && k !== ASSETS_CACHE) ||
            (k.startsWith('gssg-offline-') && k !== OFFLINE_CACHE))
          .map((k) => caches.delete(k)),
      )
      await self.clients.claim()
    })(),
  ),
)

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname === '/api' || url.pathname.startsWith('/api/')) return
  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      // A 5xx here means the server or its tunnel is down: every page is the same app file.
      let response, failure
      try {
        response = await fetch(event.request)
        if (response.status < 500) return response
      } catch (error) {
        failure = error
      }
      const fallback = await caches.match('/offline.html')
      if (fallback || response) return fallback || response
      throw failure
    })())
    return
  }

  if (
    event.request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    !url.pathname.startsWith('/assets/')
  ) {
    return // no respondWith — the request proceeds as if the SW weren't here
  }
  event.respondWith(
    (async () => {
      const hit = await caches.match(event.request)
      if (hit) return hit
      const response = await fetch(event.request)
      // Only cache real successes: opaque/error responses would poison an
      // immutable-URL cache until the version bumps.
      if (response.ok) {
        const cache = await caches.open(ASSETS_CACHE)
        await cache.put(event.request, response.clone())
      }
      return response
    })(),
  )
})

// --- Push handlers (Task 2) ---
self.addEventListener('push', (event) => {
  let data = { title: 'GSSG Manager', body: '', url: '/' }
  try {
    if (event.data) data = { ...data, ...event.data.json() }
  } catch (_e) {
    /* keep defaults */
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icons/icon-192.png?v=wordmark-1',
      badge: '/icons/badge-96.png?v=wordmark-1',
      data: { url: data.url },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = (event.notification.data && event.notification.data.url) || '/'
  event.waitUntil(
    (async () => {
      const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      // Prefer routing inside an already-open app window: focus it and let
      // React Router navigate client-side. `WindowClient.navigate()` is
      // unreliable in iOS standalone PWAs (it can land on a blank page), so we
      // postMessage instead and only fall back to a full load when no window
      // is open.
      for (const c of cs) {
        if ('focus' in c) {
          await c.focus()
          c.postMessage({ type: 'notification-navigate', url })
          return
        }
      }
      await self.clients.openWindow(url)
    })(),
  )
})
