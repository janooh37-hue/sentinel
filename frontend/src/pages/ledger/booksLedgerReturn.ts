/**
 * "New book" from Ledger > Books.
 *
 * The desk place to come back to rides the history entry's router state as a
 * validated folder or account-bound draft, never as an arbitrary path. A
 * copied link, a typed URL, another service or another record therefore
 * carries no return, and the return can only ever lead to the Books desk.
 */
import type { BookSortKey, SessionUser } from '@/lib/api'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { scopedRoleOf } from '@/lib/scopedRole'

import type { Scope } from './BooksRail'

/** The one service the desk creates books with. */
export const LEDGER_BOOK_SERVICE = 'General Book'

export type BooksLedgerPlace = {
  draftId: number
  revision: number
  accountId: number
} | {
  scope: Scope
  folder: number | null
  sort: BookSortKey
}

type Has = (capability: string) => boolean
type User = (Pick<SessionUser, 'scoped_role'> & Partial<Pick<SessionUser, 'id'>>) | null | undefined

const STATE_KEY = 'booksLedgerReturn'
const SCOPES: readonly unknown[] = ['incoming', 'done', 'outgoing', 'archived'] satisfies Scope[]
const SORT = /^-?(date|ref|subject|purpose|confidentiality|status)$/

/**
 * New book needs the Books Ledger desk (`books.ledger`, no scoped role), the
 * General Book service, and the Word path end to end: `books.create` reserves
 * the reference, `books.edit` or `books.author` opens and finishes the Word session.
 */
export function canStartLedgerBook(has: Has, user: User): boolean {
  return scopedRoleOf(user) === null
    && has(BOOKS_LEDGER_CAP)
    && isQuickActionAllowed(LEDGER_BOOK_SERVICE, has)
    && has('books.create')
    && (has('books.edit') || has('books.author'))
}

/** Router state that carries the place across one navigation. */
export function ledgerReturnState(place: BooksLedgerPlace): { [STATE_KEY]: BooksLedgerPlace } {
  if ('draftId' in place) {
    const { draftId, revision, accountId } = place
    return { [STATE_KEY]: { draftId, revision, accountId } }
  }
  return { [STATE_KEY]: { scope: place.scope, folder: place.folder, sort: place.sort } }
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
  const { scope, folder, sort } = raw as Record<string, unknown>
  if (!SCOPES.includes(scope)) return null
  if (folder !== null && (typeof folder !== 'number' || !Number.isSafeInteger(folder) || folder <= 0)) return null
  if (typeof sort !== 'string' || !SORT.test(sort)) return null
  return { scope: scope as Scope, folder, sort: sort as BookSortKey }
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

/** The desk URL for a place; `bookId` opens a dossier only outside compose. */
export function booksLedgerHref(place: BooksLedgerPlace, bookId?: number): string {
  if ('draftId' in place) return `/ledger?tab=books&box=drafts&post=${place.draftId}`
  const params = new URLSearchParams({ tab: 'books' })
  if (place.folder !== null) params.set('folder', String(place.folder))
  else params.set('scope', place.scope)
  if (place.sort !== '-date') params.set('sort', place.sort)
  if (bookId !== undefined) params.set('book', String(bookId))
  return `/ledger?${params}`
}
