/**
 * ContextPersonCard — the PRIMARY (expanded) employee card in the
 * "People in this email" context panel (Phase 7, Task 2).
 *
 * Fed a single G-number, it fetches `getEmployeeDetail(id)` (one call →
 * employee + stats + recent_activity) and renders ONLY fields the API actually
 * backs (the plan's BACKED-vs-OMIT table): photo/initials avatar, AR/EN name,
 * `G# · role · department` (department — there is NO "site" field, so we do not
 * fabricate one), a status badge, a 2×2 facts grid (Joined+tenure · Mobile ·
 * Nationality · Leave balance — null → "—", never invented), a document-expiry
 * ⚠️ alert (only when within the 90-day window), three quick actions
 * (Open record · Generate · Email-as-reference), and a recent-activity
 * mini-list. Pure mappers live in `contextResolve.ts` (vitest-tested).
 *
 * Prototype reference: `.card`/`.empc`/`.facts`/`.alert`/`.qa3`/`.act`
 * (docs/prototypes/ledger-outlook-redesign.html CSS 306–358, renderContext
 * 1195–1221). Tokens only — no inline hex, no `text-[Npx]`.
 */

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ChevronRight, Clock3, FilePlus, Mail, UserRound } from 'lucide-react'

import { DutyCoverActivity } from '@/components/employees/DutyCoverActivity'
import { api } from '@/lib/api'
import type { EmployeeDetailRead, EmployeeStatus } from '@/lib/api'
import { canViewDutyCover } from '@/lib/dutyCover'
import { formatDutyCoverActivityInstant } from '@/lib/dutyCoverActivity'
import { pickEmployeeName } from '@/lib/employeeName'
import { pickPosition } from '@/lib/employeePosition'
import { useCapabilities } from '@/lib/useCapabilities'
import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { activityEmoji, expiryAlert, leaveBalanceLabel } from './contextResolve'

/** Coarse page targets the shell's `onNavigate` seam understands. */
type NavPage = 'employees' | 'services'

interface Props {
  employeeId: string
  /** Coarse navigation (Open record → employees; Generate → application). */
  onNavigate?: (page: NavPage, id?: string) => void
  /** Email-as-reference seam — employees carry no email, so this opens a new
   *  compose with the employee as a 👤 reference (wired by the shell). */
  onEmail?: (employeeId: string) => void
}

/** Status → Badge tone (active/loaned→green, resigned→amber, terminated→red, transferred→blue). */
const STATUS_TONE: Record<EmployeeStatus, 'active' | 'warning' | 'danger' | 'info'> = {
  Active: 'active',
  Resigned: 'warning',
  Terminated: 'danger',
  Transferred: 'info',
  Loaned: 'active',
}

/** First letters of the first two name parts — avatar fallback. */
function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}

const DASH = '—'

/** Empty/whitespace-only values render as "—" (`??` alone misses ""). */
function orDash(value?: string | null): string {
  return value && value.trim() ? value : DASH
}

