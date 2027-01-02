/**
 * deviceCache — an encrypted copy of a few query results on this device, so
 * that reopening the app paints Home and Expiry at once and refreshes them
 * behind, instead of starting from empty screens.
 *
 * What makes it safe to keep:
 * - Nothing is read before `GET /auth/me` has confirmed the session, and the
 *   key comes only with that answer. The server derives it from the session
 *   token, the password and the capabilities, so after a sign-out, a password
 *   change or a permission change what was stored can no longer be read.
 * - Only the queries in `KEPT` are stored, without the parts that could quote
 *   mail, a violation or a confidential record.
 * - A result is never painted more than eight hours after the server gave it,
 *   nor on a later day, and whatever is painted is asked for again at once.
 *
 * Every failure (private browsing, no secure context, full disk, wrong key)
 * means "nothing stored": the app then loads as it does without this file.
 */

import { dehydrate, hydrate, QueryCache, type DehydratedState, type QueryClient, type QueryKey } from '@tanstack/react-query'

import type { ApprovalSummaryResponse, DashboardSummary } from '@/lib/api'
import { isRefusal } from '@/lib/queryFailure'
import { lostAccess } from '@/pages/employees/useScopedRead'

const DB_NAME = 'gssg-device-cache'
const STORE = 'snapshot'
const SNAPSHOT = 'current'
export const DEVICE_CACHE_TTL_MS = 8 * 60 * 60_000
const SAVE_DELAY_MS = 2_000
/** Opening must never wait on a stuck IndexedDB. */
const RESTORE_LIMIT_MS = 500
// Another build may read the same query differently. The bundler hashes this
// chunk's name, so its URL changes with every build that changes the app.
const BUILD = import.meta.url

interface StoredSnapshot {
  savedAt: number
  iv: Uint8Array<ArrayBuffer>
  data: ArrayBuffer
}

interface Snapshot {
  build: string
  state: DehydratedState
}

type Keep = (data: unknown) => unknown
const whole: Keep = (data) => data

/** Counts stay; the rows that quote mail, violations or records do not. */
function keepDashboard(data: unknown): unknown {
  const summary = data as DashboardSummary
  return {
    ...summary,
    my_records: summary.my_records && { ...summary.my_records, latest_approved: [] },
    unread_mail: summary.unread_mail && { ...summary.unread_mail, latest: [] },
    open_violations: summary.open_violations && { ...summary.open_violations, latest: [] },
  } satisfies DashboardSummary
}

function keepApprovalSummary(data: unknown): unknown {
  const summary = data as ApprovalSummaryResponse
  return {
    ...summary,
    signature: { ...summary.signature, oldest: null },
    review: { ...summary.review, oldest: null },
    sent: { ...summary.sent, oldest: null },
  } satisfies ApprovalSummaryResponse
}

/** The only queries stored, each with what of its result may be. Adding one is
 *  a decision about data on staff devices: no mail, no record contents, no
 *  identity numbers. */
const KEPT: readonly { matches: (key: QueryKey) => boolean; keep: Keep }[] = [
  { matches: ([a, ...rest]) => a === 'my-capabilities' && rest.length === 0, keep: whole },
  { matches: ([a, ...rest]) => a === 'dashboard' && rest.length === 0, keep: keepDashboard },
  { matches: ([a]) => a === 'dashboard-layout', keep: whole },
  { matches: ([a, ...rest]) => a === 'book-categories' && rest.length === 0, keep: whole },
  { matches: ([a, b]) => a === 'books' && b === 'facets', keep: whole },
  { matches: ([a, b]) => a === 'books' && b === 'approval-summary', keep: keepApprovalSummary },
  { matches: ([a]) => a === 'expiry', keep: whole },
]

const keptRule = (key: QueryKey): (typeof KEPT)[number] | undefined => KEPT.find((rule) => rule.matches(key))

