/**
 * formDrafts — per-template localStorage persistence for the Services form.
 *
 * Keyed by ``template_id`` so each form keeps its own draft independently;
 * the same key is loaded on mount and cleared on save. Storage exceptions
 * (private browsing, quota exceeded, JSON corruption) all degrade silently
 * to "no draft" rather than blocking the form.
 *
 * Convention: ``gssg.draft.<template_id>``. Values are the RHF form values
 * as JSON. We never persist file blobs or signature data URLs (RHF carries
 * them in state, but they're large and ephemeral); callers can opt in by
 * passing the full values object and the draft will just be larger.
 *
 * Desktops are shared, so a draft belongs to one account (``__ownerId``) and
 * lasts 24 hours from its last change. ``AuthProvider`` names the owner; with
 * none, nothing is saved or restored.
 *
 * Why localStorage and not the backend: the product owner asked for "if a
 * draft is saved and another book is generated, the next ref goes to the
 * new save" — i.e. drafts must NOT touch the global ref counter. The
 * simplest way to honour that is to keep drafts entirely client-side until
 * Save fires the ``commit=true`` request.
 */

const KEY_PREFIX = 'gssg.draft.'
// Shared by every tab, as the session cookie is: a tab left open from an
// earlier session can neither read nor write once the account changes.
const OWNER_KEY = 'gssg.draft-owner'
const TTL_MS = 24 * 60 * 60 * 1000

let ownerId: number | null = null

function keyFor(templateId: string): string {
  return `${KEY_PREFIX}${templateId}`
}

function currentOwner(): number | null {
  return ownerId !== null && window.localStorage.getItem(OWNER_KEY) === String(ownerId) ? ownerId : null
}

/** The stored draft, or null when it is unreadable, expired or not `owner`'s. */
function readOwned(key: string, owner: number): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const draft = parsed as Record<string, unknown>
    const savedAt = draft.__savedAt
    if (draft.__ownerId !== owner || typeof savedAt !== 'number' || Date.now() - savedAt >= TTL_MS) return null
    return draft
  } catch {
    return null
  }
}

function draftKeys(): string[] {
  const keys: string[] = []
  for (let i = 0; i < window.localStorage.length; i += 1) {
    const k = window.localStorage.key(i)
    if (k && k.startsWith(KEY_PREFIX)) keys.push(k)
  }
  return keys
}

/** Whether `userId` still holds the signed-in session, in this tab and every other. */
export function isDraftOwner(userId: number): boolean {
  try {
    return currentOwner() === userId
  } catch {
    return false
  }
}

/** A session for `userId` is confirmed: drop every draft that is not a live one of theirs. */
export function adoptDraftOwner(userId: number): void {
  ownerId = userId
  try {
    window.localStorage.setItem(OWNER_KEY, String(userId))
    for (const key of draftKeys()) {
      if (!readOwned(key, userId)) window.localStorage.removeItem(key)
    }
  } catch {
    // ignore
  }
}

/**
 * Signed out, or the session is gone: forget the owner and remove every draft.
 * `userId` is who signed out; a tab left over from an earlier session must not
 * take the drafts of the account that has since signed in.
 */
export function endDraftSession(userId?: number): void {
  ownerId = null
  try {
    const held = window.localStorage.getItem(OWNER_KEY)
    if (userId !== undefined && held !== null && held !== String(userId)) return
    window.localStorage.removeItem(OWNER_KEY)
    for (const key of draftKeys()) window.localStorage.removeItem(key)
  } catch {
    // ignore
  }
}

export function loadDraft(templateId: string): Record<string, unknown> | null {
  try {
    const owner = currentOwner()
    if (owner === null) return null
    const draft = readOwned(keyFor(templateId), owner)
    if (!draft) {
      window.localStorage.removeItem(keyFor(templateId))
      return null
    }
    delete draft.__savedAt
    return draft
  } catch {
    return null
  }
}

export function saveDraft(
  templateId: string,
  values: Record<string, unknown>,
): void {
  try {
    const owner = currentOwner()
    // A caller that names its author may only write while that author is signed in.
    if (owner === null || (values.__ownerId !== undefined && values.__ownerId !== owner)) return
    window.localStorage.setItem(
      keyFor(templateId),
      JSON.stringify({ ...values, __ownerId: owner, __savedAt: Date.now() }),
    )
  } catch {
    // Quota exceeded / private mode / serialisation error — give up silently.
  }
}

/**
 * Removes a draft for the signed-in account only: a tab left from an earlier
 * session, or a caller naming another `author`, removes nothing.
 */
export function clearDraft(templateId: string, author?: number): void {
  try {
    const owner = currentOwner()
    if (owner === null || (author !== undefined && author !== owner)) return
    window.localStorage.removeItem(keyFor(templateId))
  } catch {
    // ignore
  }
}

/** Returns the localStorage key for a template — exported for tests. */
export function draftKeyFor(templateId: string): string {
  return keyFor(templateId)
}
