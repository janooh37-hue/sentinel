/**
 * formDrafts — per-template localStorage persistence for the Services form.
 *
 * Keyed by ``template_id`` so each form keeps its own draft independently;
 * the same key is loaded on mount and cleared on save. The two papers of one
 * service (Material Request) share the English id's draft. Storage exceptions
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
 * none, nothing is saved or restored. Tabs share a count of sign-ins and
 * sign-outs, so a late answer about an earlier session changes nothing.
 *
 * Two marks say what became of a Save. ``__sent`` lists the Saves of this draft
 * whose outcome is unknown: one is added as the request goes out, takes the
 * job's id once accepted, and leaves only when the server refuses it or the job
 * ends. It stays through every change, and while it is there the form warns
 * that it may already have been saved. ``__job`` names the job filing exactly
 * this text, so a later visit can ask it; newer text drops it.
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
/** Another tab signed in or out when this key changes. */
export const SESSION_KEY = 'gssg.draft-session'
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

/** How many sign-ins and sign-outs every tab has seen. Read it before asking
 *  the server who is signed in, and hand it on with the answer. */
export function draftSession(): number {
  try {
    return Number(window.localStorage.getItem(SESSION_KEY)) || 0
  } catch {
    return 0
  }
}

function countSession(): void {
  window.localStorage.setItem(SESSION_KEY, String(draftSession() + 1))
}

/**
 * A session for `userId` is confirmed: drop every draft that is not a live one
 * of theirs. Without `askedAt` this is a sign-in. With it, it is the server's
 * answer to a question asked then; after a later sign-in or sign-out it only
 * tells this tab who it is, and shared storage is left as it is.
 */
export function adoptDraftOwner(userId: number, askedAt?: number): void {
  ownerId = userId
  try {
    if (askedAt !== undefined && askedAt !== draftSession()) return
    // Removals come before writes, which a full storage refuses.
    for (const key of draftKeys()) {
      if (!readOwned(key, userId)) window.localStorage.removeItem(key)
    }
    window.localStorage.setItem(OWNER_KEY, String(userId))
    if (askedAt === undefined) countSession()
  } catch {
    // ignore
  }
}

/**
 * Signed out, or the session is gone: forget the owner and remove every draft.
 * `userId` is who signed out; a tab left over from an earlier session must not
 * take the drafts of the account that has since signed in. Nor may a refusal
 * of a question asked (`askedAt`) before a later sign-in or sign-out.
 */
export function endDraftSession(userId?: number, askedAt?: number): void {
  ownerId = null
  try {
    if (askedAt !== undefined && askedAt !== draftSession()) return
    const held = window.localStorage.getItem(OWNER_KEY)
    if (userId !== undefined && held !== null && held !== String(userId)) return
    window.localStorage.removeItem(OWNER_KEY)
    for (const key of draftKeys()) window.localStorage.removeItem(key)
    // Tabs ask again on each count. A sign-out is always news; a refusal only
    // while someone was still recorded, or refused tabs would ask each other forever.
    if (askedAt === undefined || held !== null) countSession()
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

/** A draft's version is what it holds, its author included and the marks of a
 *  Save not. Null: no draft. */
export function draftVersion(templateId: string): string | null {
  const draft = loadDraft(templateId)
  if (!draft) return null
  delete draft.__job
  delete draft.__sent
  return JSON.stringify(draft)
}

const sentOf = (draft: Record<string, unknown> | null): string[] => (draft?.__sent as string[] | undefined) ?? []

/** Returns the version written, or null when nothing was. */
export function saveDraft(
  templateId: string,
  values: Record<string, unknown>,
): string | null {
  try {
    const owner = currentOwner()
    // A caller that names its author may only write while that author is signed in.
    if (owner === null || (values.__ownerId !== undefined && values.__ownerId !== owner)) return null
    const content: Record<string, unknown> = { ...values, __ownerId: owner }
    delete content.__job
    delete content.__sent
    const held = loadDraft(templateId)
    // The same text stays with the job that is filing it; newer text does not.
    const job = draftVersion(templateId) === JSON.stringify(content) ? held?.__job : undefined
    // A doubt about an earlier Save stays with the form through every change.
    // Another employee's form is another draft.
    const sent = (held?.__employeeId ?? null) === (content.__employeeId ?? null) ? held?.__sent : undefined
    window.localStorage.setItem(
      keyFor(templateId),
      JSON.stringify({ ...content, __job: job, __sent: sent, __savedAt: Date.now() }),
    )
    return draftVersion(templateId)
  } catch {
    // Quota exceeded / private mode / serialisation error — give up silently.
    return null
  }
}

/**
 * Removes the draft only while it is still the `version` the caller wrote,
 * restored or sent: newer text, another tab's and another account's all stay.
 */
export function clearDraft(templateId: string, version: string | null): void {
  if (version === null || draftVersion(templateId) !== version) return
  try {
    window.localStorage.removeItem(keyFor(templateId))
  } catch {
    // ignore
  }
}

/** Sets or drops the marks, leaving the time of the last change as it was. */
function writeMarks(templateId: string, sent: string[], job: unknown): void {
  try {
    const key = keyFor(templateId)
    const draft = JSON.parse(window.localStorage.getItem(key) ?? 'null') as Record<string, unknown>
    window.localStorage.setItem(
      key,
      JSON.stringify({ ...draft, __job: job, __sent: sent.length ? sent : undefined }),
    )
  } catch {
    // ignore
  }
}

/** A Save of `version` is about to be asked for, under the name `send`. */
export function markDraftSent(templateId: string, version: string | null, send: string): void {
  if (version === null || draftVersion(templateId) !== version) return
  const draft = loadDraft(templateId)
  writeMarks(templateId, [...sentOf(draft), send], draft?.__job)
}

/** The server accepted `send`: the draft stays until `jobId` ends. Only the
 *  version that was sent is filed by it. */
export function markDraft(templateId: string, version: string | null, send: string, jobId: string): void {
  const draft = loadDraft(templateId)
  if (!draft) return
  const job = version !== null && draftVersion(templateId) === version ? jobId : draft.__job
  writeMarks(templateId, sentOf(draft).map((name) => (name === send ? jobId : name)), job)
}

/** The server refused `send`, so nothing was saved by it. */
export function unmarkDraft(templateId: string, send: string): void {
  const draft = loadDraft(templateId)
  if (draft) writeMarks(templateId, sentOf(draft).filter((name) => name !== send), draft.__job)
}

/** `jobId` ended, so it is in doubt no longer: the text it filed goes, and any
 *  other draft stays. */
export function settleDraftJob(templateId: string, jobId: string, filed: boolean): void {
  const draft = loadDraft(templateId)
  if (!draft) return
  const filing = draft.__job === jobId
  if (filing && filed) clearDraft(templateId, draftVersion(templateId))
  else writeMarks(templateId, sentOf(draft).filter((name) => name !== jobId), filing ? undefined : draft.__job)
}

/** Returns the localStorage key for a template — exported for tests. */
export function draftKeyFor(templateId: string): string {
  return keyFor(templateId)
}
