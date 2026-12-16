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
export type FeedbackSavedReply = Schemas['FeedbackSavedReplyRead']
export type FeedbackSolution = Schemas['FeedbackSolutionRead']
export type FeedbackSolutionPublish = Schemas['FeedbackSolutionPublish']
export type FeedbackCategory = FeedbackMineItem['category']
export type FeedbackPriority = FeedbackInboxItem['priority']
export type FeedbackQueue = keyof Schemas['FeedbackOverview']
export const FEEDBACK_CATEGORIES = ['general', 'employees', 'leave', 'documents', 'vehicles', 'attendance', 'permits', 'other'] as const satisfies readonly FeedbackCategory[]
export const FEEDBACK_PRIORITIES = ['normal', 'high', 'urgent'] as const satisfies readonly FeedbackPriority[]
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
export const FEEDBACK_SOLUTIONS_KEY = ['feedback', 'solutions'] as const

/** getRandomValues also works on the office LAN without HTTPS. */
export function newFeedbackId(): string {
  if (crypto.randomUUID) return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const pages = 'employees services application friday-duty books documents scan-back leaves absences permits vehicles holdings ledger settings debug expiry duty-locations intake scan-inbox access-requests feedback-inbox messages permissions secret-clearance feedback'.split(' ')
const staticChildren: Record<string, readonly string[]> = {
  feedback: ['faq'],
  employees: ['timesheet', 'attendance', 'company-stats', 'org-tree'],
  books: ['approvals', 'word-templates'],
  vehicles: ['movements', 'fines', 'fines-report', 'accidents', 'maintenance', 'renewals', 'import', 'edit'],
  holdings: ['uniform', 'store'],
  messages: ['broadcast'],
  'holdings/store': ['items', 'deliveries', 'counts', 'disposals', 'movements'],
  'holdings/store/deliveries': ['scan'],
  'holdings/store/counts': ['new'],
  'employees/:id': ['edit', 'activity', 'attendance'],
  'employees/:id/activity': ['print'],
  'employees/:id/attendance': ['print'],
  'books/:id': ['word'],
  'documents/:id': ['signature-placement'],
  'vehicles/:id': ['fines-letter'],
  'vehicles/accidents/:id': ['letter'],
}

/** Never put an arbitrary URL segment into a public brief. Mirrors core.feedback. */
export function routePattern(pathname: string): string {
  const [page, ...children] = pathname.split(/[?#]/, 1)[0].replace(/^\/+|\/+$/g, '').split('/')
  if (!page) return '/'
  if (!pages.includes(page)) return '/:id'
  let pattern = page
  for (const child of children.slice(0, 3)) {
    pattern += `/${staticChildren[pattern]?.includes(child) ? child : ':id'}`
  }
  return `/${pattern}`
}

export interface FeedbackInboxFilters {
  category?: FeedbackCategory
  priority?: FeedbackPriority
  queue?: FeedbackQueue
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
  solutions: () => request<FeedbackSolution[]>('GET', '/feedback/solutions'),
  // Submitter: own submissions only; any other id answers 404.
  create: (body: FeedbackCreate) => request<FeedbackMineDetail>('POST', '/feedback', body),
  listMine: () => request<FeedbackMineItem[]>('GET', '/feedback/mine'),
  getMine: (id: number) => request<FeedbackMineDetail>('GET', `/feedback/mine/${id}`),
  replyMine: (id: number, body: string, requestId: string, version: number) =>
    request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/messages`, { body, request_id: requestId, version }),
  withdrawMine: (id: number, version: number) =>
    request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/withdraw`, { version }),
  reopenMine: (id: number, body: string, requestId: string, version: number) =>
    request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/reopen`, { body, request_id: requestId, version }),
  confirmMine: (id: number, version: number) =>
    request<FeedbackMineDetail>('POST', `/feedback/mine/${id}/confirm`, { version }),
  seen: (view: 'mine' | 'inbox', id: number, version: number) =>
    request<void>('POST', `/feedback/${view}/${id}/seen`, { version }),

  // Feedback inbox (FEEDBACK_MANAGE_CAP).
  publishSolution: (id: number, body: FeedbackSolutionPublish) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/solution`, body),
  unpublishSolution: (id: number, version: number) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/solution/unpublish`, { version }),
  listInbox: (filters: FeedbackInboxFilters = {}) =>
    request<FeedbackInboxPage>('GET', `/feedback/inbox${inboxQuery(filters)}`),
  getInbox: (id: number) => request<FeedbackInboxDetail>('GET', `/feedback/inbox/${id}`),
  triage: (id: number, body: Schemas['FeedbackTriage']) =>
    request<FeedbackInboxDetail>('POST', `/feedback/inbox/${id}/triage`, body),
  savedReplies: () => request<FeedbackSavedReply[]>('GET', '/feedback/saved-replies'),
  addSavedReply: (body: Schemas['FeedbackSavedReplyCreate']) =>
    request<FeedbackSavedReply>('POST', '/feedback/saved-replies', body),
  deleteSavedReply: (id: number) => request<void>('DELETE', `/feedback/saved-replies/${id}`),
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
