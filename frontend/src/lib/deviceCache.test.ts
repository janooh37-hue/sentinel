import { webcrypto } from 'node:crypto'

import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/lib/api'
import { closeDeviceCache, createQueryCache, DEVICE_CACHE_TTL_MS, openDeviceCache } from '@/lib/deviceCache'

const KEY = 'ab'.repeat(32)
const OTHER_KEY = 'cd'.repeat(32)
const EXPIRY = ['expiry', 30, 'all'] as const
const NOW = Date.UTC(2026, 9, 5, 5)

/** The one object store the module uses, over a Map. */
const disk = new Map<string, unknown>()
let closeConnection: (() => void) | undefined
function fakeIndexedDb(): unknown {
  const settle = <T extends object>(target: T, name: string): T => {
    queueMicrotask(() => (target as Record<string, (() => void) | undefined>)[name]?.())
    return target
  }
  const store = {
    get: (key: string) => ({ result: disk.get(key) }),
    put: (value: unknown, key: string) => { disk.set(key, value); return { result: key } },
    delete: (key: string) => { disk.delete(key); return { result: undefined } },
  }
  const db: { onclose?: () => void; transaction: () => object } = {
    transaction: () => settle({ objectStore: () => store }, 'oncomplete'),
  }
  closeConnection = () => db.onclose?.()
  return { open: () => settle({ result: db }, 'onsuccess') }
}

const newClient = (): QueryClient => new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
const stored = (): { data: ArrayBuffer } | undefined => disk.get('current') as { data: ArrayBuffer } | undefined

/** Work a session, let it save, and leave as a closed tab does. */
async function saveWith(fill: (client: QueryClient) => void, key = KEY): Promise<void> {
  const client = newClient()
  await openDeviceCache(client, key, { restore: false })
  fill(client)
  await vi.advanceTimersByTimeAsync(2_000)
  await vi.waitFor(() => expect(stored()).toBeDefined())
}

/** A fresh page: the module forgets its session, the disk stays. */
async function reopen(key = KEY, signal?: AbortSignal): Promise<QueryClient> {
  const copy = new Map(disk)
  closeDeviceCache()
  await vi.advanceTimersByTimeAsync(0)
  copy.forEach((value, name) => disk.set(name, value))
  const client = newClient()
  await openDeviceCache(client, key, { restore: true, signal })
  return client
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(NOW)
  disk.clear()
  vi.stubGlobal('indexedDB', fakeIndexedDb())
  vi.stubGlobal('crypto', webcrypto) // jsdom's has no `subtle`
})

