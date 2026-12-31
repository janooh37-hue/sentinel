/**
 * "New book" and "New report" from the Books Ledger desk and its composer.
 *
 * The desk place to come back to rides the history entry's router state as a
 * validated folder or account-bound draft, never as an arbitrary path. A
 * copied link, a typed URL, another service or another record therefore
 * carries no return, and the return can only ever lead to the Books desk.
 */
import type { SessionUser } from '@/lib/api'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { scopedRoleOf } from '@/lib/scopedRole'

/** The correspondence boxes of the desk, in rail order. */
export const LEDGER_BOXES = ['inbox', 'review', 'sent', 'drafts', 'done', 'archived', 'team'] as const
export type LedgerBox = typeof LEDGER_BOXES[number]

/** The services the desk writes papers with. Both are written in Word. */
export const LEDGER_PAPER_SERVICES = ['General Book', 'Report'] as const
export type LedgerPaperService = typeof LEDGER_PAPER_SERVICES[number]

export function isLedgerPaperService(service: string | null): service is LedgerPaperService {
  return LEDGER_PAPER_SERVICES.some((id) => id === service)
}

export type BooksLedgerPlace = {
  draftId: number
  revision: number
  accountId: number
} | {
  box: LedgerBox
  /** A Record folder, which wins over the box. */
  folder: number | null
}

type Has = (capability: string) => boolean
type User = (Pick<SessionUser, 'scoped_role'> & Partial<Pick<SessionUser, 'id'>>) | null | undefined

const STATE_KEY = 'booksLedgerReturn'

/**
 * The papers this person can start here. Each needs the Books Ledger desk
 * (`books.ledger`, no scoped role), its own service, and the Word path end to end:
 * `books.create` starts the paper, `books.edit` or `books.author` opens and
 * finishes the Word session.
 */
export function ledgerPaperServices(has: Has, user: User): LedgerPaperService[] {
  if (scopedRoleOf(user) !== null || !has(BOOKS_LEDGER_CAP) || !has('books.create')
    || !(has('books.edit') || has('books.author'))) return []
  return LEDGER_PAPER_SERVICES.filter((service) => isQuickActionAllowed(service, has))
}

/** Router state that carries the place across one navigation. */
export function ledgerReturnState(place: BooksLedgerPlace): { [STATE_KEY]: BooksLedgerPlace } {
  if ('draftId' in place) {
    const { draftId, revision, accountId } = place
    return { [STATE_KEY]: { draftId, revision, accountId } }
  }
  return { [STATE_KEY]: { box: place.box, folder: place.folder } }
}

/**
 * The place this history entry should return to, or null when it carries none,
 * carries anything but a desk place, or the user may not open the desk.
 */
export function readLedgerReturn(state: unknown, has: Has, user: User): BooksLedgerPlace | null {
  if (!has(BOOKS_LEDGER_CAP) || scopedRoleOf(user) !== null || typeof state !== 'object' || state === null) return null
  const raw: unknown = (state as Record<string, unknown>)[STATE_KEY]
  if (typeof raw !== 'object' || raw === null) return null
  if ('draftId' in raw) {
    const { draftId, accountId, revision } = raw as Record<string, unknown>
    if (!positiveId(draftId) || !positiveId(revision) || !positiveId(accountId) || accountId !== user?.id) return null
    return { draftId, revision, accountId }
  }
  const { box, folder } = raw as Record<string, unknown>
  const known = LEDGER_BOXES.find((key) => key === box)
  if (!known || (folder !== null && !positiveId(folder))) return null
  return { box: known, folder }
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/** A link can open a draft, but cannot instruct it to attach a Record. */
export function createdRecordState(place: BooksLedgerPlace, bookId: number) {
  return 'draftId' in place ? { ...ledgerReturnState(place), createdRecord: bookId } : undefined
}

export function readCreatedRecord(state: unknown, has: Has, user: User, draftId: number) {
  const place = readLedgerReturn(state, has, user)
  if (!place || !('draftId' in place) || place.draftId !== draftId) return null
  const id = (state as Record<string, unknown>).createdRecord
  return positiveId(id) ? { id, revision: place.revision } : null
}

/** The desk URL for a place; `bookId` opens that Record only outside compose. */
export function booksLedgerHref(place: BooksLedgerPlace, bookId?: number): string {
  if ('draftId' in place) return `/ledger?tab=books&box=drafts&post=${place.draftId}`
  const params = new URLSearchParams({ tab: 'books' })
  if (place.folder !== null) params.set('folder', String(place.folder))
  else params.set('box', place.box)
  if (bookId !== undefined) params.set('book', String(bookId))
  return `/ledger?${params}`
}
