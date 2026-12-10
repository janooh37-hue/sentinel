/**
 * Feedback inbox helpers shared by the page, the detail pane and the bell row:
 * query keys under FEEDBACK_INBOX_KEY (so the `feedback_inbox` count diff in
 * useNotificationStream refreshes all of them), date labels with Western
 * digits in both languages, status tones, and the client copies of the
 * server's link rules (`core/feedback.is_in_app_path`, `FeedbackBriefCreate`).
 */
import type { VariantProps } from 'class-variance-authority'
import type { TFunction } from 'i18next'

import { apiErrorMessage } from '@/lib/api'
import type { badgeVariants } from '@/components/ui/badge-variants'
import {
  FEEDBACK_INBOX_KEY,
  feedbackDateLocale,
  formatFeedbackTime,
  type OWNER_CLOSURE_REASONS,
  type ClosureReason,
  type FeedbackStatus,
} from '@/lib/feedback'

export const INBOX_LIST_KEY = [...FEEDBACK_INBOX_KEY, 'list'] as const
export const INBOX_UNREAD_KEY = [...FEEDBACK_INBOX_KEY, 'unread-count'] as const
export const inboxDetailKey = (id: number) => [...FEEDBACK_INBOX_KEY, 'detail', id] as const

export const PATH_MAX = 300

export type OwnerClosureReason = (typeof OWNER_CLOSURE_REASONS)[number]
type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>['tone']>

export const STATUS_TONE: Record<FeedbackStatus, BadgeTone> = {
  received: 'info',
  waiting_for_reply: 'warning',
  planned: 'outline',
  awaiting_rollout: 'info',
  resolved: 'active',
  closed: 'neutral',
}

/** A Feedback status as the owner reads it: the shared label, except the one worded for the Submitter. */
export function inboxStatusText(t: TFunction, status: FeedbackStatus): string {
  return status === 'waiting_for_reply' ? t('feedback.inbox.statusWaitingForSubmitter') : t(`feedback.status.${status}`)
}

export function statusLabel(t: TFunction, status: FeedbackStatus, reason: ClosureReason | null): string {
  const label = inboxStatusText(t, status)
  return reason ? `${label} · ${t(`feedback.closure.${reason}`)}` : label
}

export function inboxErrorMessage(err: unknown): string {
  return apiErrorMessage(err, (code) => `feedback.inbox.errors.${code}`)
}

const localeOf = feedbackDateLocale

/** List stamp: the time if today, else day and month. */
export function formatShort(iso: string, language: string): string {
  const date = new Date(iso)
  const now = new Date()
  const today =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  return new Intl.DateTimeFormat(
    localeOf(language),
    today ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: 'short' },
  ).format(date)
}

export const formatFull = formatFeedbackTime

export function pickName(nameEn: string | null, nameAr: string | null, language: string): string | null {
  if (language.startsWith('ar') && nameAr?.trim()) return nameAr
  return nameEn?.trim() ? nameEn : null
}

/** A Reply link: an in-app path, never `//`, a backslash, whitespace or a control character. */
export function isInAppPath(value: string): boolean {
  return (
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    value.length <= PATH_MAX &&
    !/\s/.test(value) &&
    [...value].every((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f)
  )
}

export function isGithubUrl(value: string): boolean {
  return value.startsWith('https://github.com/') && value.length <= PATH_MAX && !/\s/.test(value)
}
