/**
 * Shared presentation helpers for the Security Permits module — badge tones,
 * i18n key mapping, and a couple of small formatters. Kept framework-free so
 * both the table and the detail dialog stay consistent.
 */
import type { TFunction } from 'i18next'

import { addDays, addMonths, addWeeks, addYears, format, isValid, subDays } from 'date-fns'

import { api, type PermitDerivedStatus, type PermitListItem, type PermitValidityPeriod, type PermitZone } from '@/lib/api'

export type Tone = 'neutral' | 'active' | 'warning' | 'danger' | 'info' | 'outline'

export function statusTone(status: PermitDerivedStatus): Tone {
  switch (status) {
    case 'active':
      return 'active'
    case 'upcoming':
      return 'info'
    case 'expiring':
      return 'warning'
    case 'expired':
      return 'danger'
    case 'revoked':
      return 'neutral'
  }
}

export function zoneTone(zone: PermitZone): Tone {
  switch (zone) {
    case 'green':
      return 'active'
    case 'red':
      return 'danger'
    case 'work_residence':
      return 'info' // blue
  }
}

/** The linked book's approval state as exposed on PermitRead. */
export type PermitApprovalState = 'none' | 'pending' | 'approved' | 'rejected' | 'returned'

export function approvalTone(state: PermitApprovalState): Tone {
  switch (state) {
    case 'none':
      return 'outline'
    case 'pending':
      return 'warning'
    case 'approved':
      return 'active'
    case 'rejected':
      return 'danger'
    case 'returned':
      return 'info'
  }
}

/** ISO date (YYYY-MM-DD or full timestamp) → locale-agnostic YYYY-MM-DD. */
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  return iso.slice(0, 10)
}

/** Locale long date ("22 Jul 2026" / Arabic), read as a UTC calendar day. */
export function fmtLongDate(iso: string, language: string): string {
  return new Intl.DateTimeFormat(language.startsWith('ar') ? language : 'en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${iso.slice(0, 10)}T00:00:00Z`))
}

/** Validity text + remaining-days text: register row, mobile card, quick view and dashboard widget. */
export function permitWindow(
  t: TFunction,
  language: string,
  row: PermitListItem,
): { validity: string; remaining: string | null } {
  const remaining =
    row.derived_status === 'revoked' || row.days_remaining == null
      ? null
      : row.days_remaining < 0
        ? t('permits.expired')
        : row.days_remaining === 0
          ? t('permits.endsToday')
          : t('permits.daysLeft', { count: row.days_remaining })
  return {
    validity: t('permits.validityFrom', {
      period: t(`permits.validityPeriod.${row.validity.unit}`, { count: row.validity.value }),
      date: fmtLongDate(row.start_date, language),
    }),
    remaining,
  }
}

/** The permit letter's book. One key, so the quick view, the full dialog's
 *  version list and row-hover prefetch share a single cached fetch. */
export const permitBookQuery = (bookId: number) => ({
  queryKey: ['books', 'permit', bookId] as const,
  queryFn: () => api.getBook(bookId),
})

/** Today in the UAE as YYYY-MM-DD. The UTC day is still yesterday until 4 AM here. */
export function todayISO(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date())
}

/** Last valid day of a period: the day before the same date N units later, as the server
 *  computes it (`period_end`). Months are clamped, so Jan 31 plus a month is Feb 28.
 *  Null when the period runs past what a date can hold. */
export function periodEnd(start: string, period: PermitValidityPeriod): string | null {
  const from = new Date(`${start}T00:00:00`)
  const add = { day: addDays, week: addWeeks, month: addMonths, year: addYears }[period.unit]
  const last = subDays(add(from, period.value), 1)
  if (!isValid(last) || last.getFullYear() > 9999) return null
  return format(last < from ? from : last, 'yyyy-MM-dd')
}

/** Status badge of a register row. A permit whose letter is not approved cannot be used
 *  yet, so its dates alone must not read as "active". */
export function rowStatus(
  t: TFunction,
  row: Pick<PermitListItem, 'derived_status' | 'approval_state' | 'letter_missing'>,
): { tone: Tone; label: string } {
  const running = row.derived_status === 'active' || row.derived_status === 'expiring'
  // No letter at all is not approved either; a letter this reader cannot open says nothing.
  if (running && (row.letter_missing || (row.approval_state && row.approval_state !== 'approved'))) {
    return { tone: 'neutral', label: t('permits.notApproved') }
  }
  return { tone: statusTone(row.derived_status), label: t(`permits.status.${row.derived_status}`) }
}

/** What a row is still missing: "2 UAE IDs missing · 1 licence missing". A revoked permit
 *  takes no more scans, so it asks for none. */
export function missingScans(
  t: TFunction,
  row: Pick<PermitListItem, 'missing_ids' | 'missing_licences' | 'derived_status'>,
): string | null {
  if (row.derived_status === 'revoked') return null
  const parts = [
    row.missing_ids ? t('permits.missing.ids', { count: row.missing_ids }) : null,
    row.missing_licences ? t('permits.missing.licences', { count: row.missing_licences }) : null,
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : null
}

/** The permit is about to end and nobody has renewed it. */
export const needsRenewal = (row: PermitListItem): boolean =>
  row.derived_status === 'expiring' && !row.renewed_by_id
