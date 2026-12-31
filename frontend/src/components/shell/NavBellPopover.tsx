/**
 * NavBellPopover — wraps `NavBell` in a popover that shows the most recent
 * unread incoming ledger entries (TAMM-style mail preview).
 *
 * Email previews and decision details fetch on open. Fleet has no counts/stream
 * access, so its decision feed and My feedback supply its closed badge.
 * Inmate reporters have no bell.
 *
 * There is no shadcn `Popover` primitive in this project; the panel is hand-
 * rolled with the same outside-click / Escape handling used by `AccountMenu`.
 */

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowRight, CalendarClock, Check, ClipboardCheck, FileInput, Flag, Inbox, MessageSquare, MessageSquareDot, Paperclip, Printer, ScanLine, ShieldCheck, Smartphone, Stamp, Undo2, X } from 'lucide-react'
import { toast } from '@/lib/toast'

import { bookPostNoticesKey, notificationCountsOptions } from '@/hooks/useNotificationStream'
import { api, apiErrorMessage, type ApprovalSummaryResponse, type InmateAwaitingMonth, type NotificationCounts } from '@/lib/api'
import { authUsersQuery } from '@/lib/accessQueries'
import { useAuth } from '@/lib/authContext'
import { FEEDBACK_MANAGE_CAP, FEEDBACK_MINE_KEY } from '@/lib/feedback'
import { BOOKS_LEDGER_CAP, EMAIL_CAP, RECORDS_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import { hasServiceRecordsCap, isQuickActionAllowed } from '@/lib/dashboardLayout'
import { useDecisionNotices } from '@/lib/useDecisionNotices'
import { ledgerUnreadCountKey, useLedgerUnreadCount } from '@/lib/useLedgerUnreadCount'
import { pickEmployeeName } from '@/lib/employeeName'
import { approvalQueueUrl, approvalRecordUrl, defaultApprovalContext } from '@/lib/approvals'
import { isApprovalsSignalAvailable } from './navCustomization'
import { useIdentity } from '@/lib/useIdentity'
import { useAwaitingReturnCount } from '@/pages/leaves/useAwaitingReturnCount'
import { useFlagCount } from '@/pages/ledger/outlook/useFlagCount'
import { useScanBack } from '@/pages/scanBack/useScanBack'
import { useScanInboxCount } from '@/pages/scanInbox/useScanInboxCount'
import { useInboxSummary } from '@/pages/books/useInboxCount'
import { useFeedbackInboxUnread, useFeedbackMineUnread } from '@/pages/feedbackInbox/useFeedbackCounts'
import {
  formatRegisterMonth,
  inmateRegisterHref,
  newestAwaitingMonth,
} from '@/pages/application/statistics/registerModel'
import { useInmateAwaitingClose } from '@/pages/application/statistics/useInmateRegister'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { EmptyState } from '@/components/ui/empty-state'
import { NavBell } from './NavBell'
import { headerPopoverStyle } from './headerPopover'
import { usePopoverFocus } from './usePopoverFocus'
import { useBellDismissals } from './useBellDismissals'

function initialsOf(name: string | null | undefined, fallback: string): string {
  const source = (name ?? '').trim() || fallback
  if (!source) return '·'
  const parts = source.split(/[\s._-]+/).filter(Boolean)
  if (parts.length === 0) return source[0]?.toUpperCase() ?? '·'
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase()
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase()
}

function shortDateLabel(iso: string, locale: string): string {
  // Mail-app stamp: time if today, "dd MMM" if older, in the selected UI
  // language (not the browser default).
  try {
    const d = new Date(iso)
    const now = new Date()
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    ) {
      return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', numberingSystem: 'latn' })
    }
    return d.toLocaleDateString(locale, { day: '2-digit', month: 'short', numberingSystem: 'latn' })
  } catch {
    return iso.slice(0, 10)
  }
}

interface NavBellPopoverProps {
  /** Rendered by the phone bar (MobileTopBar): the panel hangs from that header, not from this trigger. */
  phone?: boolean
}

export function NavBellPopover({ phone = false }: NavBellPopoverProps): React.JSX.Element | null {
  const { user } = useAuth()
  const role = scopedRoleOf(user)
  if (role === 'inmate_reporter') return null
  return role === 'fleet_reporter'
    ? <NavBellContent phone={phone} />
    : <DefaultNavBellPopover phone={phone} />
}

