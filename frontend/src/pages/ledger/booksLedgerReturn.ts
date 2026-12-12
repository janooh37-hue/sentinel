/**
 * "New book" from Ledger > Books.
 *
 * The desk place to come back to rides the history entry's router state as a
 * validated scope / folder / sort, never as a path and never in the URL. A
 * copied link, a typed URL, another service or another record therefore
 * carries no return, and the return can only ever lead to the Books desk.
 */
import type { BookSortKey, SessionUser } from '@/lib/api'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { scopedRoleOf } from '@/lib/scopedRole'

import type { Scope } from './BooksRail'

/** The one service the desk creates books with. */
export const LEDGER_BOOK_SERVICE = 'General Book'

export interface BooksLedgerPlace {
  scope: Scope
  folder: number | null
  sort: BookSortKey
}

type Has = (capability: string) => boolean
type User = Pick<SessionUser, 'scoped_role'> | null | undefined

const STATE_KEY = 'booksLedgerReturn'
const SCOPES: readonly unknown[] = ['incoming', 'done', 'outgoing', 'archived'] satisfies Scope[]
const SORT = /^-?(date|ref|subject|purpose|confidentiality|status)$/

/**
 * New book needs the desk (as LedgerPage grants it: `books.view`, no scoped
 * role), the General Book service, and the Word path end to end:
 * `books.create` reserves the reference, `books.edit` opens and finishes the
 * Word session.
 */
export function canStartLedgerBook(has: Has, user: User): boolean {
  return scopedRoleOf(user) === null
    && isQuickActionAllowed(LEDGER_BOOK_SERVICE, has)
    && has('books.create')
    && has('books.edit')
}

/** Router state that carries the place across one navigation. */
export function ledgerReturnState(place: BooksLedgerPlace): { [STATE_KEY]: BooksLedgerPlace } {
  return { [STATE_KEY]: { scope: place.scope, folder: place.folder, sort: place.sort } }
}

/**
 * The place this history entry should return to, or null when it carries none,
 * carries anything but a desk place, or the user may not open the desk.
 */
export function readLedgerReturn(state: unknown, has: Has, user: User): BooksLedgerPlace | null {
  if (!has('books.view') || scopedRoleOf(user) !== null || typeof state !== 'object' || state === null) return null
  const raw: unknown = (state as Record<string, unknown>)[STATE_KEY]
  if (typeof raw !== 'object' || raw === null) return null
  const { scope, folder, sort } = raw as Record<string, unknown>
  if (!SCOPES.includes(scope)) return null
  if (folder !== null && (typeof folder !== 'number' || !Number.isSafeInteger(folder) || folder <= 0)) return null
  if (typeof sort !== 'string' || !SORT.test(sort)) return null
  return { scope: scope as Scope, folder, sort: sort as BookSortKey }
}

/** The desk URL for a place; `bookId` opens that book on the desk. */
export function booksLedgerHref(place: BooksLedgerPlace, bookId?: number): string {
  const params = new URLSearchParams({ tab: 'books' })
  if (place.folder !== null) params.set('folder', String(place.folder))
  else if (place.scope !== 'incoming') params.set('scope', place.scope)
  if (place.sort !== '-date') params.set('sort', place.sort)
  if (bookId !== undefined) params.set('book', String(bookId))
  return `/ledger?${params}`
}
