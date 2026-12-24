import { ApiError, type ExpiryItem } from '@/lib/api'
import { normalizeDigits } from '@/lib/utils'

/** Scanned papers only: a training certificate is renewed by another course. */
export type Kind = Exclude<ExpiryItem['doc_type'], 'training'>
export type Folders = Record<Kind, File[]>
export const kinds = ['passport', 'uae_id'] as const

type Issue = 'invalid' | 'noId' | 'ambiguous' | 'unmatched' | 'duplicate' | 'wrongKind'
  | 'identity' | 'changed' | 'stale' | 'scanBusy' | 'incomplete' | 'scanFailed' | 'saveFailed' | 'future' | 'numberRequired'

export interface RenewalRow {
  file: File
  kind: Kind
  item?: ExpiryItem
  issue?: Issue
  scanIssue?: Issue
  saveIssue?: Issue
  review?: { digest: string; today: string; date: string; passportNo: string | null; included: boolean }
  saved?: boolean
}

export function matchFiles(folders: Folders, expired: ExpiryItem[]): RenewalRow[] {
  const byId = new Map(expired.filter(item => item.bucket === 'expired').map(item => [`${item.doc_type}:${item.employee_id}`, item]))
  const seen = new Map<string, RenewalRow>()
  const rows: RenewalRow[] = []
  for (const kind of kinds) {
    for (const file of folders[kind]) {
      const row: RenewalRow = { file, kind }
      rows.push(row)
      if (!/\.(pdf|jpe?g|png)$/i.test(file.name) || !file.size || file.size > 25 * 1024 * 1024) {
        row.issue = 'invalid'
        continue
      }
      // T with more digits is a passport number. Keep leading zeros. A folder and filename may repeat the same ID, never two different IDs.
      const path = normalizeDigits(file.webkitRelativePath || file.name)
      const ids = new Set(Array.from(path.matchAll(/(?:^|[^\p{L}\p{N}])(G[ _-]?\d+|T[ _-]?\d{3,4})(?![\p{L}\p{N}])/giu), m => m[1].toUpperCase().replace(/[ _-]/g, '')))
      // Only the entire filename stem can omit the letter, and then it means G. A conflicting folder ID still blocks filing.
      const numericName = /(?:^|\/)(\d+)\.[a-z]+$/i.exec(path)
      if (numericName) ids.add(`G${numericName[1]}`)
      const [id] = ids
      const key = `${kind}:${id}`
      const first = seen.get(key)
      if (!id) row.issue = 'noId'
      else if (ids.size > 1) row.issue = 'ambiguous'
      else if (!byId.has(key)) row.issue = 'unmatched'
      else if (first) row.issue = first.issue = 'duplicate'
      else {
        row.item = byId.get(key)
        seen.set(key, row)
      }
    }
  }
  return rows.sort((a, b) => Number(!!a.issue) - Number(!!b.issue))
}

export function renewalIssue(error: unknown, fallback: 'scanFailed' | 'saveFailed'): Issue {
  if (!(error instanceof ApiError)) return fallback
  switch (error.code) {
    case 'RENEWAL_FILE': return 'invalid'
    case 'RENEWAL_KIND': return 'wrongKind'
    case 'RENEWAL_IDENTITY': return 'identity'
    case 'RENEWAL_DATE': return 'future'
    case 'RENEWAL_NUMBER': return 'numberRequired'
    case 'RENEWAL_BUSY': return 'scanBusy'
    case 'RENEWAL_INCOMPLETE': return 'incomplete'
    case 'RENEWAL_STALE': return 'stale'
    case 'RENEWAL_CHANGED': return 'changed'
    default: return fallback
  }
}
