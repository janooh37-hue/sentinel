/** One owner for page changes, the phone key and queued cookie writes. The server
 * marker identifies a signed-in session across tabs. Until /me answers, the
 * local scope alone owns the initial read; it is never sent as a credential. */
export const SESSION_END_KEY = 'gssg.me.session'
const ACTIVE_KEY = 'gssg.me.open'
export const PAGE_HEADER = 'X-Portal-Page'

let scope: { marker: string | null } = { marker: null }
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

export function adoptMarker(marker: string | null): void {
  if (!marker || scope.marker) return
  scope.marker = marker
  try {
    if (!localStorage.getItem(ACTIVE_KEY)) localStorage.setItem(ACTIVE_KEY, marker)
  } catch {
    // The in-memory marker still protects this tab.
  }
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
  scope = { marker }
}

export function resetSession(): void {
  scope = { marker: null }
}

export function broadcastEnd(marker: string): void {
  try {
    if (localStorage.getItem(ACTIVE_KEY) === marker) localStorage.removeItem(ACTIVE_KEY)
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
  const handler = (event: StorageEvent) => {
    if (event.key !== SESSION_END_KEY || !isCurrentMarker(event.newValue)) return
    resetSession()
    onEnd()
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}

/** A rejected call must not block the next sign-in. */
export function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work)
  queue = result.then(() => undefined, () => undefined)
  return result
}