/** What a whole page is about. Several screens read these, so the rule is here and not on
 *  each read: refused or gone, they drop like a result marked `dropOnRefusal`. */
const PAGE_DATA: ReadonlySet<unknown> = new Set([
  'employee-detail', 'ledger-entry', 'signature-editor', 'signature-history', 'training',
  'vehicle', 'vehicle-accidents', 'vehicle-sites', 'word-session', 'word-template-session',
])
const isPageData = ([root, kind, ...rest]: QueryKey): boolean => PAGE_DATA.has(root) ||
  (root === 'books' && (kind === 'detail' || (typeof kind === 'number' && rest.length === 0))) ||
  (root === 'store' && kind === 'counts') || (root === 'feedback' && kind === 'mine')

const organizationDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' })

/**
 * The app's query cache. It drops a kept result, page data, or one marked `dropOnRefusal`,
 * the moment the server refuses it, on every device, so that a later failure of
 * another kind cannot bring it back on screen. Page data and a marked result also go
 * when the server says that it no longer exists.
 */
export function createQueryCache(): QueryCache {
  const cache = new QueryCache({
    onError: (error, query) => {
      const refused = query.meta?.dropOnRefusal || isPageData(query.queryKey) ? lostAccess(error) : isRefusal(error) && keptRule(query.queryKey)
      if (!refused) return
      query.setState({ data: undefined, dataUpdatedAt: 0 })
      if (query.queryKey[0] !== 'expiry') return
      // Every expiry window and the list use the same view permission. A late
      // response from another window must not restore data after a refusal.
      for (const other of cache.findAll({ queryKey: ['expiry'] })) {
        if (other === query) continue
        void other.cancel({ silent: true })
        other.setState({ data: undefined, dataUpdatedAt: 0, error, status: 'error', fetchStatus: 'idle' })
      }
    },
  })
  return cache
}

function isLive(updatedAt: number): boolean {
  const now = Date.now()
  // "On leave today" and "days left" are wrong after the server's midnight,
  // however recent, wherever this device is.
  return updatedAt <= now && now - updatedAt < DEVICE_CACHE_TTL_MS &&
    organizationDay.format(updatedAt) === organizationDay.format(now)
}

// ─── Storage ─────────────────────────────────────────────────────────────────

let database: Promise<IDBDatabase> | null = null

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE) }
    request.onsuccess = () => {
      // The browser may close it (storage cleared): the next use opens it again.
      request.result.onclose = () => { database = null }
      resolve(request.result)
    }
    request.onerror = () => reject(request.error ?? new Error('IndexedDB failed to open'))
  }).catch((error: unknown) => {
    database = null
    throw error
  })
  return database
}

async function withStore<T>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<T> | null,
): Promise<T | undefined> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode)
    const request = use(transaction.objectStore(STORE))
    transaction.oncomplete = () => resolve(request?.result)
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'))
  })
}

async function removeSnapshot(): Promise<void> {
  if (typeof indexedDB === 'undefined') return
  try {
    await withStore('readwrite', (store) => store.delete(SNAPSHOT))
  } catch {
    // Unreadable without the key in any case.
  }
}

function importKey(hex: string): Promise<CryptoKey> {
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16))
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

// ─── One session ─────────────────────────────────────────────────────────────

interface Session {
  hex: string
  key: CryptoKey
  stop: () => void
}

let session: Session | null = null
/** Bumped whenever the session changes, so that slower work can tell it is late. */
let generation = 0
/** Only results newer than this may be stored: the last permission change. */
let cutoff = 0

/** Forget the key and remove what is stored: signed out, or another account. */
export function closeDeviceCache(): void {
  generation += 1
  cutoff = 0
  session?.stop()
  session = null
  void removeSnapshot()
}

