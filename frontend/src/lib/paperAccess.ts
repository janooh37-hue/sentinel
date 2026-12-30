/**
 * Capability predicates shared by the Records register, Books Ledger and the
 * paper-opening surfaces.
 *
 * `books.view` browses the Records register; `books.ledger` uses Books Ledger
 * and opens the papers a user wrote, received or was assigned. Either
 * capability can open a single paper; document creation also needs
 * `documents.generate` and the service capability.
 */

export const RECORDS_CAP = 'books.view'
export const BOOKS_LEDGER_CAP = 'books.ledger'
export const EMAIL_CAP = 'ledger.view'
export const EMAIL_SEND_CAP = 'ledger.send'
export const EMAIL_MANAGE_CAP = 'email.manage'

export function canSendEmail(has: (capability: string) => boolean): boolean {
  return has(EMAIL_CAP) && has(EMAIL_SEND_CAP)
}

export function canOpenPapers(has: (capability: string) => boolean): boolean {
  return has(RECORDS_CAP) || has(BOOKS_LEDGER_CAP)
}

/** A category is writable only when the user may both see and create in it. */
export function canWriteCategory(has: (capability: string) => boolean, code: string): boolean {
  return has(`books.category.${code}`) && has(`books.writecategory.${code}`)
}
