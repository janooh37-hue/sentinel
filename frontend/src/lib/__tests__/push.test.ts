import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api, ApiError, type SessionUser } from '../api'
import i18n from '../i18n'
import { enablePush, logoutWithPush, syncPushSubscription, withPushDeviceLock } from '../push'

const ENDPOINT = 'https://web.push.apple.com/test-device'
const unsubscribe = vi.fn<() => Promise<boolean>>()
const browserSubscription = {
  endpoint: ENDPOINT,
  toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }),
  unsubscribe,
}
const requestPermission = vi.fn<() => Promise<NotificationPermission>>()
const getSubscription = vi.fn()
const subscribe = vi.fn()
const getRegistration = vi.fn()
const serviceWorkerDescriptor = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')

let permission: NotificationPermission

beforeEach(async () => {
  localStorage.clear()
  await i18n.changeLanguage('en')
  permission = 'default'
  requestPermission.mockReset().mockImplementation(async () => (permission = 'granted'))
  getSubscription.mockReset().mockResolvedValue(null)
  subscribe.mockReset().mockResolvedValue(browserSubscription)
  unsubscribe.mockReset().mockResolvedValue(true)
  getRegistration.mockReset().mockResolvedValue({
    active: { state: 'activated' },
    pushManager: { getSubscription, subscribe },
    getNotifications: () => Promise.resolve([]),
  })
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { getRegistration } })
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('PushManager', class {})
  vi.stubGlobal('Notification', { get permission() { return permission }, requestPermission })
  vi.spyOn(api, 'authMe').mockResolvedValue({ id: 7 } as SessionUser)
  vi.spyOn(api, 'getVapidPublicKey').mockResolvedValue({ public_key: 'AAAA' })
  vi.spyOn(api, 'subscribePush').mockResolvedValue(undefined)
  vi.spyOn(api, 'logout').mockResolvedValue(undefined)
})

