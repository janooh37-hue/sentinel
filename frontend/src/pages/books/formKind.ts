/**
 * subjectEmployeePart — splits the employee's name off a generated-form
 * subject for the Records page rail + register rows.
 *
 * The record's service/form type itself comes from the backend
 * (`BookRead.service_id`, rendered via `serviceLabels.ts`) — this module no
 * longer guesses it from the subject string. What's left is purely cosmetic:
 * stripping the "<form> — " prefix so rows can show form (bold) + employee
 * (muted) separately.
 */

import type { BookRead } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'

export interface FormKindOpts {
  /** Classified General Books carry a REAL operator subject — never parse it
   * as "<form> — <employee>" (a subject containing an em-dash used to display
   * as just its last word, labeled "Other records"). */
  classified?: boolean
}

/** Strip the form-name prefix so rows can show form (bold) + employee (muted).
 * "Leave Application Form - Saif Rashed" → "Saif Rashed"; returns '' when no
 * separator is present or the prefix is shorter than 8 characters (guards
 * against "Re:", "Fwd:", etc.). Separator chars: em-dash (—), colon (:),
 * hyphen (-) — hyphen is last in the class to avoid range interpretation.
 * Classified books return the WHOLE subject — it is not a "<form> — <name>"
 * composite. */
export function subjectEmployeePart(
  subject: string | null | undefined,
  opts?: FormKindOpts,
): string {
  const s = (subject ?? '').trim()
  if (opts?.classified) return s
  const m = s.match(/^([^:—-]{8,}?)\s*[:—-]\s*(.+)$/)
  return m ? m[2].trim() : ''
}

type AboutFields = Pick<
  BookRead,
  'subject' | 'classification_code' | 'employee_name_snapshot' | 'employee_name_ar'
>

/** Highlighter stroke under the name of the person a record is about. */
export const PERSON_MARKER =
  '-mx-0.5 box-decoration-clone bg-[linear-gradient(transparent_55%,var(--name-marker)_55%)] px-0.5 font-semibold text-foreground'

/** True when the text shown for the record is its employee's name. A classified
 * book's subject is operator text even when it reads like a name. */
export function namesItsEmployee(book: AboutFields): boolean {
  const text = book.classification_code ? '' : subjectEmployeePart(book.subject)
  return text !== '' && text === book.employee_name_snapshot?.trim()
}

/** True only for the subject the server writes itself, "<service id> — <employee>".
 * Any other prefix was typed by someone and must not be replaced by a form name. */
export function isGeneratedSubject(book: AboutFields & Pick<BookRead, 'service_id'>): boolean {
  if (!namesItsEmployee(book)) return false
  const subject = (book.subject ?? '').trim()
  const prefix = subject.slice(0, subject.length - subjectEmployeePart(subject).length)
  return prefix.replace(/\s*[:—-]\s*$/, '') === book.service_id
}

/** What a record is about: its employee, in the reader's language, or a classified
 * book's own subject. Text that is not the employee's name shows as it was written. */
export function recordAbout(book: AboutFields, language: string): string {
  const text = subjectEmployeePart(book.subject, { classified: !!book.classification_code })
  return namesItsEmployee(book)
    ? pickEmployeeName({ name_en: text, name_ar: book.employee_name_ar }, language)
    : text
}
