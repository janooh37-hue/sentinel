/**
 * Record delete guard — the client mirror of the server's `is_deletable`
 * (books.py / book_service.delete_book, which answers 409 otherwise).
 *
 * Voided records require the admin-only `books.delete_voided`; other records
 * require an open approval (none / returned / rejected). Both paths require
 * `books.delete`, writable full access, and no active Word edit session.
 *
 * UI contract: `noCapability` / `restricted` hide the delete control;
 * `inFlight` / `wordSession` show it disabled with the reason (`deleteReasonKey`).
 */
import type { BookRead } from '@/lib/api'

export type DeleteBlockReason = 'noCapability' | 'restricted' | 'inFlight' | 'wordSession'

/** The fields the guard reads; satisfied by `BookRead`. */
export type DeletableBook = Pick<
  BookRead,
  'approval_state' | 'access_scope' | 'can_write' | 'voided_at' | 'edit_session'
>

export function isDeleteDraft(book: Pick<DeletableBook, 'approval_state' | 'voided_at'> | undefined): boolean {
  return book?.approval_state === 'none' && !book.voided_at
}

const DELETABLE_STATES: Readonly<Record<string, true>> = {
  none: true,
  returned: true,
  rejected: true,
}

/**
 * Why `book` cannot be deleted by this user, or `null` when it can.
 * Order: noCapability, restricted, inFlight, wordSession.
 */
export function deleteBlockReason(
  book: DeletableBook,
  { has, isScopedRole }: { has: (cap: string) => boolean; isScopedRole: boolean },
): DeleteBlockReason | null {
  if (!has('books.delete')) return 'noCapability'
  if (isScopedRole || book.access_scope !== 'full' || !book.can_write) return 'restricted'
  if (book.voided_at) {
    if (!has('books.delete_voided')) return 'noCapability'
  } else if (!DELETABLE_STATES[book.approval_state]) return 'inFlight'
  if (book.edit_session?.state === 'active') return 'wordSession'
  return null
}

/**
 * i18n key explaining a disabled delete control. `null` for the reasons that
 * hide the control instead (`noCapability`, `restricted`).
 */
export function deleteReasonKey(
  reason: DeleteBlockReason | null,
): 'books.reason.inFlight' | 'books.reason.wordSession' | null {
  if (reason === 'inFlight') return 'books.reason.inFlight'
  if (reason === 'wordSession') return 'books.reason.wordSession'
  return null
}