function follow(client: QueryClient, key: CryptoKey): () => void {
  const mine = generation
  let timer: number | undefined

  const save = async (): Promise<void> => {
    try {
      const state = dehydrate(client, {
        shouldDehydrateMutation: () => false,
        shouldDehydrateQuery: ({ queryKey, state: { data, dataUpdatedAt } }) =>
          data !== undefined && dataUpdatedAt > cutoff && isLive(dataUpdatedAt) && keptRule(queryKey) !== undefined,
      })
      const snapshot: Snapshot = {
        build: BUILD,
        state: {
          ...state,
          queries: state.queries.map((query) => ({
            ...query,
            state: {
              ...query.state,
              data: keptRule(query.queryKey)?.keep(query.state.data),
              // A refresh that failed says nothing about the result before it.
              status: 'success',
              error: null,
              fetchFailureCount: 0,
              fetchFailureReason: null,
            },
          })),
        },
      }
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(snapshot)))
      const stored: StoredSnapshot = { savedAt: Date.now(), iv, data }
      // Checked inside the transaction: one opened by a later close comes after it.
      await withStore('readwrite', (store) => (mine === generation ? store.put(stored, SNAPSHOT) : null))
    } catch {
      // Full or blocked storage: keep working without a copy.
    }
  }
  const saveSoon = (): void => {
    timer ??= window.setTimeout(() => {
      timer = undefined
      void save()
    }, SAVE_DELAY_MS)
  }

  const unsubscribe = client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || !keptRule(event.query.queryKey)) return
    const { action } = event
    // A refused result is gone from the cache by then, so it leaves the copy too.
    if (action.type === 'success' || (action.type === 'error' && isRefusal(action.error))) saveSoon()
  })
  saveSoon()
  return () => {
    unsubscribe()
    window.clearTimeout(timer)
  }
}

async function readSnapshot(key: CryptoKey): Promise<DehydratedState | null> {
  const stored = (await withStore('readonly', (store) => store.get(SNAPSHOT))) as StoredSnapshot | undefined
  if (!stored || !isLive(stored.savedAt)) return null
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: stored.iv }, key, stored.data)
  const snapshot = JSON.parse(new TextDecoder().decode(plain)) as Snapshot
  return snapshot.build === BUILD ? snapshot.state : null
}

/**
 * The server confirmed a session and gave its key. On the app's first answer
 * (`restore`) this waits, briefly, to put back what was stored. `signal` is the
 * question's own: when a sign-in or sign-out has overtaken it, nothing happens.
 */
export async function openDeviceCache(
  client: QueryClient,
  hex: string | null | undefined,
  { restore, signal }: { restore: boolean; signal?: AbortSignal },
): Promise<void> {
  if (!hex || session?.hex === hex) return
  if (typeof indexedDB === 'undefined' || !globalThis.crypto?.subtle) return
  // Another key in the same session: the password, role or permissions changed.
  // What was read before must not go into the new copy.
  if (session) cutoff = Date.now()
  session?.stop()
  session = null
  generation += 1
  const mine = generation
  const isLate = (): boolean => mine !== generation || signal?.aborted === true

  try {
    const key = await importKey(hex)
    let state: DehydratedState | null = null
    if (restore) {
      let limit: number | undefined
      state = await Promise.race([
        readSnapshot(key).catch(() => null),
        new Promise<null>((resolve) => { limit = window.setTimeout(() => resolve(null), RESTORE_LIMIT_MS) }),
      ])
      window.clearTimeout(limit)
    }
    if (isLate()) return

    const queries = (state?.queries ?? [])
      .filter((query) => keptRule(query.queryKey) && isLive(query.state.dataUpdatedAt))
      // Invalidated, so that whoever shows it also asks for it again.
      .map((query) => ({ ...query, state: { ...query.state, isInvalidated: true } }))
    hydrate(client, { mutations: [], queries })
    session = { hex, key, stop: follow(client, key) }
    if (cutoff) void client.invalidateQueries({ predicate: (query) => keptRule(query.queryKey) !== undefined })
  } catch {
    // No copy this time.
  }
}