afterEach(async () => {
  closeDeviceCache()
  await vi.advanceTimersByTimeAsync(0)
  closeConnection?.()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('deviceCache', () => {
  it('puts a kept query back and has its screen ask again at once', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, { items: ['old'] }))
    const client = await reopen()
    expect(client.getQueryData(EXPIRY)).toEqual({ items: ['old'] })

    const queryFn = vi.fn().mockResolvedValue({ items: ['new'] })
    const stop = new QueryObserver(client, { queryKey: EXPIRY, queryFn, staleTime: Infinity }).subscribe(() => {})
    await vi.waitFor(() => expect(client.getQueryData(EXPIRY)).toEqual({ items: ['new'] }))
    expect(queryFn).toHaveBeenCalledTimes(1)
    stop()
  })

  it.each([403, 404])('keeps a page from coming back in an outage once the server answered %i', async (status) => {
    const client = new QueryClient({ queryCache: createQueryCache(), defaultOptions: { queries: { retry: false } } })
    const keys = [['vehicle', 101], ['ledger-entry', 42, 'mine'], ['signature-editor', 42, 'measured'], ['employee-detail', 'G1', true], ['books', 'detail', 5], ['store', 'counts', 3]]
    for (const queryKey of keys) {
      client.setQueryData(queryKey, { id: 1 })
      for (const answer of [status, 503]) {
        await client.fetchQuery({ queryKey, queryFn: () => Promise.reject(new ApiError(answer, 'x', 'x')) }).catch(() => undefined)
        expect(client.getQueryData(queryKey), queryKey.join()).toBeUndefined()
      }
    }
    client.setQueryData(['vehicle', 7], { id: 7 })
    await client.fetchQuery({ queryKey: ['vehicle', 7], queryFn: () => Promise.reject(new ApiError(503, 'x', 'x')) }).catch(() => undefined)
    expect(client.getQueryData(['vehicle', 7])).toEqual({ id: 7 })
  })

  it('stores no plain text, no other query, and no mail, violation or record rows', async () => {
    const put = vi.spyOn(crypto.subtle, 'encrypt')
    await saveWith((client) => {
      client.setQueryData(['books', 'all', 'all', false, {}], { items: ['SECRET-RECORD'] })
      client.setQueryData(['ledger', 'unread-recent'], { items: ['SECRET-MAIL'] })
      client.setQueryData(['dashboard'], {
        totals: { loaned: 7 },
        my_records: { approved: 3, latest_approved: [{ subject: 'SECRET-SUBJECT' }] },
        unread_mail: { count: 4, latest: [{ subject: 'SECRET-MAIL' }] },
        open_violations: { count: 2, latest: [{ title: 'SECRET-VIOLATION' }] },
      })
    })
    const plain = new TextDecoder().decode(put.mock.calls[0][2] as Uint8Array)
    expect(plain).not.toContain('SECRET')
    expect(new TextDecoder().decode(stored()?.data)).not.toContain('loaned')

    const client = await reopen()
    expect(client.getQueryData(['dashboard'])).toEqual({
      totals: { loaned: 7 },
      my_records: { approved: 3, latest_approved: [] },
      unread_mail: { count: 4, latest: [] },
      open_violations: { count: 2, latest: [] },
    })
    put.mockRestore()
  })

  it('cannot be read with the key of another session', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'mine'))
    expect((await reopen(OTHER_KEY)).getQueryData(EXPIRY)).toBeUndefined()
  })

  it.each([
    ['just under eight hours', DEVICE_CACHE_TTL_MS - 10_000, 'kept'],
    ['eight hours', DEVICE_CACHE_TTL_MS, undefined],
  ])('after %s', async (_label, passed, expected) => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'kept'))
    vi.setSystemTime(NOW + passed)
    expect((await reopen()).getQueryData(EXPIRY)).toBe(expected)
  })

  it('does not renew the age of a result by saving it again', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'kept'))
    vi.setSystemTime(NOW + DEVICE_CACHE_TTL_MS - 60_000)
    const before = stored()
    await reopen()
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(stored()).not.toBe(before))
    vi.setSystemTime(NOW + DEVICE_CACHE_TTL_MS + 1)
    expect((await reopen()).getQueryData(EXPIRY)).toBeUndefined()
  })

  it('is not painted after midnight in Dubai, wherever the device is', async () => {
    vi.setSystemTime(Date.UTC(2026, 9, 5, 19, 50))
    await saveWith((client) => client.setQueryData(EXPIRY, 'yesterday'))
    vi.setSystemTime(Date.UTC(2026, 9, 5, 20, 10))
    expect((await reopen()).getQueryData(EXPIRY)).toBeUndefined()
  })

  it('takes a result away when the server now refuses it', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'lost'))
    const client = await reopen()
    const queryFn = vi.fn().mockRejectedValue(new ApiError(403, 'FORBIDDEN', 'No'))
    const observer = new QueryObserver(client, { queryKey: EXPIRY, queryFn })
    const stop = observer.subscribe(() => {})
    await vi.waitFor(() => expect(observer.getCurrentResult().isError).toBe(true))
    expect(observer.getCurrentResult().data).toBeUndefined()
    expect(queryFn).toHaveBeenCalledTimes(1)
    stop()
  })

  it('does not bring a refused result back after another failure, without any storage', async () => {
    const client = newClient()
    client.setQueryData(EXPIRY, 'refused')
    client.setQueryData(['permits-list'], 'other')
    const fail = (status: number, queryKey: readonly unknown[]) =>
      client.fetchQuery({ queryKey, queryFn: () => Promise.reject(new ApiError(status, 'FAILED', 'failed')) }).catch(() => {})
    await fail(401, EXPIRY)
    await fail(503, EXPIRY)
    await fail(503, ['permits-list'])
    expect(client.getQueryData(EXPIRY)).toBeUndefined()
    expect(client.getQueryData(['permits-list'])).toBe('other')
  })

  it('keeps a restored result, on screen and stored, when the server only fails', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'kept'))
    const before = stored()
    const client = await reopen()
    await client.fetchQuery({ queryKey: EXPIRY, queryFn: () => Promise.reject(new ApiError(503, 'DOWN', 'Down')) }).catch(() => {})
    expect(client.getQueryData(EXPIRY)).toBe('kept')

    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(stored()).not.toBe(before))
    const again = await reopen()
    expect(again.getQueryState(EXPIRY)).toMatchObject({ data: 'kept', status: 'success', error: null })
  })

  it.each([
    ['nothing read before', undefined],
    ['what was read after', 'without training rows'],
  ])('after a permission change stores %s', async (_label, readAfter) => {
    const client = newClient()
    await openDeviceCache(client, KEY, { restore: true })
    client.setQueryData(EXPIRY, 'with training rows')
    client.setQueryData(['permits-list'], 'not kept')

    vi.setSystemTime(NOW + 60_000)
    await openDeviceCache(client, OTHER_KEY, { restore: false })
    // What is on screen is asked for again; other lists are left alone.
    expect(client.getQueryState(EXPIRY)?.isInvalidated).toBe(true)
    expect(client.getQueryState(['permits-list'])?.isInvalidated).toBe(false)

    vi.setSystemTime(NOW + 61_000)
    if (readAfter) client.setQueryData(EXPIRY, readAfter)
    await vi.advanceTimersByTimeAsync(2_000)
    await vi.waitFor(() => expect(stored()).toBeDefined())
    expect((await reopen(OTHER_KEY)).getQueryData(EXPIRY)).toBe(readAfter)
  })

  it('deletes the copy on close, and a save still under way cannot bring it back', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'mine'))
    const client = newClient()
    await openDeviceCache(client, OTHER_KEY, { restore: false })
    client.setQueryData(EXPIRY, 'late')
    vi.advanceTimersByTime(2_000) // encryption has started and not finished
    closeDeviceCache()
    await vi.advanceTimersByTimeAsync(5_000)
    await new Promise((resolve) => setImmediate(resolve))
    expect(stored()).toBeUndefined()
  })

  it('restores nothing once a sign-in or sign-out has overtaken the question', async () => {
    await saveWith((client) => client.setQueryData(EXPIRY, 'earlier account'))
    const overtaken = new AbortController()
    overtaken.abort()
    expect((await reopen(KEY, overtaken.signal)).getQueryData(EXPIRY)).toBeUndefined()
  })

  it('does not hold up the app when storage never answers', async () => {
    vi.stubGlobal('indexedDB', { open: () => ({}) })
    const opened = vi.fn()
    void openDeviceCache(newClient(), KEY, { restore: true }).then(opened)
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(100)
      expect(opened).toHaveBeenCalled()
    })
    expect(Date.now() - NOW).toBeLessThan(3_000)
  })
})
