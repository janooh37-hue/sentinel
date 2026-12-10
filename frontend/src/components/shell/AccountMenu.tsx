/**
 * AccountMenu — top-nav corner avatar (TAMM redesign).
 *
 * Single-user model: the avatar shows the linked employee's photo (or initial
 * fallback). Clicking opens a popover with:
 *   - Photo + name + role chip + linked employee meta (G-id · email · last sync)
 *   - "Link this account to an employee" CTA when account is configured but
 *     not yet linked.
 *   - "Lock app" action
 *   - "Email settings" action (opens the Settings page)
 */

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  Inbox,
  Lock,
  LogOut,
  Mail,
  Settings as SettingsIcon,
  LinkIcon,
  ShieldCheck,
  UserRound,
  KeyRound,
} from 'lucide-react'
import { toast } from '@/lib/toast'

import { api } from '@/lib/api'
import { LockTimerControl } from '@/components/shell/LockTimerControl'
import { LockLayoutControl } from '@/components/shell/LockLayoutControl'
import { DashboardWeatherControl } from '@/components/shell/DashboardWeatherControl'
import type { SessionUser } from '@/lib/api'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { useIdentity } from '@/lib/useIdentity'
import { AUTH_KEY, useAuth } from '@/lib/authContext'
import { useCapabilities } from '@/lib/useCapabilities'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useMyRecordsCount } from '@/pages/books/useMyRecordsCount'
import { DEFAULT_IDLE_LOCK_SECONDS } from '@/lib/useLockState'
import type { LockLayout, LockTimerSeconds } from '@/lib/useLockState'
import { headerPopoverStyle } from '@/components/shell/headerPopover'
import { usePopoverFocus } from '@/components/shell/usePopoverFocus'
import { FeedbackEntry } from '@/components/feedback/FeedbackEntry'
import { useFeedbackUnread } from '@/components/feedback/useFeedbackUnread'
import { FEEDBACK_MANAGE_CAP } from '@/lib/feedback'

function initialsOf(email: string | undefined): string {
  if (!email) return '?'
  const local = email.split('@')[0]
  const parts = local.split(/[._-]+/).filter(Boolean)
  if (parts.length === 0) return email[0]?.toUpperCase() ?? '?'
  return (
    parts
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join('') || '?'
  )
}

/** Role chip — square, color-coded per the GSSG design system badge spec:
 *  Admin = accent (red, elevated privileges), Manager = info (blue),
 *  Operator = neutral. Sourced from the signed-in user's role so it renders
 *  for linked AND unlinked accounts. */
function RoleChip({
  role,
  label,
}: {
  role: SessionUser['role']
  label: string
}): React.JSX.Element {
  const cls =
    role === 'admin'
      ? 'bg-accent-soft text-accent'
      : role === 'manager'
        ? 'bg-info-soft text-info'
        : 'bg-surface-tinted text-muted-foreground'
  return (
    <span
      data-role-chip
      className={`inline-flex max-w-full items-center rounded-md px-2.5 py-[3px] [overflow-wrap:anywhere] text-[0.65em] font-semibold uppercase tracking-[0.06em] ${cls}`}
    >
      {label}
    </span>
  )
}

interface AccountMenuProps {
  onLock: () => void
  onOpenSettings?: () => void
  onSignOut?: () => void
  /** Rendered by the phone bar (MobileTopBar): the panel hangs from that header, not from this trigger. */
  phone?: boolean
}

