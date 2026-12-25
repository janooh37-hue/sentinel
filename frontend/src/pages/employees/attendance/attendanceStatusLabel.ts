/**
 * The words for a judged day, shared by every attendance surface.
 *
 * Colour comes from `rowState()` alone (see `AttendanceStatusDot`); this only
 * names the same verdict, adding the two facts a dot cannot carry: whether a
 * present person is still on site, and which leave excuses the day.
 */

import type { TFunction } from 'i18next'

import { isTrainingLabel, trainingLabel } from '@/lib/training'

import type { AttendanceRow, RowState } from './attendanceModel'

/** The paper language may differ from the interface language. */
export function holidayLabel(t: TFunction, language: string, name: AttendanceRow['holiday_name']): string | null {
  if (!name) return null
  return `${t('attendance.review.reasons.office_public_holiday')} · ${language.startsWith('ar') ? name.ar : name.en}`
}

/** Don't repeat the holiday prefix when it is itself the reason for the day off. */
export function attendanceReasonLabel(reason: string, code: unknown, holiday: string | null): string {
  if (!holiday) return reason
  return code === 'OFFICE_PUBLIC_HOLIDAY' ? holiday : `${reason} · ${holiday}`
}

export interface StatusLabelFacts {
  /** On site right now (`isOnSiteNow`). */
  onSite?: boolean
  /** A departure is recorded (`outAt(row) !== null`). */
  hasOut?: boolean
  /** The leave subtype is context, not an excuse, on a worked day off. */
  leaveLabel?: string | null
  reasonCode?: string | null
  /** An active human correction overlays the day; the label says so in words. */
  corrected?: boolean
  holiday?: string | null
}

/** Leave subtype in the reader's language, or null when no translation exists. */
export function leaveSubtypeLabel(t: TFunction, leaveLabel: string): string | null {
  // Isolated: an English course name inside an Arabic label, or the reverse.
  const course = trainingLabel(leaveLabel)
  if (course?.name) return `${leaveSubtypeLabel(t, course.type)} · \u2068${course.name}\u2069`
  if (course) leaveLabel = course.type
  // Legacy requests can store the bare word (e.g. "Sick" rather than "Sick Leave").
  const name = leaveLabel.trim().toLowerCase().replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
  return t([`leaves.type.${name}`, `leaves.type.${name} Leave`], { defaultValue: '' }) || null
}

export function attendanceStatusLabel(t: TFunction, state: RowState, facts: StatusLabelFacts = {}): string {
  const verdict = verdictLabel(t, state, facts)
  const subtype = facts.reasonCode === 'PUNCH_ON_DAY_OFF' && facts.leaveLabel
    ? leaveSubtypeLabel(t, facts.leaveLabel) : null
  const worked = subtype ? `${verdict} · ${subtype}` : verdict
  const status = facts.corrected ? `${worked} · ${t('attendance.state.corrected')}` : worked
  return facts.holiday ? `${status} · ${facts.holiday}` : status
}

function verdictLabel(t: TFunction, state: RowState, facts: StatusLabelFacts): string {
  switch (state) {
    case 'national_service':
      return t('attendance.state.national_service')
    case 'leave': {
      const label = facts.leaveLabel?.trim()
      if (!label || label === 'National Service') return t('attendance.state.leave')
      if (label === 'Others') return t('attendance.state.leaveOther')
      const subtype = leaveSubtypeLabel(t, label)
      // A course names itself; "on leave" would be wrong for it.
      if (subtype && isTrainingLabel(label)) return subtype
      return subtype ? t('attendance.state.leaveWith', { subtype }) : t('attendance.state.leave')
    }
    case 'verified': {
      const present = t('attendance.state.verified')
      if (facts.onSite) return `${present} · ${t('attendance.state.onSite')}`
      return facts.hasOut ? `${present} · ${t('attendance.state.left')}` : present
    }
    case 'late':
      return t('attendance.state.late')
    case 'unpaired':
      return t('attendance.state.unpaired')
    case 'absent':
      return t('attendance.state.absent')
    case 'pending':
      return t('attendance.state.pending')
  }
}
