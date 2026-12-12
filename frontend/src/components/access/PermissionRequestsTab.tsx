/**
 * PermissionRequestsTab — admin view of pending capability-permission requests.
 *
 * Listed under the "Permission requests" tab on AccessRequestsPage.
 * Each row shows requester name, capability label + description, relative time
 * of the request, and three action buttons:
 *   - Grant temporary access for the chosen duration
 *   - Grant permanent
 *   - Refuse (optional note)
 *
 * On any decide success: invalidates ['permission-requests'], ['user-permissions'],
 * and ['users'] so that other tabs and permission sheets reflect the change.
 */

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'
import { Check, Clock, Inbox, X } from 'lucide-react'

import { api, type PermissionRequestRead, apiErrorMessage } from '@/lib/api'
import {
  localizeCapability,
  type LocalizedCapabilityText,
  useCapabilityCatalog,
} from '@/lib/useCapabilityCatalog'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'

// ---------------------------------------------------------------------------
// Time helpers (inline — mirrors AccessRequestsPage's relativeTime/parseTs)
// ---------------------------------------------------------------------------

function parseTs(iso: string): number {
  const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso)
  return new Date(hasTz ? iso : `${iso}Z`).getTime()
}

function relativeTime(iso: string | null, locale: string): string {
  if (!iso) return ''
  const then = parseTs(iso)
  if (Number.isNaN(then)) return ''
  const diffMs = then - Date.now()
  const abs = Math.abs(diffMs)
  const rtf = new Intl.RelativeTimeFormat(new Intl.Locale(locale, { numberingSystem: 'latn' }), { numeric: 'auto' })
  const min = 60_000
  const hr = 60 * min
  const day = 24 * hr
  if (abs < min) return rtf.format(0, 'minute')
  if (abs < hr) return rtf.format(Math.round(diffMs / min), 'minute')
  if (abs < day) return rtf.format(Math.round(diffMs / hr), 'hour')
  if (abs < 30 * day) return rtf.format(Math.round(diffMs / day), 'day')
  return new Date(then).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric', numberingSystem: 'latn' })
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Window = '2h' | 'today' | 'week'

// ---------------------------------------------------------------------------
// PermissionRequestCard
// ---------------------------------------------------------------------------

function PermissionRequestCard({
  req,
  capabilityText,
  deciding,
  onDecide,
}: {
  req: PermissionRequestRead
  capabilityText: LocalizedCapabilityText
  deciding: boolean
  onDecide: (id: number, decision: 'once' | 'permanent' | 'refused', opts?: { window?: Window; note?: string }) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const locale = i18n.language

  const [refuseOpen, setRefuseOpen] = useState(false)
  const [refuseNote, setRefuseNote] = useState('')
  const [grantWindow, setGrantWindow] = useState<Window>('2h')

  const windows: { id: Window; label: string }[] = [
    { id: '2h', label: t('access.permReq.window2h') },
    // The API's "today" expires at 23:59:59 UTC (03:59:59 locally), not local midnight.
    { id: 'today', label: t('access.permReq.windowToday') },
    { id: 'week', label: t('access.permReq.windowWeek') },
  ]

  return (
    <div className="p-4 sm:px-5" aria-busy={deciding}>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <bdi className="text-sm font-semibold">{req.requester_name}</bdi>{' '}
          <bdi dir="ltr" className="text-xs tabular-nums text-muted-foreground">#{req.user_id}</bdi>
        </div>
        <div className="flex items-center gap-1 text-xs text-muted-foreground">
          <Clock className="h-3 w-3 shrink-0" strokeWidth={1.8} />
          <span>
            {t('access.permReq.asked')} {relativeTime(req.created_at, locale)}
          </span>
        </div>
      </div>
      <bdi dir="auto" className="mt-1 block font-medium [overflow-wrap:anywhere]">{capabilityText.label}</bdi>
      {capabilityText.description && (
        <p className="mt-1 max-w-prose text-sm leading-relaxed text-muted-foreground">
          <bdi>{capabilityText.description}</bdi>
        </p>
      )}

      {!refuseOpen ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div role="group" aria-label={t('access.permReq.duration')} className="flex items-center gap-1 rounded-lg border border-border p-0.5">
            {windows.map((w) => (
              <button
                key={w.id}
                type="button"
                disabled={deciding}
                aria-pressed={grantWindow === w.id}
                onClick={() => setGrantWindow(w.id)}
                className={`min-h-8 rounded-md px-2.5 py-1 text-xs font-medium transition-colors pointer-coarse:min-h-11 ${
                  grantWindow === w.id
                    ? 'bg-primary-soft font-semibold text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                } disabled:opacity-50`}
              >
                {w.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={deciding}
            onClick={() => onDecide(req.id, 'once', { window: grantWindow })}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-primary px-3.5 text-sm font-semibold text-primary-foreground hover:bg-primary-hover disabled:opacity-60 pointer-coarse:min-h-11"
          >
            {deciding ? (
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
            ) : (
              <Check className="h-3.5 w-3.5" strokeWidth={2} />
            )}
            {t('access.permReq.grantOnce')}
          </button>

          {/* Grant permanent */}
          <button
            type="button"
            disabled={deciding}
            onClick={() => onDecide(req.id, 'permanent')}
            className="inline-flex min-h-10 items-center rounded-lg border border-border px-3.5 text-sm font-medium hover:bg-surface-tinted disabled:opacity-60 pointer-coarse:min-h-11 sm:ms-auto"
          >
            {t('access.permReq.grantPermanent')}
          </button>

          {/* Refuse */}
          <button
            type="button"
            disabled={deciding}
            onClick={() => setRefuseOpen(true)}
            className="inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3.5 text-sm font-medium text-muted-foreground hover:bg-surface-tinted hover:text-foreground disabled:opacity-50 pointer-coarse:min-h-11"
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
            {t('access.permReq.refuse')}
          </button>
        </div>
      ) : (
        /* Refuse inline form */
        <div className="mt-3 flex flex-col gap-2 border-t border-dashed border-hairline pt-3">
          <input
            autoFocus
            type="text"
            value={refuseNote}
            onChange={(e) => setRefuseNote(e.target.value)}
            aria-label={t('access.permReq.refuseNotePlaceholder')}
            placeholder={t('access.permReq.refuseNotePlaceholder')}
            className="rounded-lg border border-border bg-surface px-3 py-2 text-[0.88em] text-foreground transition-colors focus:border-primary focus:outline-none focus:ring-3 focus:ring-primary/15"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => { setRefuseOpen(false); setRefuseNote('') }}
              className="rounded-full px-4 py-1.5 text-[0.82em] font-medium text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground"
            >
              {t('access.permReq.cancel')}
            </button>
            <button
              type="button"
              disabled={deciding}
              onClick={() => onDecide(req.id, 'refused', { note: refuseNote || undefined })}
              className="inline-flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-[0.82em] font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-60"
            >
              <X className="h-3.5 w-3.5" strokeWidth={2} />
              {t('access.permReq.refuse')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// PermissionRequestsTab (exported)
// ---------------------------------------------------------------------------

export function PermissionRequestsTab(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [decidingId, setDecidingId] = useState<number | null>(null)
  const catalog = useCapabilityCatalog()

  const requestsQuery = useQuery({
    queryKey: ['permission-requests'],
    queryFn: () => api.listPermissionRequests(),
  })

  function invalidate(): void {
    void qc.invalidateQueries({ queryKey: ['permission-requests'] })
    void qc.invalidateQueries({ queryKey: ['user-permissions'] })
    void qc.invalidateQueries({ queryKey: ['auth-users'] })
  }

  const decideMut = useMutation({
    mutationFn: ({
      id,
      decision,
      window,
      note,
    }: {
      id: number
      decision: 'once' | 'permanent' | 'refused'
      window?: Window
      note?: string
    }) =>
      api.decidePermissionRequest(id, {
        decision,
        ...(window ? { window } : {}),
        ...(note ? { note } : {}),
      }),
    onMutate: ({ id }) => setDecidingId(id),
    onSuccess: (_data, vars) => {
      if (vars.decision === 'refused') {
        toast.success(t('access.permReq.toastRefused'))
      } else {
        toast.success(t('access.permReq.toastGranted'))
      }
      invalidate()
    },
    onError: (e) => {
      toast.error(apiErrorMessage(e))
    },
    onSettled: () => setDecidingId(null),
  })

  function handleDecide(
    id: number,
    decision: 'once' | 'permanent' | 'refused',
    opts?: { window?: Window; note?: string },
  ): void {
    decideMut.mutate({ id, decision, window: opts?.window, note: opts?.note })
  }

  const pending = requestsQuery.data ?? []

  if (requestsQuery.isPending) {
    return (
      <div className="space-y-3">
        {[1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-24 w-full rounded-2xl" />
        ))}
      </div>
    )
  }

  if (requestsQuery.isError) {
    return (
      <EmptyState icon={Inbox} message={t('access.permReq.loadError')} className="py-12"
        actionLabel={t('common.retry')} onAction={() => void requestsQuery.refetch()} />
    )
  }

  if (pending.length === 0) {
    return (
      <EmptyState
        icon={Check}
        message={t('access.permReq.empty')}
        className="py-16"
      />
    )
  }

  return (
    <div className="divide-y divide-hairline rounded-xl border border-hairline bg-surface">
      {pending.map((req: PermissionRequestRead) => (
        <PermissionRequestCard
          key={req.id}
          req={req}
          capabilityText={localizeCapability(
            catalog.byId.get(req.capability),
            req.capability,
            i18n.language,
          )}
          deciding={decidingId === req.id}
          onDecide={handleDecide}
        />
      ))}
    </div>
  )
}
