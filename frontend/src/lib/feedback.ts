/**
 * App feedback: the shared contract for the Feedback form, My feedback and the
 * Feedback inbox. Plan: mockups/plan/in-app-feedback.md; vocabulary: CONTEXT.md
 * "App feedback". Labels: `feedback.kind.*`, `feedback.status.*` and
 * `feedback.closure.*` in the locales.
 */
import { request } from '@/lib/api'
import type { components } from '@/lib/api.types'

type Schemas = components['schemas']
export type FeedbackCreate = Schemas['FeedbackCreate']
export type FeedbackMineItem = Schemas['FeedbackMineItem']
export type FeedbackMineDetail = Schemas['FeedbackMineDetail']
export type FeedbackMineEvent = Schemas['FeedbackMineEvent']
export type FeedbackOwnerMessageCreate = Schemas['FeedbackOwnerMessageCreate']
export type FeedbackStatusChange = Schemas['FeedbackStatusChange']
export type FeedbackBriefCreate = Schemas['FeedbackBriefCreate']
export type FeedbackInboxItem = Schemas['FeedbackInboxItem']
export type FeedbackInboxPage = Schemas['FeedbackInboxPage']
export type FeedbackInboxDetail = Schemas['FeedbackInboxDetail']
export type FeedbackInboxEvent = Schemas['FeedbackInboxEvent']
export type FeedbackContext = Schemas['FeedbackContextRead']
export type FeedbackRelated = Schemas['FeedbackRelatedRead']
export type FeedbackBrief = Schemas['FeedbackBriefRead']
export type FeedbackKind = FeedbackCreate['kind']
export type FeedbackStatus = FeedbackMineItem['status']
export type ClosureReason = NonNullable<FeedbackMineItem['closure_reason']>

/** Opens the Feedback inbox; without it no inbox surface renders. */
export const FEEDBACK_MANAGE_CAP = 'feedback.manage'

export const FEEDBACK_KINDS = ['problem', 'improvement', 'help_question'] as const satisfies readonly FeedbackKind[]
export const FEEDBACK_STATUSES = [
  'received',
  'waiting_for_reply',
  'planned',
  'awaiting_rollout',
  'resolved',
  'closed',
] as const satisfies readonly FeedbackStatus[]
export const CLOSURE_REASONS = [
  'already_available',
  'not_planned',
  'not_about_the_app',
  'withdrawn',
] as const satisfies readonly ClosureReason[]
/** The owner closes with these; `withdrawn` is the Submitter's alone. */
export const OWNER_CLOSURE_REASONS = [
  'already_available',
  'not_planned',
  'not_about_the_app',
] as const satisfies readonly ClosureReason[]

export const SUMMARY_MAX = 120
export const BODY_MAX = 4000
export const ERROR_MESSAGE_MAX = 500

/** Query keys; the bell counts refetch these when `feedback_mine` / `feedback_inbox` change. */
export const FEEDBACK_MINE_KEY = ['feedback', 'mine'] as const
export const FEEDBACK_INBOX_KEY = ['feedback', 'inbox'] as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The route the Submitter was on, with nothing that identifies a record:
 * the query string and hash are dropped and every UUID segment or segment
 * holding a digit outside a percent-escape (`/books/42`, `/employees/G1001`)
 * becomes `:id`. The server applies the same rule (`core/feedback.route_pattern`).
 */
export function routePattern(pathname: string): string {
  const bare = pathname.split('#', 1)[0].split('?', 1)[0]
  return bare
    .split('/')
    .map((segment) => (UUID.test(segment) || /\d/.test(segment.replace(/%[0-9a-f]{2}/gi, '')) ? ':id' : segment))
    .join('/')
}

export interface FeedbackInboxFilters {
  status?: FeedbackStatus
  kind?: FeedbackKind
  unread?: boolean
  /** Summary or description text, or a ref such as `FB-0042`. */
  q?: string
  route_pattern?: string
  limit?: number
  offset?: number
}

function inboxQuery(filters: FeedbackInboxFilters): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== '') query.set(key, String(value))
  }
  return query.size > 0 ? `?${query.toString()}` : ''
}

export const feedbackApi = {
  // Submitter: own submissions only; any other id answers 404.
  create: (body: FeedbackCreate) => request<FeedbackMineDetail>('POST', '/feedback', body),
  listMine: () => request<FeedbackMineItem[]>('GET', '/feedback/mine'),
  /** Opening it marks it seen. */
  getMine: (id: number) => request<FeedbackMineDetail>('GET', `/feedback/mine/${id}`),
  replyMine: (id: number, body: string) =>
    request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/messages`, { body }),
  withdrawMine: (id: number) => request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/withdraw`),
  reopenMine: (id: number, body: string) =>
    request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/reopen`, { body }),

  // Feedback inbox (FEEDBACK_MANAGE_CAP).
  listInbox: (filters: FeedbackInboxFilters = {}) =>
    request<FeedbackInboxPage>('GET', `/feedback/inbox${inboxQuery(filters)}`),
  /** Opening it marks it owner-seen. */
  getInbox: (id: number) => request<FeedbackInboxDetail>('GET', `/feedback/inbox/${id}`),
  postInboxMessage: (id: number, body: FeedbackOwnerMessageCreate) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/messages`, body),
  setInboxStatus: (id: number, body: FeedbackStatusChange) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/status`, body),
  linkRelated: (id: number, otherId: number) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/related`, { other_id: otherId }),
  unlinkRelated: (id: number, otherId: number) =>
    request<FeedbackInboxDetail>('DELETE', `/feedback/inbox/${id}/related/${otherId}`),
  addBrief: (id: number, body: FeedbackBriefCreate) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/briefs`, body),
  removeBrief: (id: number, briefId: number) =>
    request<FeedbackInboxDetail>('DELETE', `/feedback/inbox/${id}/briefs/${briefId}`),
}

/** Date locale for every App feedback surface: day-first English, Western digits in Arabic. */
export function feedbackDateLocale(language: string): string {
  return language.startsWith('ar') ? 'ar-u-nu-latn' : 'en-GB'
}

/** Full timestamp used by both My feedback and the Feedback inbox. */
export function formatFeedbackTime(iso: string, language: string): string {
  return new Intl.DateTimeFormat(feedbackDateLocale(language), { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  )
}