export function AccountMenu({
  onLock,
  onOpenSettings,
  onSignOut,
  phone = false,
}: AccountMenuProps): React.JSX.Element {
  const place = headerPopoverStyle(phone)
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const { user } = useAuth()
  // "My records": the Records page's "Created by me" count, over the shared
  // ['books','facets',true] query; only fetched while the menu is open.
  const { has } = useCapabilities()
  const role = scopedRoleOf(user)
  const scoped = role !== null
  // Fleet reporters see other reporters' filed letters, so "mine" matters; inmates see only their own.
  const canViewMine = role !== 'inmate_reporter' && has('books.view')
  const { count: myRecordsCount } = useMyRecordsCount({ enabled: open && canViewMine })
  const feedbackUnread = useFeedbackUnread()
  // Scoped roles have no mailbox/email surface.
  const accountQuery = useQuery({
    queryKey: ['email-account'],
    queryFn: () => api.getEmailAccount(),
    enabled: !scoped,
    staleTime: 60_000,
  })

  const { identity, isAdmin } = useIdentity()
  // The signed-in account (email/role) is authoritative for "who is this" —
  // distinct from the shared mailbox below (`account`), which is install-wide.
  const lockTimerMutation = useMutation({
    mutationFn: (seconds: LockTimerSeconds) => api.updateLockTimer(seconds),
    // A `/auth/me` refetch already in flight (staleTime 5 min + refetch on
    // window focus) resolves with the pre-change value and would overwrite the
    // saved timer, so cancel it before painting the new value.
    onMutate: async (seconds) => {
      await queryClient.cancelQueries({ queryKey: AUTH_KEY })
      const previous = queryClient.getQueryData<SessionUser | null>(AUTH_KEY)
      if (previous) {
        queryClient.setQueryData<SessionUser>(AUTH_KEY, {
          ...previous,
          idle_lock_seconds: seconds,
        })
      }
      return { previous }
    },
    onSuccess: (nextUser) => queryClient.setQueryData(AUTH_KEY, nextUser),
    // Never let a failed save look like a dead button: restore the stored value
    // and say so in the user's language.
    onError: (_err, seconds, context) => {
      const previous = context?.previous
      if (previous) {
        queryClient.setQueryData<SessionUser | null>(AUTH_KEY, (current) =>
          current?.id === previous.id && current.idle_lock_seconds === seconds
            ? { ...current, idle_lock_seconds: previous.idle_lock_seconds }
            : current,
        )
      }
      toast.error(t('lockTimer.saveError'))
    },
  })

  const lockLayoutMutation = useMutation({
    mutationFn: (layout: LockLayout) => api.updateLockLayout(layout),
    // Same rationale as lockTimerMutation: cancel any in-flight `/auth/me`
    // refetch so it can't overwrite the just-picked layout with a stale one.
    onMutate: async (layout) => {
      await queryClient.cancelQueries({ queryKey: AUTH_KEY })
      const previous = queryClient.getQueryData<SessionUser | null>(AUTH_KEY)
      if (previous) {
        queryClient.setQueryData<SessionUser>(AUTH_KEY, {
          ...previous,
          lock_layout: layout,
        })
      }
      return { previous }
    },
    onSuccess: (nextUser) => queryClient.setQueryData(AUTH_KEY, nextUser),
    onError: (_err, layout, context) => {
      const previous = context?.previous
      if (previous) {
        queryClient.setQueryData<SessionUser | null>(AUTH_KEY, (current) =>
          current?.id === previous.id && current.lock_layout === layout
            ? { ...current, lock_layout: previous.lock_layout }
            : current,
        )
      }
      toast.error(t('lockScreen.layoutSaveError'))
    },
  })

  // Admins can review access requests from here; show the pending count.
  const usersQuery = useQuery({
    queryKey: ['auth-users'],
    queryFn: () => api.listAuthUsers(),
    enabled: isAdmin,
    staleTime: 30_000,
  })
  const pendingCount = isAdmin
    ? (usersQuery.data ?? []).filter((u) => u.status === 'pending').length
    : 0

  const account = accountQuery.data
  const initials = initialsOf(user?.email ?? account?.email)
  const accountLabel = user?.email ?? account?.email ?? t('appBar.account', { defaultValue: 'Account' })
  // Avatar photo/name/role come from the signed-in user (SessionUser), never
  // the install-wide shared mailbox — finishes the items 1-2 identity fix.
  const photoUrl = user?.photo_url
  const displayName = (isAr ? user?.name_ar : user?.name_en) ?? user?.name_en
  const roleLabel = user
    ? t(`access.roleName.${user.role}`)
    : ''

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return
    function onDown(e: MouseEvent): void {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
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

  // Focus into the dialog on open, back to the avatar on close.
  usePopoverFocus(open, ref, panelRef)

  // Tick every minute so "Synced 5 min ago" rolls forward in the popover.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const handle = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(handle)
  }, [])

  const lastSyncLabel = ((): string => {
    if (!account?.last_synced_at) {
      return t('appBar.sync.never', { defaultValue: 'Never synced' })
    }
    const minutes = Math.floor(
      (now - new Date(account.last_synced_at).getTime()) / 60_000,
    )
    if (minutes < 1) return t('appBar.sync.justNow', { defaultValue: 'Synced just now' })
    if (minutes < 60) {
      return t('appBar.sync.minutesAgo', { n: minutes, defaultValue: 'Synced {{n}} min ago' })
    }
    const hrs = Math.floor(minutes / 60)
    return t('appBar.sync.hoursAgo', { n: hrs, defaultValue: 'Synced {{n}} hr ago' })
  })()

  return (
    <div ref={ref} className={place.root}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="relative flex items-center justify-center gap-2 rounded-full p-0.5 transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={feedbackUnread ? t('feedback.entry.accountUnread', { account: accountLabel }) : accountLabel}
      >
        {/* The phone bar pins the avatar to 36px so its 44px trigger never grows with the text size. */}
        <Avatar className={`${place.avatar} bg-primary-soft text-primary ring-1 ring-border`}>
          {photoUrl && <AvatarImage src={photoUrl} alt="" />}
          <AvatarFallback>
            {user?.name_en ? user.name_en[0]?.toUpperCase() : initials}
          </AvatarFallback>
        </Avatar>
        {feedbackUnread && (
          <span
            aria-hidden
            data-feedback-unread
            className="pointer-events-none absolute end-0.5 top-0.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-surface"
          />
        )}
      </button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          tabIndex={-1}
          data-state="open"
          aria-label={t('appBar.account', { defaultValue: 'Account' })}
          className={`${place.panel} @container ${place.accountWidth} rounded-2xl border border-hairline bg-surface shadow-xl focus-visible:outline-none`}
        >
          {/* Identity strip — name/photo/role/email all from the signed-in
              user (SessionUser), never the shared mailbox. */}
          <div data-account-identity className="flex items-center gap-3 border-b border-hairline px-4 py-4 @max-[11rem]:flex-col @max-[11rem]:items-start @max-[11rem]:gap-2 @max-[11rem]:px-3">
            <Avatar className={`${place.identityAvatar} shrink-0 bg-primary-soft text-primary ring-1 ring-border`}>
              {photoUrl && <AvatarImage src={photoUrl} alt="" />}
              <AvatarFallback className="text-base">
                {user?.name_en ? user.name_en[0]?.toUpperCase() : initials}
              </AvatarFallback>
            </Avatar>
            <div className="flex min-w-0 flex-1 flex-col @max-[11rem]:w-full">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <span data-account-name className="min-w-0 text-[0.95em] font-semibold text-foreground [overflow-wrap:anywhere]">
                  {displayName ?? user?.email ?? (isAr ? 'لا يوجد حساب' : 'No account')}
                </span>
                {user && <RoleChip role={user.role} label={roleLabel} />}
              </div>
              {user?.position && (
                <span className="text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                  {user.position}
                </span>
              )}
              <span className="mt-0.5 text-[0.78em] text-muted-foreground [overflow-wrap:anywhere]">
                {user?.employee_id && (
                  <>
                    <span className="font-mono">{user.employee_id}</span>
                    {' · '}
                  </>
                )}
                {user?.email && <span>{user.email}</span>}
              </span>
              <span className="mt-1 flex items-start gap-1.5 text-[0.78em] text-muted-foreground">
                <Mail className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                <span className="min-w-0 [overflow-wrap:anywhere]">{lastSyncLabel}</span>
              </span>
            </div>
          </div>

          {/* Link CTA when a mailbox is configured but the user isn't linked */}
          {account && !identity?.linked && onOpenSettings && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onOpenSettings()
              }}
              className="flex w-full items-center gap-2 border-b border-hairline bg-warning-soft px-4 py-2.5 text-start text-[0.82em] font-medium text-warning transition-colors hover:bg-warning-soft/80 pointer-coarse:min-h-[44px]"
            >
              <LinkIcon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
              {t('appBar.linkAccountCta')}
            </button>
          )}

          {/* Actions */}
          <div className="flex flex-col py-1.5">
            {canViewMine && (
              <button
                type="button"
                data-testid="account-my-records"
                onClick={() => {
                  setOpen(false)
                  navigate('/books?mine=1')
                }}
                className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors motion-reduce:transition-none hover:bg-surface-tinted"
              >
                <UserRound className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} aria-hidden />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('books.list.myRecords')}</span>
                {myRecordsCount !== null && (
                  <bdi
                    dir="ltr"
                    className="flex h-5 min-w-5 items-center justify-center rounded-full bg-surface-tinted px-1.5 text-[0.7em] font-bold tabular-nums text-muted-foreground"
                  >
                    {myRecordsCount}
                  </bdi>
                )}
              </button>
            )}
            {isAdmin && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  navigate('/access-requests')
                }}
                className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors hover:bg-surface-tinted"
              >
                <ShieldCheck className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('access.title')}</span>
                {pendingCount > 0 && (
                  <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-accent px-1.5 text-[0.7em] font-bold text-white">
                    {pendingCount}
                  </span>
                )}
              </button>
            )}
            {(user?.role === 'admin' || user?.role === 'manager') && (
              <button
                type="button"
                data-testid="account-secret-clearance"
                onClick={() => {
                  setOpen(false)
                  navigate('/secret-clearance')
                }}
                className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors hover:bg-surface-tinted"
              >
                <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} aria-hidden />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('access.secretClearance.title')}</span>
              </button>
            )}
            {has(FEEDBACK_MANAGE_CAP) && (
              <button
                type="button"
                data-testid="account-feedback-inbox"
                onClick={() => {
                  setOpen(false)
                  navigate('/feedback-inbox')
                }}
                className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors hover:bg-surface-tinted"
              >
                <Inbox className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} aria-hidden />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{t('feedback.entry.inbox')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onLock()
              }}
              className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors hover:bg-surface-tinted"
            >
              <Lock className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} />
              {t('appBar.lockApp', { defaultValue: 'Lock app' })}
            </button>
            <LockTimerControl
              value={user?.idle_lock_seconds ?? DEFAULT_IDLE_LOCK_SECONDS}
              disabled={!user || lockTimerMutation.isPending}
              onChange={(seconds) => lockTimerMutation.mutate(seconds)}
            />
            <LockLayoutControl
              value={user?.lock_layout ?? 'band'}
              disabled={!user || lockLayoutMutation.isPending}
              onChange={(layout) => lockLayoutMutation.mutate(layout)}
            />
            {user && !scoped && <DashboardWeatherControl key={user.id} accountId={user.id} />}
            {onOpenSettings && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onOpenSettings()
                }}
                className="flex min-h-11 w-full items-center gap-2.5 px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors hover:bg-surface-tinted"
              >
                <SettingsIcon
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                  strokeWidth={1.7}
                />
                {t('nav.settings', { defaultValue: 'Settings' })}
              </button>
            )}
            <FeedbackEntry variant="menu" onDone={() => setOpen(false)} />
            {onSignOut && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onSignOut()
                }}
                className="flex min-h-11 w-full items-center gap-2.5 border-t border-hairline px-4 py-2.5 text-start text-[0.9em] text-foreground transition-colors hover:bg-surface-tinted"
              >
                <LogOut className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.7} />
                {t('auth.signOut', { defaultValue: 'Sign out' })}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
