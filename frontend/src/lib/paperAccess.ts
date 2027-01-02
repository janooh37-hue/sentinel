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

/** Write in Word and correct a paper. `can_author` is the server's answer for someone
 *  who edits only the papers they created (`books.author`). */
export function canAuthorBook(
  book: { can_write?: boolean; can_author?: boolean } | null | undefined,
  has: (capability: string) => boolean,
): boolean {
  return book?.can_write === true && (has('books.edit') || book.can_author === true)
}

/** Their Reports always carry their own name, and they attach files only while writing.
 *  Denying `books.author` to a correspondent keeps both rules, as on the server. */
export function editsOnlyOwnPapers(
  has: (capability: string) => boolean,
  user: { role?: string } | null | undefined,
): boolean {
  return !has('books.edit') && (has('books.author') || user?.role === 'correspondent')
}

/** Both are written in Word: starting one reserves a number, then opens its Word page. */
const WORD_SERVICES: readonly string[] = ['General Book', 'Report']

/** Start a paper in Word and finish it: `books.create` covers the papers they create. Only a
 *  correspondent can lose that, by losing the `books.author` their role starts with.
 *  Scoped roles write their Reports under their own rules. */
export function canStartWordPaper(
  has: (capability: string) => boolean,
  user: { role?: string } | null | undefined,
): boolean {
  return has('books.create') && (has('books.edit') || has('books.author') || user?.role !== 'correspondent')
}

/** Whether to offer this service to someone without a scoped role. The General Book form
 *  is also where Word templates are managed. */
export function canStartService(
  service: string,
  has: (capability: string) => boolean,
  user: { role?: string } | null | undefined,
): boolean {
  return !WORD_SERVICES.includes(service) || canStartWordPaper(has, user) ||
    (service === 'General Book' && has('books.templates'))
}

/** Writing a General Book does not depend on what the user may read in Records. */
export function canWriteCategory(has: (capability: string) => boolean, code: string): boolean {
  return has(`books.writecategory.${code}`)
}
