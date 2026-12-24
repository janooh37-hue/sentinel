/**
 * Canonical employee-number matcher — single source of truth.
 *
 * Employee ids are `G` or `T` followed by 3–4 digits, **no hyphen** (e.g. G2838,
 * T0123). The letter is part of the number: G0123 and T0123 are two people.
 * Backend mirror: `backend/app/core/employee_number.py`. The design-system's
 * hyphenated `G-1042` examples are illustrative only.
 *
 * Both the smart-link decorator (`smartLinks.ts`) and the suggestion-banner
 * detector (`employeeDetection.ts`) import from here so the two surfaces can't
 * drift apart. Regexes carry the global flag; callers that reuse them across
 * `.exec()` loops MUST reset `lastIndex` (see `smartLinks.ts`).
 */

/** Pattern body for an employee number (no anchors, no flags). */
export const G_NUMBER_SOURCE = String.raw`\b[GT]\d{3,4}\b`

/** Build a fresh global+case-insensitive matcher. Returns a new instance each
 * call so stateful `lastIndex` is never shared between unrelated consumers. */
export function gNumberRegex(): RegExp {
  return new RegExp(G_NUMBER_SOURCE, 'gi')
}

/** A whole field that is one employee number, in either letter case. */
export const EMPLOYEE_NUMBER = /^[GT]\d{3,4}$/i