afterEach(async () => {
  if (serviceWorkerDescriptor) Object.defineProperty(navigator, 'serviceWorker', serviceWorkerDescriptor)
  else Reflect.deleteProperty(navigator, 'serviceWorker')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

describe('Web Push activation', () => {
  it('prompts synchronously from the enable action, never during background sync', async () => {
    await syncPushSubscription(7)
    expect(requestPermission).not.toHaveBeenCalled()
    expect(getRegistration).not.toHaveBeenCalled()

    const pending = enablePush(7)
    // Safari's user activation must still be live, before any worker or network await.
    expect(requestPermission).toHaveBeenCalledOnce()
    expect(getRegistration).not.toHaveBeenCalled()
    expect(await pending).toBe('enabled')
    expect(api.subscribePush).toHaveBeenCalledWith({
      endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' }, locale: 'en',
    }, expect.any(AbortSignal))
  })

  it('lets the user retry when worker activation stalls and ignores late activation', async () => {
    vi.useFakeTimers()
    try {
      const worker = Object.assign(new EventTarget(), { state: 'installing' })
      const registration = {
        active: null as typeof worker | null, installing: worker, pushManager: { getSubscription, subscribe },
      }
      getRegistration.mockResolvedValue(registration)
      const result = vi.fn()
      void enablePush(7).then(result)
      await vi.advanceTimersByTimeAsync(3100)
      expect(result).toHaveBeenCalledWith('failed')
      registration.active = worker
      worker.state = 'activated'
      worker.dispatchEvent(new Event('statechange'))
      await vi.advanceTimersByTimeAsync(1)
      expect(subscribe).not.toHaveBeenCalled()
      expect(await enablePush(7)).toBe('enabled')
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for the worker to activate on a fresh install', async () => {
    const worker = Object.assign(new EventTarget(), { state: 'installing' })
    const registration = {
      active: null as typeof worker | null, installing: worker, pushManager: { getSubscription, subscribe },
    }
    getRegistration.mockResolvedValue(registration)
    const enabling = enablePush(7)
    await vi.waitFor(() => expect(getRegistration).toHaveBeenCalledOnce())
    expect(subscribe).not.toHaveBeenCalled()

    registration.active = worker
    worker.state = 'activated'
    worker.dispatchEvent(new Event('statechange'))
    expect(await enabling).toBe('enabled')
  })

  it('uses the same subscription on language changes without fetching a new key', async () => {
    getSubscription.mockResolvedValue(browserSubscription)
    permission = 'granted'
    expect(await syncPushSubscription(7)).toBe(true)
    await i18n.changeLanguage('ar')
    expect(await syncPushSubscription(7)).toBe(true)
    await syncPushSubscription(7)

    expect(api.subscribePush).toHaveBeenCalledTimes(2)
    expect(api.subscribePush).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: ENDPOINT, locale: 'ar' }), expect.any(AbortSignal))
    expect(requestPermission).not.toHaveBeenCalled()
    expect(api.getVapidPublicKey).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('never registers a fresh device when the permission request was dismissed', async () => {
    requestPermission.mockResolvedValue('default')
    expect(await enablePush(7)).toBe('default')
    expect(getRegistration).not.toHaveBeenCalled()
    expect(api.subscribePush).not.toHaveBeenCalled()
  })
})

describe('Push on a shared browser', () => {
  it('releases sign-out when both device operations stall and ignores a late registration', async () => {
    vi.useFakeTimers()
    try {
      permission = 'granted'
      let finish!: (value: typeof browserSubscription) => void
      subscribe.mockReturnValue(new Promise<typeof browserSubscription>(resolve => { finish = resolve }))
      const syncing = syncPushSubscription(7)
      await vi.advanceTimersByTimeAsync(1)
      expect(subscribe).toHaveBeenCalledOnce()
      getSubscription.mockResolvedValue(browserSubscription)
      unsubscribe.mockReturnValue(new Promise<boolean>(() => {}))
      const logout = withPushDeviceLock(() => logoutWithPush(7))
      await vi.advanceTimersByTimeAsync(6100)
      expect(unsubscribe).toHaveBeenCalledOnce()
      expect(api.logout).toHaveBeenCalledWith({ expected_user_id: 7, push_endpoint: ENDPOINT })
      expect(await syncing).toBe(false)
      await logout
      finish(browserSubscription)
      await vi.advanceTimersByTimeAsync(1)
      expect(api.subscribePush).not.toHaveBeenCalled()
      expect(localStorage.getItem('gssg.push.synced')).not.toContain('7|')
    } finally {
      vi.useRealTimers()
    }
  })
  it('ignores an old tab after the cookie changes and keeps the new owner attached', async () => {
    getSubscription.mockResolvedValue(browserSubscription)
    permission = 'granted'
    await syncPushSubscription(7)
    vi.mocked(api.authMe).mockResolvedValue({ id: 8 } as SessionUser)
    const nextEndpoint = 'https://web.push.apple.com/next-account'
    const nextSubscription = { ...browserSubscription, endpoint: nextEndpoint, unsubscribe: vi.fn() }
    subscribe.mockResolvedValue(nextSubscription)
    await syncPushSubscription(8)
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(api.subscribePush).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: nextEndpoint }), expect.any(AbortSignal))
    getSubscription.mockResolvedValue(nextSubscription)
    await i18n.changeLanguage('ar')

    // The tab for user 7 is stale; a locale refresh is not a license to
    // register with user 8's cookie or to remove their browser subscription.
    expect(await syncPushSubscription(7)).toBe(false)
    vi.mocked(api.logout).mockRejectedValue(new ApiError(409, 'SESSION_CHANGED', 'Account changed'))
    await withPushDeviceLock(() => logoutWithPush(7))

    expect(api.subscribePush).toHaveBeenCalledTimes(2)
    expect(api.logout).toHaveBeenCalledWith(expect.objectContaining({ expected_user_id: 7 }))
    expect(nextSubscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('revokes the cached endpoint even when the browser cannot return its subscription', async () => {
    permission = 'granted'
    getSubscription.mockResolvedValue(browserSubscription)
    await syncPushSubscription(7)
    vi.useFakeTimers()
    try {
      getSubscription.mockReturnValue(new Promise(() => {}))
      const signingOut = withPushDeviceLock(() => logoutWithPush(7))
      await vi.advanceTimersByTimeAsync(3100)
      await signingOut
      expect(api.logout).toHaveBeenCalledWith({ expected_user_id: 7, push_endpoint: ENDPOINT })
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not give a later account a device whose unsubscribe failed at logout', async () => {
    permission = 'granted'
    getSubscription.mockResolvedValue(browserSubscription)
    await syncPushSubscription(7)
    unsubscribe.mockResolvedValue(false)
    await withPushDeviceLock(() => logoutWithPush(7))
    vi.mocked(api.authMe).mockResolvedValue({ id: 8 } as SessionUser)
    expect(await syncPushSubscription(8)).toBe(false)
    expect(api.subscribePush).toHaveBeenCalledTimes(1)

    unsubscribe.mockResolvedValue(true)
    const next = 'https://web.push.apple.com/new-device'
    subscribe.mockResolvedValue({ ...browserSubscription, endpoint: next })
    expect(await syncPushSubscription(8)).toBe(true)
    expect(api.subscribePush).toHaveBeenLastCalledWith(expect.objectContaining({ endpoint: next }), expect.any(AbortSignal))
  })

  it('closes displayed notifications even when the push provider is offline', async () => {
    getSubscription.mockResolvedValue(browserSubscription)
    unsubscribe.mockRejectedValue(new Error('push provider unavailable'))
    const close = vi.fn()
    getRegistration.mockResolvedValue({
      pushManager: { getSubscription }, getNotifications: () => Promise.resolve([{ close }]),
    })
    await withPushDeviceLock(() => logoutWithPush(7))
    expect(api.logout).toHaveBeenCalledWith({ expected_user_id: 7, push_endpoint: ENDPOINT })
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })
})