interface BellSignals {
  canViewBooks: boolean
  canUseBooksLedger: boolean
  canEditBooks: boolean
  canViewLeaves: boolean
  canViewLedger: boolean
  canScanDocuments: boolean
  feeds: { isLoading: boolean; isError: boolean; refetch: () => void }[]
  pendingRequests: number
  violationMonths: InmateAwaitingMonth[] | undefined
  awaitingViolationMonths: number
  expiryUrgent: number
  expired: number
  awaitingReturn: number
  scanInbox: number
  followUps: number
  scanBackCount: number
  inboxUnread: number
  feedbackInbox: number
  approvalSummary: ApprovalSummaryResponse | undefined
  awaitingApproval: number
  approvalsAvailable: boolean
}

function DefaultNavBellPopover({ phone }: { phone: boolean }): React.JSX.Element {
  return <NavBellContent phone={phone} signals={useDefaultBellSignals()} />
}

/** Closed scoped-role routes are mounted only in the unrestricted bell. */
function useDefaultBellSignals(): BellSignals {
  const { isAdmin } = useIdentity()
  const { has } = useCapabilities()
  const canViewBooks = has(RECORDS_CAP)
  const canUseBooksLedger = has(BOOKS_LEDGER_CAP)
  const canEditBooks = has('books.edit')
  const canViewExpiry = has('expiry.view')
  const canViewLeaves = has('leaves.view')
  const canViewLedger = has(EMAIL_CAP)
  const canScanDocuments = has('documents.scan')

  // Admins also see pending access requests here (the "missing notification").
  const pendingQuery = useQuery({
    ...authUsersQuery,
    enabled: isAdmin,
    staleTime: 30_000,
    refetchInterval: 5 * 60_000, // not covered by the SSE counts
  })
  const pendingRequests = isAdmin
    ? (pendingQuery.data ?? []).filter((u) => u.status === 'pending').length
    : 0

  const canOpenRegister = isQuickActionAllowed('Inmate Conduct Violations', has) &&
    hasServiceRecordsCap('Inmate Conduct Violations', has)
  const violationMonthsQuery = useInmateAwaitingClose(canOpenRegister)
  const register = canOpenRegister ? violationMonthsQuery.data : undefined
  const awaitingViolationMonths = register?.count ?? 0

  const expiryQuery = useQuery({
    queryKey: ['expiry', 'summary'],
    queryFn: api.getExpirySummary,
    enabled: canViewExpiry,
    staleTime: 60_000,
    refetchInterval: 15 * 60_000, // expiry moves daily
  })
  const expiryUrgent = canViewExpiry ? (expiryQuery.data?.urgent ?? 0) : 0

  const feedbackInbox = useFeedbackInboxUnread(has(FEEDBACK_MANAGE_CAP))
  const returns = useAwaitingReturnCount(canViewLeaves)
  const scans = useScanInboxCount(canScanDocuments)
  const flags = useFlagCount(canViewLedger)
  const scanBack = useScanBack('mine', canViewBooks && canEditBooks)
  const scanBackCount = scanBack.count
  const inbox = useInboxSummary(canUseBooksLedger)
  const awaitingReturn = canViewLeaves ? returns.data?.count ?? 0 : 0
  const scanInbox = canScanDocuments ? scans.data?.total ?? 0 : 0
  const followUps = canViewLedger ? flags.data?.count ?? 0 : 0
  const inboxUnread = canUseBooksLedger ? inbox.data?.unread ?? 0 : 0

  // #31 — assignment-aware approvals summary. Never gated behind
  // books.approve: a review-only user's late feedback is just as actionable
  // as a signer's pending decision. Badge/count is `actionable_count`, not
  // signed-history or sent-waiting counts.
  const approvalSummaryQuery = useApprovalSummary()
  const approvalSummary = approvalSummaryQuery.data
  const awaitingApproval = approvalSummary?.actionable_count ?? 0
  const approvalsAvailable = isApprovalsSignalAvailable(approvalSummary)
  return {
    // A disabled query can still have a cached error. Never retry it or
    // disclose that feed after the user's permissions have changed.
    feeds: [
      approvalSummaryQuery,
      ...(canOpenRegister ? [violationMonthsQuery] : []),
      ...(canUseBooksLedger ? [inbox] : []),
      ...(scanBack.enabled ? [scanBack] : []),
      ...(canViewLedger ? [flags] : []),
      ...(isAdmin ? [pendingQuery] : []),
      ...(canViewLeaves ? [returns] : []),
      ...(canScanDocuments ? [scans] : []),
      ...(canViewExpiry ? [expiryQuery] : []),
    ],
    canViewBooks, canUseBooksLedger, canEditBooks, canViewLeaves, canViewLedger, canScanDocuments,
    pendingRequests, violationMonths: register?.months, awaitingViolationMonths,
    expiryUrgent, expired: canViewExpiry ? expiryQuery.data?.expired ?? 0 : 0,
    awaitingReturn, scanInbox, followUps, scanBackCount, inboxUnread,
    feedbackInbox, approvalSummary, awaitingApproval, approvalsAvailable,
  }
}

