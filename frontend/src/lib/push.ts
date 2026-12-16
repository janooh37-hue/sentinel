import { api } from './api'
import i18n from './i18n'

const DEVICE_LOCK = 'gssg.push.device'
const SYNCED_KEY = 'gssg.push.synced'
const listeners = new Set<() => void>()
let lastSync: string | null = null
let localTail: Promise<unknown> = Promise.resolve()

/** Serialize changes to the shared cookie and the browser's one subscription. */
export async function withPushDeviceLock<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks?.request) return await navigator.locks.request(DEVICE_LOCK, work)
  // Also order operations within clients where the Web Locks API is absent.
  const next = localTail.then(work)
  localTail = next.catch(() => undefined)
  return next
}

/** Register the app worker, including for browsers with no Web Push support. */
export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker || !window.isSecureContext) return null
  try {
    return await navigator.serviceWorker.register('/sw.js', { scope: '/' })
  } catch {
    return null
  }
}

function permission(): NotificationPermission | null {
  return window.isSecureContext && navigator.serviceWorker &&
    typeof Notification !== 'undefined' && typeof PushManager !== 'undefined'
    ? Notification.permission
    : null
}

function readSync(): string | null {
  try {
    return localStorage.getItem(SYNCED_KEY)
  } catch {
    return lastSync
  }
}

function writeSync(value: string | null): void {
  lastSync = value
  try {
    if (value === null) localStorage.removeItem(SYNCED_KEY)
    else localStorage.setItem(SYNCED_KEY, value)
  } catch {
    // Keep the page-local result when storage is unavailable.
  }
  listeners.forEach((listener) => listener())
}

export function pushStatus(userId: number): NotificationPermission | 'enabled' | null {
  const state = permission()
  return state === 'granted' && readSync()?.startsWith(`${userId}|`) ? 'enabled' : state
}

export function watchPushStatus(listener: () => void): () => void {
  function storage(event: StorageEvent): void {
    if (event.key === SYNCED_KEY || event.key === null) listener()
  }
  listeners.add(listener)
  window.addEventListener('storage', storage)
  window.addEventListener('focus', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', storage)
    window.removeEventListener('focus', listener)
  }
}

async function activePushRegistration(): Promise<ServiceWorkerRegistration | null> {
  const reg = await navigator.serviceWorker.getRegistration('/') ?? await registerServiceWorker()
  if (!reg?.pushManager) return null
  if (reg.active?.state === 'activated') return reg
  // Fresh installs may still be downloading the offline page. A redundant
  // worker cannot become active, unlike a successful fresh installation.
  const worker = reg.installing ?? reg.waiting ?? reg.active
  if (!worker) return null
  return new Promise((resolve) => {
    const check = (): void => {
      const active = reg.active?.state === 'activated'
      if (active || worker.state === 'redundant') {
        worker.removeEventListener('statechange', check)
        resolve(active ? reg : null)
      }
    }
    worker.addEventListener('statechange', check)
    check()
  })
}

function applicationServerKey(base64: string): ArrayBuffer {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0)).buffer
}

// PushManager promises cannot be cancelled. Release the cookie lock on timeout,
// abort fetches, and fence late browser callbacks before they can write anything.
async function boundedPush(onTimeout: boolean, work: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
  const controller = new AbortController()
  let timer: number | undefined
  const deadline = new Promise<boolean>(resolve => {
    timer = window.setTimeout(() => {
      resolve(onTimeout)
      controller.abort()
    }, 3000)
  })
  try {
    return await Promise.race([work(controller.signal), deadline])
  } finally {
    window.clearTimeout(timer)
  }
}

async function detachBrowserPush(
  reg: ServiceWorkerRegistration | undefined,
  sub: PushSubscription | null | undefined,
  signal: AbortSignal,
): Promise<void> {
  try {
    await sub?.unsubscribe()
  } finally {
    // Clear notifications that have already reached this browser.
    if (!signal.aborted) {
      const shown = await reg?.getNotifications().catch(() => [])
      if (!signal.aborted) shown?.forEach((entry) => entry.close())
    }
  }
}

/** Reuse the subscription on login and locale changes; never prompt here. */
export async function syncPushSubscription(userId: number): Promise<boolean> {
  if (permission() !== 'granted') return false
  const reg = await activePushRegistration()
  if (!reg) return false
  return withPushDeviceLock(() => boundedPush(false, async signal => {
    let existing = await reg.pushManager.getSubscription()
    if (signal.aborted) return false
    const locale = i18n.language.startsWith('ar') ? 'ar' : 'en'
    const synced = readSync()
    if (existing && synced === `${userId}|${locale}|${existing.endpoint}`) return true
    // Another tab can switch the shared cookie while this tab still renders
    // the old user. Check under the same lock as login and logout.
    if ((await api.authMe(signal)).id !== userId || signal.aborted) return false
    if (existing && synced?.endsWith(`|${existing.endpoint}`) && !synced.startsWith(`${userId}|`)) {
      // This switch did not go through normal logout. A push queued for the
      // previous account must not arrive through the new account's endpoint.
      await detachBrowserPush(reg, existing, signal)
      if (signal.aborted) return false
      existing = null
      writeSync(null)
    }
    if (!existing) {
      const vapid = await api.getVapidPublicKey(signal)
      if (signal.aborted) return false
      existing = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: applicationServerKey(vapid.public_key),
      })
    }
    if (signal.aborted) return false
    const { endpoint } = existing
    const keys = existing.toJSON().keys
    if (!keys?.p256dh || !keys.auth) return false
    await api.subscribePush({ endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, locale }, signal)
    if (signal.aborted) return false
    writeSync(`${userId}|${locale}|${endpoint}`)
    return true
  }))
}

/** Called directly by the button, before awaiting the worker or the server. */
export async function enablePush(userId: number): Promise<'enabled' | 'denied' | 'default' | 'failed'> {
  const state = permission()
  if (!state) return 'failed'
  const choice = state === 'default' ? await Notification.requestPermission() : state
  if (choice !== 'granted') return choice
  return await syncPushSubscription(userId) ? 'enabled' : 'failed'
}

/** With the device lock held, detach while the old cookie still works. */
export async function detachPushForLogout(userId: number | undefined): Promise<boolean> {
  if (!navigator.serviceWorker) return true
  const saved = readSync()
  const prefix = `${userId}|`
  const sameDeviceOwner = !saved || saved.startsWith(prefix)
  return boundedPush(sameDeviceOwner, async signal => {
    const current = await api.authMe(signal).catch(() => null)
    if (signal.aborted || (current ? current.id !== userId : !sameDeviceOwner)) return false
    const reg = await navigator.serviceWorker.getRegistration('/').catch(() => undefined)
    const sub = await reg?.pushManager?.getSubscription().catch(() => null)
    if (signal.aborted) return false
    const endpoint = sub?.endpoint ?? (saved?.startsWith(prefix) ? saved.slice(saved.indexOf('|', prefix.length) + 1) : null)
    writeSync(null)
    await Promise.allSettled([
      endpoint ? api.unsubscribePush(endpoint, signal) : undefined,
      detachBrowserPush(reg, sub, signal),
    ])
    return true
  })
}
