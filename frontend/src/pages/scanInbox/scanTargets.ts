import { canOpenPapers } from '@/lib/paperAccess'

/** Filing and looking up a filing destination have separate server gates. */
export function scanTargets(has: (cap: string) => boolean) {
  const fileBook = has('books.edit')
  const fileEmployee = has('employees.vault.manage')
  const searchBooks = fileBook && canOpenPapers(has)
  const searchEmployees = fileEmployee && (
    has('employees.view') || has('documents.generate') || has('uniform.edit') || has('users.manage')
  )
  return { fileBook, fileEmployee, searchBooks, searchEmployees }
}