const selectBellCounts = (counts: NotificationCounts) => ({
  decisions: counts.decisions,
  bookPost: counts.book_post ?? 0,
  phones: counts.portal_phones ?? 0,
})

function NavBellContent({ phone, signals }: { phone: boolean; signals?: BellSignals }): React.JSX.Element {
  const place = headerPopoverStyle(phone)
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const decisionsOnly = signals === undefined
  const {
    canViewBooks = false, canUseBooksLedger = false, canEditBooks = false, canViewLeaves = false,
    canViewLedger = false, canScanDocuments = false,
    violationMonths, approvalSummary, approvalsAvailable = false,
  } = signals ?? {}
  const { user } = useAuth()
  const mine = useFeedbackMineUnread(user)
  const recentQuery = useQuery({
    queryKey: ['ledger', 'unread-recent'],
    queryFn: () => api.getLedgerUnreadRecent(5),
    enabled: open && canViewLedger,
    // Freshness comes from useNotificationStream's `emails` count diff.
    staleTime: 15_000,
  })
  const countsQuery = useQuery({
    ...notificationCountsOptions,
    enabled: false, // Observe the shell's SSE/poll cache without starting a request.
    select: selectBellCounts,
  })
  const feedbackReady = decisionsOnly
    ? qc.getQueryData(FEEDBACK_MINE_KEY) !== undefined
    : countsQuery.isSuccess
  const phones = signals ? countsQuery.data?.phones ?? 0 : 0
  const mail = canViewLedger ? recentQuery.data : undefined
  const { visible, cleared, clear, restore } = useBellDismissals(user?.id, {
    access: String(signals?.pendingRequests),
    register: JSON.stringify(violationMonths?.map(month => [month.year, month.month]) ?? []),
    expiry: `${signals?.expiryUrgent}:${signals?.expired}`,
    returns: String(signals?.awaitingReturn),
    scans: String(signals?.scanInbox),
    flags: String(signals?.followUps),
    scanBack: String(signals?.scanBackCount),
    inbox: String(signals?.inboxUnread),
    feedback: String(signals?.feedbackInbox),
    mine: String(mine),
    phones: String(phones),
    approvals: `${signals?.awaitingApproval}:${approvalSummary?.signature?.oldest?.book_id}:${approvalSummary?.review?.oldest?.book_id}`,
  }, !signals?.feeds.some(feed => feed.isLoading || feed.isError), feedbackReady)
  // The stream only carries unfiltered totals. Once cleared, the filtered
  // decision count must stay live while the panel is closed, too.
  const after = cleared?.decisionsAfter
  const allDecisions = useDecisionNotices(open || (decisionsOnly && !after))
  const arrivals = useDecisionNotices(!!after, after)
  const decisionsQuery = after ? arrivals : allDecisions
  const decisions = decisionsQuery.data?.items ?? []
  const decisionTotal = decisionsQuery.data?.total ?? 0
  const decisionBadgeCount = after || decisionsOnly || decisionsQuery.dataUpdatedAt > countsQuery.dataUpdatedAt
    ? decisionTotal
    : countsQuery.data?.decisions ?? decisionTotal
  const postAfterId = cleared?.postAfterId
  const postNoticesQuery = useQuery({
    queryKey: [...bookPostNoticesKey, postAfterId],
    queryFn: () => api.getBookPostNotices(postAfterId),
    enabled: canUseBooksLedger && (open || postAfterId !== undefined),
    refetchInterval: 15_000,
  })
  const afterId = cleared?.mailAfterId
  // Keep the lock-screen digest's shared inbox count live, never filtered.
  const inboxCount = useLedgerUnreadCount(canViewLedger)
  const arrivalCount = useLedgerUnreadCount(canViewLedger && afterId !== undefined, afterId)
  const unreadCount = afterId === undefined ? inboxCount : arrivalCount
  const feeds = open ? [
    ...(signals?.feeds ?? []),
    ...(canViewLedger ? [recentQuery, unreadCount] : []),
    ...(canUseBooksLedger ? [postNoticesQuery] : []),
    allDecisions,
    ...(after ? [arrivals] : []),
  ] : []
  const failed = feeds.filter(feed => feed.isError)
  const pendingRequests = visible('access', signals?.pendingRequests)
  const awaitingViolationMonths = visible('register', signals?.awaitingViolationMonths)
  const expiryUrgent = visible('expiry', signals?.expiryUrgent)
  const awaitingReturn = visible('returns', signals?.awaitingReturn)
  const scanInbox = visible('scans', signals?.scanInbox)
  const followUps = visible('flags', signals?.followUps)
  const scanBackCount = visible('scanBack', signals?.scanBackCount)
  const inboxUnread = visible('inbox', signals?.inboxUnread)
  const feedbackInbox = visible('feedback', signals?.feedbackInbox)
  const feedbackMine = visible('mine', mine)
  const waitingPhones = visible('phones', phones)
  const awaitingApproval = visible('approvals', signals?.awaitingApproval)
  const moreDecisions = Math.max(0, decisionTotal - decisions.length)
  const postNotices = canUseBooksLedger ? postNoticesQuery.data?.items ?? [] : []
  const postTotal = canUseBooksLedger ? postNoticesQuery.data?.total ?? 0 : 0
  const postBadgeCount = !canUseBooksLedger || postAfterId !== undefined || postNoticesQuery.dataUpdatedAt > countsQuery.dataUpdatedAt
    ? postTotal
    : countsQuery.data?.bookPost ?? postTotal
  const morePostNotices = Math.max(0, postTotal - postNotices.length)

  const openDecision = (item: (typeof decisions)[number]): void => {
    setOpen(false)
    navigate(approvalRecordUrl(item.book_id, item.version_id, {
      tab: 'sent', status: 'all', sort: 'newest', page: 1,
    }))
    api
      .markBookSeen(item.book_id)
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['notifications', 'decisions'] })
        if (!decisionsOnly) void qc.invalidateQueries({ queryKey: notificationCountsOptions.queryKey })
        void qc.invalidateQueries({ queryKey: ['books', 'approval-log'] })
      })
      .catch((err: unknown) => toast.error(apiErrorMessage(err)))
  }

  const openPostNotice = (id: number, url: string): void => {
    setOpen(false)
    navigate(url)
    api.markBookPostNoticesSeen([id])
      .then(() => {
        void qc.invalidateQueries({ queryKey: bookPostNoticesKey })
        void qc.invalidateQueries({ queryKey: notificationCountsOptions.queryKey })
      })
      .catch((err: unknown) => toast.error(apiErrorMessage(err)))
  }

  const markAllMutation = useMutation({
    mutationFn: () => Promise.all([
      ...(canViewLedger ? [api.markAllLedgerRead()] : []),
      ...(canUseBooksLedger ? [api.markBookPostNoticesSeen([])] : []),
      api.markDecisionsSeen(),
    ]),
    onSuccess: () => {
      if (canViewLedger) {
        void qc.invalidateQueries({ queryKey: ['ledger'] })
        void qc.invalidateQueries({ queryKey: ledgerUnreadCountKey })
      }
      if (canUseBooksLedger) void qc.invalidateQueries({ queryKey: bookPostNoticesKey })
      void qc.invalidateQueries({ queryKey: ['notifications', 'decisions'] })
      if (!decisionsOnly) void qc.invalidateQueries({ queryKey: notificationCountsOptions.queryKey })
      void qc.invalidateQueries({ queryKey: ['books', 'approval-log'] })
    },
    onError: (err) =>
      toast.error(apiErrorMessage(err)),
  })

  // Outside-click / Escape — mirrors AccountMenu.
  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent): void {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    function onKey(e: KeyboardEvent): void {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  // Focus into the dialog on open, back to the bell on close.
  usePopoverFocus(open, rootRef, panelRef)

  const newestViolationMonth = open && violationMonths ? newestAwaitingMonth(violationMonths) : null
  const rawUnread = mail?.total_unread ?? 0
  // The server counts *all* arrivals after Clear, even if dismissed messages
  // were read while the popover was closed and the five-row preview was idle.
  const items = afterId === undefined ? mail?.items ?? [] : mail?.items.filter(item => item.id > afterId) ?? []
  const totalUnread = canViewLedger ? unreadCount.data?.count ?? items.length : 0
  const previewUnread = afterId === undefined ? rawUnread : Math.max(items.length, totalUnread)
  const moreCount = Math.max(0, previewUnread - items.length)
  const reminders = pendingRequests + expiryUrgent + awaitingReturn + scanInbox + awaitingApproval +
    followUps + scanBackCount + awaitingViolationMonths + inboxUnread + feedbackInbox + feedbackMine + waitingPhones
  const hasNothing = previewUnread + decisionTotal + postTotal + reminders === 0
  const hasHidden = cleared && (
    (canUseBooksLedger && postNoticesQuery.data?.has_earlier) ||
    rawUnread > previewUnread || (after && (allDecisions.data?.total ?? 0) > decisionTotal) ||
    mine > feedbackMine ||
    (signals && (
      signals.pendingRequests + signals.expiryUrgent + signals.awaitingReturn + signals.scanInbox +
      signals.awaitingApproval + signals.followUps + signals.scanBackCount + signals.awaitingViolationMonths +
      signals.inboxUnread + signals.feedbackInbox + mine + phones > reminders
    ))
  )

  return (
    <div ref={rootRef} className={place.root}>
      <NavBell
        count={totalUnread + decisionBadgeCount + postBadgeCount + reminders}
        onClick={() => setOpen((v) => !v)}
        expanded={open}
        className={phone ? 'text-foreground' : undefined}
      />

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          data-state="open"
          tabIndex={-1}
          aria-label={t('appBar.notifications', { defaultValue: 'Notifications' })}
          className={`@container anim-pop-in anim-pop-in-end ${place.panel} ${place.bellWidth} rounded-2xl border border-hairline bg-surface shadow-xl focus-visible:outline-none`}
        >
          {/* Header */}
          <div className="flex flex-wrap items-center justify-between gap-x-3 border-b border-hairline px-4 py-3 pointer-coarse:py-1">
            <h3 className="min-w-0 text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
              {t('appBar.notifications', { defaultValue: 'Notifications' })}
            </h3>
            <div className="flex flex-wrap items-center gap-x-3">
              {!decisionsQuery.isError && !(canViewLedger && recentQuery.isError) &&
                !(canUseBooksLedger && postNoticesQuery.isError) && (previewUnread > 0 || decisionTotal > 0 || postTotal > 0) && (
                <button
                  type="button"
                  onClick={() => markAllMutation.mutate()}
                  disabled={markAllMutation.isPending}
                  className="text-xs font-medium text-primary hover:underline disabled:opacity-60 pointer-coarse:min-h-[44px]"
                >
                  {t('appBar.markAllRead')}
                </button>
              )}
              {!hasNothing && (
                <button
                  type="button"
                  disabled={markAllMutation.isPending || failed.length > 0 || feeds.some(feed => feed.isLoading)}
                  className="text-xs font-semibold text-primary hover:underline disabled:opacity-60 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
                  onClick={() => {
                    panelRef.current?.focus({ preventScroll: true })
                    clear(mail?.items[0]?.id, decisions[0]?.decided_at, postNotices[0]?.id)
                  }}
                >
                  {t('appBar.clearAll')}
                </button>
              )}
            </div>
          </div>

          {failed.length > 0 && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 bg-warning-soft px-4 py-2 text-sm text-warning">
              {t('nav.bell.partial')}
              <button type="button" className="min-h-8 font-semibold underline underline-offset-2 pointer-coarse:min-h-[44px]"
                onClick={() => {
                  panelRef.current?.focus({ preventScroll: true })
                  failed.forEach(feed => void feed.refetch())
                }}>
                {t('common.retry')}
              </button>
            </div>
          )}

          {/* Pending access requests (admin only) — the "missing notification" */}
          {pendingRequests > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/access-requests')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-accent-soft text-accent">
                <AvatarFallback className="bg-transparent">
                  <ShieldCheck className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.7em] font-semibold uppercase tracking-wider text-accent [overflow-wrap:anywhere]">
                  {t('access.bell.requestPrefix')}
                </span>
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('access.settingsCard.pending', { count: pendingRequests })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* An employee is locked out until the office approves the phone — portal.manage only */}
          {waitingPhones > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/employee-requests')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-warning-soft text-warning">
                <AvatarFallback className="bg-transparent">
                  <Smartphone className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.phonesTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.phones', { count: waitingPhones })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Feedback inbox — feedback.manage only */}
          {feedbackInbox > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/feedback-inbox')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-primary-soft text-primary">
                <AvatarFallback className="bg-transparent">
                  <MessageSquareDot className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('feedback.bell.inboxTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('feedback.bell.inboxCount', { count: feedbackInbox })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Ended inmate-violation months awaiting the current user's action */}
          {awaitingViolationMonths > 0 && newestViolationMonth && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate(inmateRegisterHref(newestViolationMonth.year, newestViolationMonth.month))
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-warning-soft text-warning">
                <AvatarFallback className="bg-transparent">
                  <CalendarClock className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {formatRegisterMonth(
                    newestViolationMonth.year,
                    newestViolationMonth.month,
                    i18n.language,
                  )}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t(`inmateStats.workflow.${newestViolationMonth.stage}`)}
                </span>
              </div>
              <span
                dir="ltr"
                className="rounded-full bg-warning/15 px-2 py-0.5 font-mono text-[0.7em] font-semibold text-warning"
              >
                {awaitingViolationMonths}
              </span>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Records sent to me (direct send), unread */}
          {canUseBooksLedger && inboxUnread > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/ledger?tab=books&box=inbox')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-primary-soft text-primary">
                <AvatarFallback className="bg-transparent">
                  <FileInput className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('books.inbox.sentToMe')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('books.inbox.unread', { count: inboxUnread })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Awaiting MY approval — #31, assignment-aware (sent access or any
              received kind), never merely books.approve */}
          {approvalsAvailable && awaitingApproval > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                const context = approvalSummary ? defaultApprovalContext(approvalSummary) : null
                navigate(context ? approvalQueueUrl(context) : '/books/approvals')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-primary-soft text-primary">
                <AvatarFallback className="bg-transparent">
                  <Stamp className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.awaitingApprovalTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.awaitingApproval', { count: awaitingApproval })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {decisions.length > 0 && (
            <ul>
              {decisions.map((item) => {
                const Icon = item.verdict === 'approved' ? Check : item.verdict === 'returned' ? Undo2 : X
                const tone = item.verdict === 'approved'
                  ? 'bg-success-soft text-success'
                  : item.verdict === 'returned'
                    ? 'bg-warning-soft text-warning'
                    : 'bg-accent-soft text-accent'
                const verdictKey = item.verdict === 'approved' && item.is_report
                  ? 'books.approval.stateReviewed'
                  : `books.approval.state${item.verdict[0].toUpperCase()}${item.verdict.slice(1)}`
                const decider = pickEmployeeName({
                  name_en: item.decider_name ?? '', name_ar: item.decider_name_ar,
                }, i18n.language)
                return (
                  <li key={`${item.book_id}:${item.version_id}`} className="border-b border-hairline">
                    <button
                      type="button"
                      onClick={() => openDecision(item)}
                      className="flex w-full items-start gap-3 px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                    >
                      <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${tone}`}>
                        <Icon className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                        <span className="truncate text-[0.9em] font-semibold text-foreground">
                          {t(verdictKey)} · <bdi dir="ltr">{item.ref_number}</bdi>
                        </span>
                        {item.subject && (
                          <span className="mt-0.5 truncate text-xs text-foreground" dir="auto">{item.subject}</span>
                        )}
                        <span className="mt-0.5 flex min-w-0 items-center justify-between gap-2 @max-[13rem]:flex-wrap">
                          <span className="min-w-0 truncate text-xs text-muted-foreground">
                            {t('nav.bell.decisionBy')} <bdi dir="auto">{decider || t('nav.bell.decisionManager')}</bdi>
                          </span>
                          <span className="shrink-0 font-mono text-[0.7em] text-muted-foreground">
                            {shortDateLabel(item.decided_at, i18n.language)}
                          </span>
                        </span>
                        {item.verdict !== 'approved' && item.note && (
                          <span className="mt-0.5 truncate text-xs text-muted-foreground/80" dir="auto">{item.note}</span>
                        )}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          {moreDecisions > 0 && (
            <Link
              to={decisionsOnly ? '/books?mine=1' : '/books/approvals?tab=sent'}
              onClick={() => setOpen(false)}
              className="flex items-center gap-2 border-b border-hairline px-4 py-2.5 text-xs font-medium text-primary hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]"
            >
              {t('nav.bell.moreDecisions', { count: moreDecisions })}
              <ArrowRight className="ms-auto h-3.5 w-3.5 shrink-0 rtl:rotate-180" strokeWidth={1.8} aria-hidden />
            </Link>
          )}

          {/* My feedback — a Reply or status change on my own Feedback submissions */}
          {feedbackMine > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/feedback')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]"
            >
              <Avatar className="h-8 w-8 bg-info-soft text-info">
                <AvatarFallback className="bg-transparent">
                  <MessageSquare className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('feedback.bell.mineTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('feedback.bell.mineCount', { count: feedbackMine })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Signed copy never filed — books.view + books.edit gated */}
          {canViewBooks && canEditBooks && scanBackCount > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/scan-back')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-warning-soft text-warning">
                <AvatarFallback className="bg-transparent">
                  <Printer className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.scanBackTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.scanBack', { count: scanBackCount })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Follow-ups — the current user's flagged ledger entries */}
          {followUps > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/ledger/email', { state: { ledgerView: 'followups' } })
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-accent-soft text-accent">
                <AvatarFallback className="bg-transparent">
                  <Flag className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.followUpsTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.followUps', { count: followUps })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Expiring documents — expiry.view gated */}
          {expiryUrgent > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/expiry')
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-warning-soft text-warning">
                <AvatarFallback className="bg-transparent">
                  <CalendarClock className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('expiry.bellTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('expiry.bellCount', { count: expiryUrgent })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Awaiting return form */}
          {canViewLeaves && awaitingReturn > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                navigate('/leaves', { state: { awaitingReturn: true } })
              }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-info-soft text-info">
                <AvatarFallback className="bg-transparent">
                  <ClipboardCheck className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.awaitingReturnTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('nav.bell.awaitingReturn', { count: awaitingReturn })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Scan inbox — scanned documents awaiting confirmation or routing */}
          {canScanDocuments && scanInbox > 0 && (
            <button
              type="button"
              onClick={() => { setOpen(false); navigate('/scan-inbox') }}
              className="flex w-full items-center gap-3 border-b border-hairline px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <Avatar className="h-8 w-8 bg-info-soft text-info">
                <AvatarFallback className="bg-transparent">
                  <ScanLine className="h-4 w-4" strokeWidth={1.8} />
                </AvatarFallback>
              </Avatar>
              <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {t('scanInbox.bellTitle')}
                </span>
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {t('scanInbox.bellCount', { count: scanInbox })}
                </span>
              </div>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180 @max-[13rem]:ms-auto" strokeWidth={1.8} />
            </button>
          )}

          {/* Body */}
          {hasNothing && feeds.some(feed => feed.isLoading) ? (
            <div className="flex flex-col gap-2 px-4 py-6">
              {Array.from({ length: 3 }).map((_, i) => (
                <div
                  key={i}
                  className="flex items-center gap-3 rounded-md bg-surface-tinted px-3 py-2"
                >
                  <div className="h-8 w-8 animate-pulse rounded-full bg-border" />
                  <div className="flex flex-1 flex-col gap-1.5">
                    <div className="h-3 w-1/2 animate-pulse rounded bg-border" />
                    <div className="h-2.5 w-1/3 animate-pulse rounded bg-border" />
                  </div>
                </div>
              ))}
            </div>
          ) : hasNothing && failed.length ? null : hasNothing ? (
            <EmptyState
              icon={Inbox}
              animated={!hasHidden}
              message={t(hasHidden ? 'appBar.cleared' : 'appBar.noNotifications')}
              description={hasHidden ? t('appBar.clearedHint') : undefined}
              className="wrap-anywhere px-4 py-10"
            />
          ) : (
            // Phone bar and touch: only the panel scrolls. A second 360px scroller inside a panel that is already
            // capped to the viewport turns the lower rows and the footer link into a two-stage drag. A mouse on
            // the TopNav keeps the capped list.
            <ul className={place.list}>
              {postNotices.map((notice) => (
                <li key={`post:${notice.id}`} className="border-b border-hairline">
                  <button
                    type="button"
                    onClick={() => openPostNotice(notice.id, notice.url)}
                    className="flex w-full items-center gap-3 px-4 py-3 @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-[44px]"
                  >
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary">
                      <FileInput className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="text-[0.9em] font-semibold text-foreground [overflow-wrap:anywhere]">
                        {t(`ledger.post.notices.${notice.kind}`)}
                      </span>
                      <time dateTime={notice.created_at} className="font-mono text-[0.7em] text-muted-foreground">
                        {shortDateLabel(notice.created_at, i18n.language)}
                      </time>
                    </span>
                    <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground rtl:rotate-180" strokeWidth={1.8} aria-hidden />
                  </button>
                </li>
              ))}
              {morePostNotices > 0 && (
                <li className="border-b border-hairline px-4 py-2 text-[0.72em] text-muted-foreground">
                  {t('appBar.moreUnread', { count: morePostNotices })}
                </li>
              )}
              {items.map((item) => {
                const displayName =
                  item.counterparty_name?.trim() ||
                  item.counterparty ||
                  ''
                const initials = initialsOf(displayName, item.counterparty)
                return (
                  <li key={item.id} className="border-b border-hairline last:border-b-0">
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false)
                        navigate(`/ledger/email?mail=${item.id}`)
                      }}
                      className="flex w-full items-start gap-3 px-4 py-3 @max-[13rem]:flex-wrap @max-[13rem]:px-3 text-start transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <Avatar className="h-8 w-8 bg-primary-soft text-primary">
                        <AvatarFallback className="text-[0.72em] font-semibold">
                          {initials}
                        </AvatarFallback>
                      </Avatar>
                      <div className="flex min-w-0 flex-1 flex-col @max-[13rem]:order-last @max-[13rem]:basis-full">
                        <div className="flex items-center justify-between gap-2 @max-[13rem]:flex-wrap">
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span
                              data-message-text
                              className="truncate text-[0.9em] font-semibold text-foreground"
                              dir="auto"
                            >
                              {item.subject || displayName}
                            </span>
                            {item.attachment_count > 0 && (
                              <Paperclip
                                className="h-3 w-3 shrink-0 text-muted-foreground"
                                strokeWidth={1.8}
                                aria-label={t('appBar.hasAttachment', {
                                  defaultValue: 'Has attachment',
                                })}
                              />
                            )}
                          </div>
                          <span className="shrink-0 font-mono text-[0.7em] text-muted-foreground">
                            {shortDateLabel(item.entry_date, i18n.language)}
                          </span>
                        </div>
                        <span
                          data-message-text
                          className="mt-0.5 truncate text-xs text-muted-foreground"
                          dir="auto"
                        >
                          {displayName}
                        </span>
                        {item.preview && (
                          <span
                            data-message-text
                            className="mt-0.5 truncate text-xs text-muted-foreground/80"
                            dir="auto"
                          >
                            {item.preview}
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}

          {/* Footer */}
          <div className="flex flex-col border-t border-hairline">
            {hasHidden && (
              <button
                type="button"
                className="min-h-11 wrap-anywhere px-4 py-2 text-start text-sm font-medium text-primary hover:bg-surface-tinted"
                onClick={() => {
                  panelRef.current?.focus({ preventScroll: true })
                  restore()
                }}
              >
                {t('appBar.restore')}
              </button>
            )}
            {moreCount > 0 && (
              <div className="px-4 pb-1.5 pt-2 text-[0.72em] text-muted-foreground">
                {t('appBar.moreUnread', {
                  count: moreCount,
                  defaultValue: '+ {{count}} more unread',
                })}
              </div>
            )}
            {canViewLedger ? (
              <Link
                to="/ledger/email"
                onClick={() => setOpen(false)}
                className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm text-primary transition-colors hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none pointer-coarse:min-h-[44px]"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {t('appBar.viewAllInbox', { defaultValue: 'View all in inbox' })}
                </span>
                <ArrowRight className="h-3.5 w-3.5 shrink-0 rtl:rotate-180" strokeWidth={1.8} />
              </Link>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}
