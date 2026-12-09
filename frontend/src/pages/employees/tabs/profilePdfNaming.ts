/**
 * Pure naming and filtering helpers for employee profile PDF filing.
 */

import type { VaultEntry, VaultTree } from '@/lib/api'

export const PROFILE_PDF_KIND = 'profile_pdfs' as const
export const VAULT_MANAGE_CAP = 'employees.vault.manage' as const
export const MAX_PROFILE_PDF_BYTES = 25 * 1024 * 1024

const PATH_SEPARATOR_RE = /[/\\\0]/
const DOTS_ONLY_RE = /^\.+$/

export function isPdfFilename(filename: string): boolean {
  return filename.toLowerCase().endsWith('.pdf')
}

export function stripPdfExtension(filename: string): string {
  return filename.replace(/(?:\.pdf)+$/i, '')
}

export function hasInvalidPathTokens(value: string): boolean {
  if (PATH_SEPARATOR_RE.test(value)) return true
  const trimmed = value.trim()
  return trimmed.length > 0 && DOTS_ONLY_RE.test(trimmed)
}

/**
 * Compute the final filed filename from an original PDF filename and an
 * operator's editable document name.
 *
 * - Blank/whitespace or bare `.pdf` falls back to `originalName`.
 * - Leaving the prefilled stem unchanged preserves `originalName`.
 * - Typing `.pdf` / `.PDF` / `.pdf.pdf` never produces `.pdf.pdf`.
 */
export function resolveFiledPdfName(originalName: string, editedName: string): string {
  const originalStem = stripPdfExtension(originalName)
  const trimmed = editedName.trim()
  if (!trimmed) return originalName
  const cleanedStem = stripPdfExtension(trimmed).trim()
  if (!cleanedStem || cleanedStem === originalStem) {
    return originalName
  }
  return `${cleanedStem}.pdf`
}

function parseTimestamp(value: string): number {
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? 0 : ms
}

/**
 * Extract only eligible filed PDFs for the active employee (never stale data
 * from a previous employee, never non-PDFs, never other vault folders).
 */
export function eligibleFiledPdfs(
  tree: VaultTree | undefined,
  employeeId: string,
): VaultEntry[] {
  if (!tree || tree.employee_id !== employeeId) return []
  const raw = tree.folders.profile_pdfs ?? []
  return raw
    .filter((entry) => entry.is_pdf && isPdfFilename(entry.filename))
    .sort((a, b) => {
      const delta = parseTimestamp(b.modified) - parseTimestamp(a.modified)
      return delta !== 0 ? delta : a.filename.localeCompare(b.filename)
    })
}