export function ContextPersonCard({ employeeId, onNavigate, onEmail }: Props): React.JSX.Element {
  const { i18n } = useTranslation()
  const { has } = useCapabilities()
  const canReadCover = canViewDutyCover(has)
  const lang = i18n.language
  // Collapsed by default — no card is privileged; the header is the toggle.
  const [open, setOpen] = useState(false)

  // Cheap single-row query drives the collapsed header (avatar · name · G·role·
  // dept) without paying for the full detail call until the card is expanded.
  const { data: emp } = useQuery({
    queryKey: ['employee', employeeId],
    queryFn: () => api.getEmployee(employeeId),
  })
  // Full detail (facts · expiry · activity) — fetched lazily only on open. The
  // `['employee-detail', id]` key is shared with the panel/old sibling card so
  // TanStack de-dupes across cards.
  const { data, isLoading, isError, isFetching, isFetchedAfterMount } = useQuery({
    queryKey: ['employee-detail', employeeId],
    queryFn: () => api.getEmployeeDetail(employeeId),
    enabled: open,
    refetchOnMount: canReadCover ? 'always' : true,
  })

  const dateFmt = useMemo(
    () => new Intl.DateTimeFormat(lang, { month: 'short', year: 'numeric' }),
    [lang],
  )
  const activityFmt = useMemo(
    () => new Intl.DateTimeFormat(lang, { dateStyle: 'medium' }),
    [lang],
  )

  // Header fields off the cheap query (fall back to the G-number before it loads).
  const headerName = emp ? pickEmployeeName(emp, lang) : employeeId
  const headerRole = emp ? pickPosition(emp, lang) : null

  return (
    <div className="border-b border-border bg-surface">
      {/* Clickable header — the whole row toggles the card. */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="cx-person-header"
        className="flex w-full items-center gap-3 p-3.5 text-start transition-colors hover:bg-surface-tinted"
      >
        {/* Initials sit behind the photo so a missing/slow image never flashes
            a broken icon — the <img> just stays hidden on error. */}
        <span className="relative h-12 w-12 flex-none">
          <span
            aria-hidden
            className="absolute inset-0 flex items-center justify-center rounded-xl bg-gradient-to-br from-[var(--green-grad-a)] to-[var(--green-grad-b)] text-base font-bold text-white"
          >
            {initials(headerName)}
          </span>
          {emp?.has_photo && (
            <img
              src={`/api/v1/employees/${encodeURIComponent(employeeId)}/photo`}
              onError={(e) => {
                e.currentTarget.style.display = 'none'
              }}
              alt={headerName}
              className="relative h-12 w-12 rounded-xl object-cover"
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-bold text-foreground" dir="auto">
            {headerName}
          </span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground" dir="auto">
            <span className="font-mono">{employeeId}</span>
            {headerRole && <> · {headerRole}</>}
            {emp?.department && <> · {emp.department}</>}
          </span>
        </span>
        <ChevronRight
          className={`h-4 w-4 flex-none text-muted-foreground transition-transform ${open ? 'rotate-90' : 'rtl:-scale-x-100'}`}
          aria-hidden
        />
      </button>

      {open && <PersonDetail
        data={data}
        isLoading={isLoading}
        isError={isError}
        showCover={canReadCover && isFetchedAfterMount && !isFetching}
        dateFmt={dateFmt}
        activityFmt={activityFmt}
        onNavigate={onNavigate}
        onEmail={onEmail}
      />}
    </div>
  )
}

interface PersonDetailProps {
  data: EmployeeDetailRead | undefined
  isLoading: boolean
  isError: boolean
  showCover: boolean
  dateFmt: Intl.DateTimeFormat
  activityFmt: Intl.DateTimeFormat
  onNavigate?: (page: NavPage, id?: string) => void
  onEmail?: (employeeId: string) => void
}

/** The expanded card body — only mounted once the card is open. */
function PersonDetail({
  data,
  isLoading,
  isError,
  showCover,
  dateFmt,
  activityFmt,
  onNavigate,
  onEmail,
}: PersonDetailProps): React.JSX.Element {
  const { t, i18n } = useTranslation()

  if (isLoading) {
    return (
      <div className="px-3.5 pb-3.5">
        <Skeleton className="h-12 w-full" />
      </div>
    )
  }

  if (isError || !data) {
    return (
      <div className="px-3.5 pb-3.5 text-sm text-muted-foreground">{DASH}</div>
    )
  }

  const emp = data.employee
  const tone = STATUS_TONE[emp.status] ?? 'active'
  const alert = expiryAlert(emp)
  const activity = (showCover ? data.recent_activity : data.recent_activity.filter((item) => item.kind !== 'duty_cover')).slice(0, 5)

  const joined = emp.doj
    ? `${dateFmt.format(new Date(emp.doj))} · ${t('ledger.outlook.facts.years', { count: data.stats.tenure_years })}`
    : DASH

  return (
    <div className="px-3.5 pb-3.5">
      {/* Status badge — kept under the header (the header shows name·G·role·dept). */}
      <div className="mb-1">
        <Badge data-testid="cx-status-badge" tone={tone} withDot>
          {t(`employees.status.${emp.status}`, emp.status)}
        </Badge>
      </div>

      {/* 2×2 facts grid — backed fields only; null → "—". */}
      <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2.5">
        <Fact testid="cx-fact-joined" label={t('ledger.outlook.facts.joined')} value={joined} />
        <Fact testid="cx-fact-mobile" label={t('ledger.outlook.facts.mobile')} value={orDash(emp.contact)} mono />
        <Fact testid="cx-fact-nationality" label={t('ledger.outlook.facts.nationality')} value={orDash(emp.nationality)} />
        <Fact testid="cx-fact-leave" label={t('ledger.outlook.facts.leave')} value={t('ledger.outlook.facts.days', { count: Number(leaveBalanceLabel(data.stats)) })} />
      </div>

      {/* Document-expiry alert — only within the window */}
      {alert && (
        <div
          data-testid="cx-expiry-alert"
          className="mt-3 flex items-start gap-2 rounded-md border border-warning/40 bg-warning-soft px-2.5 py-2 text-xs leading-relaxed text-warning"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden />
          <span dir="auto">
            <b>
              {t(`ledger.outlook.facts.expiry.${alert.docType}`)}
              {' · '}
              {alert.daysRemaining < 0
                ? t('ledger.outlook.facts.expired', { count: Math.abs(alert.daysRemaining) })
                : t('ledger.outlook.facts.expiresIn', { count: alert.daysRemaining })}
            </b>
            .{' '}
            <button
              type="button"
              onClick={() => onNavigate?.('employees', emp.id)}
              className="font-bold underline underline-offset-2"
            >
              {t('ledger.outlook.startRenewal')}
            </button>
          </span>
        </div>
      )}

      {/* Quick actions (3-up) */}
      <div className="mt-3 flex gap-2">
        <QuickAction testid="cx-qa-record" emoji={<UserRound className="h-4 w-4" aria-hidden />} label={t('ledger.outlook.quick.record')} onClick={() => onNavigate?.('employees', emp.id)} />
        <QuickAction testid="cx-qa-generate" emoji={<FilePlus className="h-4 w-4" aria-hidden />} label={t('ledger.outlook.quick.generate')} onClick={() => onNavigate?.('services')} />
        {onEmail && <QuickAction testid="cx-qa-email" emoji={<Mail className="h-4 w-4" aria-hidden />} label={t('ledger.outlook.quick.email')} onClick={() => onEmail(emp.id)} />}
      </div>

      {/* Recent activity mini-list */}
      {activity.length > 0 && (
        <>
          <div className="mt-3.5 mb-1 text-[0.62rem] font-semibold uppercase tracking-wide text-muted-foreground">
            {t('ledger.outlook.recentActivity')}
          </div>
          {activity.map((a, i) => (
            <div
              key={`${a.kind}-${a.ref_id}-${i}`}
              className="flex items-center justify-between gap-2.5 border-b border-dashed border-border py-1.5 text-xs text-muted-foreground last:border-b-0"
            >
              {a.kind === 'duty_cover' && a.duty_cover ? (
                <span className="flex min-w-0 items-start gap-1.5">
                  <Clock3 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  <DutyCoverActivity cover={a.duty_cover} actorName={a.actor_name ?? null} showDetails />
                </span>
              ) : (
                <span className="flex min-w-0 items-center gap-1.5 truncate" dir="auto">
                  <span aria-hidden>{activityEmoji(a.kind)}</span>
                  {a.kind === 'duty_location' && a.event_type
                    ? t(`employees.activity.dutyLocation.${a.event_type}`, { defaultValue: a.summary })
                    : a.summary}
                </span>
              )}
              {/* dir="ltr" + stripped bidi marks: the Arabic medium date is
                  numeric (DD/MM/YYYY) and its embedded RLM marks scramble it.
                  Isolating the span as LTR renders 21/05/2026 cleanly in both
                  languages (English medium uses a month name and is unaffected). */}
              {a.kind === 'duty_cover' ? (
                <time dateTime={a.when} className="max-w-[38%] shrink-0 self-start text-end text-[0.68rem] text-muted-foreground/70">
                  <bdi>{formatDutyCoverActivityInstant(a.when, i18n.language)}</bdi>
                </time>
              ) : (
                <span className="flex-none text-[0.68rem] text-muted-foreground/70" dir="ltr">
                  {activityFmt.format(new Date(a.when)).replace(/[\u200e\u200f\u061c]/g, '')}
                </span>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  )
}

interface FactProps {
  testid: string
  label: string
  value: string
  mono?: boolean
}

function Fact({ testid, label, value, mono }: FactProps): React.JSX.Element {
  return (
    <div data-testid={testid}>
      <span className="text-[0.62rem] uppercase tracking-wide text-muted-foreground">{label}</span>
      {/* No dir="auto" here: the value inherits the grid's language direction so
          it shares the label's start edge. A numeric value (mobile, "30 days")
          would otherwise resolve LTR and break back to the opposite edge. */}
      <div className={`mt-px text-xs font-semibold text-foreground ${mono ? 'font-mono' : ''}`}>
        {value}
      </div>
    </div>
  )
}

interface QuickActionProps {
  testid: string
  emoji: React.ReactNode
  label: string
  onClick: () => void
}

function QuickAction({ testid, emoji, label, onClick }: QuickActionProps): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid={testid}
      onClick={onClick}
      className="flex flex-1 flex-col items-center gap-1 rounded-md border border-border bg-surface px-1 py-2.5 text-[0.7rem] text-foreground transition-colors hover:border-border-strong hover:bg-surface-tinted active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="text-muted-foreground">{emoji}</span>
      <span className="truncate">{label}</span>
    </button>
  )
}
