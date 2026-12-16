/**
 * Feedback inbox helpers shared by the page, the detail pane and the bell row:
 * query keys under FEEDBACK_INBOX_KEY (so the `feedback_inbox` count diff in
 * useNotificationStream refreshes all of them), date labels with Western
 * digits in both languages, status tones, and the client copies of the
 * server's link rules (`core/feedback.is_in_app_path`, `FeedbackBriefCreate`).
 */
import type { VariantProps } from 'class-variance-authority'
import type { TFunction } from 'i18next'

import { ApiError, apiErrorMessage } from '@/lib/api'
import i18n from '@/lib/i18n'
import type { badgeVariants } from '@/components/ui/badge-variants'
import {
  FEEDBACK_INBOX_KEY,
  feedbackDateLocale,
  formatFeedbackTime,
  type OWNER_CLOSURE_REASONS,
  type ClosureReason,
  type FeedbackPriority,
  type FeedbackQueue,
  type FeedbackStatus,
} from '@/lib/feedback'

export const INBOX_LIST_KEY = [...FEEDBACK_INBOX_KEY, 'list'] as const
export const inboxDetailKey = (id: number) => [...FEEDBACK_INBOX_KEY, 'detail', id] as const

export const PATH_MAX = 300
export const INBOX_PAGE_SIZE = 25
export const INBOX_QUEUES = ['new', 'awaiting_response', 'overdue', 'resolved'] as const satisfies readonly FeedbackQueue[]
export const OVERDUE_MS = 24 * 60 * 60 * 1000
export const SAVED_REPLIES_KEY = [...FEEDBACK_INBOX_KEY, 'saved-replies'] as const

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

export const PRIORITY_TONE: Record<FeedbackPriority, BadgeTone> = {
  normal: 'outline',
  high: 'warning',
  urgent: 'danger',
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
  return apiErrorMessage(err, (code) => {
    const queueKey = `feedback.queue.errors.${code}`
    return i18n.exists(queueKey) ? queueKey : `feedback.inbox.errors.${code}`
  })
}

export function isInboxAccessError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)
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

export function formatElapsed(milliseconds: number, language: string): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000))
  const unit = minutes >= 1440 ? 'day' : minutes >= 60 ? 'hour' : 'minute'
  const value = Math.floor(minutes / (unit === 'day' ? 1440 : unit === 'hour' ? 60 : 1))
  return new Intl.NumberFormat(localeOf(language), { style: 'unit', unit, unitDisplay: 'short' }).format(value)
}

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

/** Accept an exact issue permalink, not a GitHub page, pull request, or deep link. */
export function githubIssueNumber(value: string): number | null {
  if (value.length > PATH_MAX) return null
  const match = /^https:\/\/github\.com\/janooh37-hue\/sentinel\/issues\/([1-9][0-9]*)$/.exec(value)
  if (!match || match[0] !== value) return null
  const number = Number(match[1])
  return Number.isSafeInteger(number) ? number : null
}
