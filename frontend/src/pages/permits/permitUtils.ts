/**
 * Shared presentation helpers for the Security Permits module — badge tones,
 * i18n key mapping, and a couple of small formatters. Kept framework-free so
 * both the table and the detail dialog stay consistent.
 */
import type { TFunction } from 'i18next'

import { api, type PermitDerivedStatus, type PermitListItem, type PermitZone } from '@/lib/api'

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

/** Today as YYYY-MM-DD, for date-input `min` bounds. */
export function todayISO(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Today + `days` as YYYY-MM-DD. Used for a sensible default permit window so
 * new permits aren't born inside the "expiring" threshold. */
export function plusDaysISO(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}
