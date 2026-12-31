/** One owner for page changes, the phone key and queued cookie writes. The server
 * marker identifies a signed-in session across tabs. Until /me answers, the
 * local scope alone owns the initial read; it is never sent as a credential. */
export const SESSION_END_KEY = 'gssg.me.session'
const ACTIVE_KEY = 'gssg.me.open'
export const PAGE_HEADER = 'X-Portal-Page'

const IDLE_SECONDS = 30 * 60
const DEADLINE_KEY = 'gssg.me.deadline'
let scope: { marker: string | null; deadline: number; latest: number } = { marker: null, deadline: 0, latest: 0 }
let reschedule: (() => void) | undefined
let queue = Promise.resolve()

export function sessionMarker(): string | null {
  return scope.marker
}

export function isCurrentMarker(mark: string | null): boolean {
  return mark !== null && mark === scope.marker
}

/** Bind when starting work, not when its answer comes back. Replacing the scope
 * also invalidates a pending first read, even across two signed-out states. */
export function whileCurrent<Args extends unknown[]>(apply: (...args: Args) => void) {
  const started = scope
  return (...args: Args) => {
    if (scope === started) apply(...args)
  }
}

/** A suspended tab may receive a response or wake before a storage event. */
function reconcileDeadline(): void {
  if (!scope.marker) return
  try {
    const shared = localStorage.getItem(DEADLINE_KEY)
    if (!shared) return
    const [marker, start, end] = shared.split(':')
    const started = Number(start)
    const deadline = Number(end)
    if (marker === scope.marker && started > scope.latest && started <= Date.now() &&
        Number.isFinite(deadline) && deadline <= started + IDLE_SECONDS * 1000) {
      scope.latest = started
      scope.deadline = deadline
    }
  } catch {
    // The in-memory deadline still protects this tab.
  }
}

/** Only an authenticated server response can extend the page. Local edits do
 * not touch the server session. Account for time spent waiting for the reply. */
export function adoptMarker(marker: string, started: number, seconds = IDLE_SECONDS): void {
  if (scope.marker && scope.marker !== marker) return
  scope.marker = marker
  reconcileDeadline()
  if (started < scope.latest) {
    reschedule?.()
    return
  }
  scope.latest = started
  scope.deadline = started + Math.max(0, Math.min(seconds, IDLE_SECONDS)) * 1000
  try {
    const active = localStorage.getItem(ACTIVE_KEY)
    if (!active) localStorage.setItem(ACTIVE_KEY, marker)
    if (!active || active === marker) localStorage.setItem(DEADLINE_KEY, `${marker}:${started}:${scope.deadline}`)
  } catch {
    // The in-memory deadline still protects this tab.
  }
  reschedule?.()
}

export function openSession(marker: string): void {
  // This tab may still be on the sign-in screen when another tab opens a page.
  // Its next Set-Cookie replaces that page even though we never loaded it here.
  let previous = scope.marker
  try {
    previous = localStorage.getItem(ACTIVE_KEY) ?? previous
    localStorage.setItem(ACTIVE_KEY, marker)
  } catch {
    // Storage is optional. Never send the header of another tab.
  }
  if (previous && previous !== marker) broadcastEnd(previous)
  scope = { marker, deadline: Date.now() + IDLE_SECONDS * 1000, latest: 0 }
  reschedule?.()
}

export function resetSession(): void {
  scope = { marker: null, deadline: 0, latest: 0 }
  reschedule?.()
}

function broadcastEnd(marker: string): void {
  try {
    if (localStorage.getItem(ACTIVE_KEY) === marker) {
      localStorage.removeItem(ACTIVE_KEY)
      localStorage.removeItem(DEADLINE_KEY)
    }
    localStorage.setItem(SESSION_END_KEY, marker)
  } catch {
    // In private browsing other tabs still close on their next refused read.
  }
}

export function endSession(): void {
  if (scope.marker) broadcastEnd(scope.marker)
  resetSession()
}

export function listenForEnd(onEnd: () => void): () => void {
  let timer: number | undefined
  const check = () => {
    window.clearTimeout(timer)
    if (!scope.marker) return
    reconcileDeadline()
    const remaining = scope.deadline - Date.now()
    if (remaining > 0) {
      timer = window.setTimeout(check, remaining)
      return
    }
    endSession()
    onEnd()
  }
  const handler = (event: StorageEvent) => {
    if (event.key === DEADLINE_KEY && event.newValue) {
      check()
    } else if (event.key === SESSION_END_KEY && isCurrentMarker(event.newValue)) {
      resetSession()
      onEnd()
    }
  }
  reschedule = check
  check()
  window.addEventListener('storage', handler)
  window.addEventListener('pageshow', check)
  window.addEventListener('focus', check)
  document.addEventListener('visibilitychange', check)
  return () => {
    reschedule = undefined
    window.clearTimeout(timer)
    window.removeEventListener('storage', handler)
    window.removeEventListener('pageshow', check)
    window.removeEventListener('focus', check)
    document.removeEventListener('visibilitychange', check)
  }
}

/** All tabs share the HttpOnly cookie. Hold the origin lock until the response
 * (including cleanup of an unwanted sign-in) has been processed. */
export function exclusive<T>(work: () => Promise<T>): Promise<T> {
  if (navigator.locks?.request) return navigator.locks.request('gssg.me.cookie', work)
  // Older webviews without Web Locks can still order changes in this tab.
  const result = queue.then(work)
  queue = result.then(() => undefined, () => undefined)
  return result
}
