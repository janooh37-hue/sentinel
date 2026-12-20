import { useMemo, useState } from 'react'
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Search, ShieldCheck, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import {
  api,
  type AdminUserRead,
  type CapabilityRead,
  type PermissionEffect,
  type UserPermissionRead,
} from '@/lib/api'
import { DUTY_COVER_MANAGE_CAP } from '@/lib/dutyCover'
import { FRIDAY_DUTY_MANAGE_CAP, FRIDAY_DUTY_VIEW_CAP } from '@/lib/fridayDutyAccess'
import { localizeCapability } from '@/lib/useCapabilityCatalog'
import { cn } from '@/lib/utils'

type Effect = PermissionEffect | 'default'

/** The Services section owns these directly; one control per decision avoids disagreements. */
const SERVICES_OWNED_CAPABILITIES: ReadonlySet<string> = new Set([
  'documents.duty_transfer',
  FRIDAY_DUTY_VIEW_CAP,
  FRIDAY_DUTY_MANAGE_CAP,
  DUTY_COVER_MANAGE_CAP,
])

function capMatches(
  cap: CapabilityRead,
  query: string,
  language: string,
): boolean {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return true
  const localized = localizeCapability(cap, cap.id, language)
  return (
    cap.id.toLowerCase().includes(normalized) ||
    localized.label.toLowerCase().includes(normalized) ||
    localized.description.toLowerCase().includes(normalized)
  )
}

function EffectToggle({
  value,
  disabled,
  onChange,
  compact = false,
  groupLabel,
}: {
  value: Effect | null
  disabled: boolean
  onChange: (next: Effect) => void
  compact?: boolean
  groupLabel: string
}): React.JSX.Element {
  const { t } = useTranslation()
  const options: Array<{ id: Effect; label: string; active: string }> = [
    {
      id: 'default',
      label: t('access.permissions.state.default'),
      active: 'bg-surface-tinted text-foreground',
    },
    {
      id: 'grant',
      label: t('access.permissions.state.grant'),
      active: 'bg-success-soft text-success',
    },
    {
      id: 'deny',
      label: t('access.permissions.state.deny'),
      active: 'bg-accent-soft text-accent',
    },
  ]
  return (
    <div
      className="inline-flex shrink-0 overflow-hidden rounded-md border border-border"
      role="group"
      aria-busy={disabled}
      aria-label={groupLabel}
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-disabled={disabled}
          aria-pressed={value === option.id}
          onMouseDown={(event) => {
            if (disabled) event.preventDefault()
          }}
          onClick={() => {
            if (!disabled) onChange(option.id)
          }}
          className={cn(
            compact ? 'min-h-9 px-2.5 text-[0.72em] max-sm:min-h-11' : 'min-h-10 px-3 text-xs max-sm:min-h-11',
            'border-e border-border font-medium transition-colors last:border-e-0',
            value === option.id
              ? option.active
              : 'bg-surface text-muted-foreground hover:bg-surface-tinted',
            disabled && 'cursor-not-allowed opacity-50',
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function AccountIdentity({ user }: { user: AdminUserRead }): React.JSX.Element {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 text-sm [overflow-wrap:anywhere]">
      <bdi className="font-semibold text-foreground">{user.display_name || user.name_en || `#${user.id}`}</bdi>
      <bdi dir="ltr" className="text-xs text-muted-foreground">{user.email}</bdi>
    </div>
  )
}

function DomainGroup({
  domain,
  caps,
  perms,
  onSet,
  onBulk,
  saving,
  writePending,
  query,
}: {
  domain: string
  caps: CapabilityRead[]
  perms: UserPermissionRead
  onSet: (capability: string, effect: Effect) => void
  onBulk: (caps: CapabilityRead[], effect: Effect, label: string, hidden: number) => void
  saving: string | null
  writePending: boolean
  query: string
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const domainLabel =
    domain === 'services'
      ? t('access.permissions.mirror.blueprintServices')
      : t(`access.permissions.domains.${domain}`, domain)
  const [open, setOpen] = useState(true)
  const roleDefaults = new Set(perms.role_defaults)
  const visible = useMemo(
    () => (query.trim() ? caps.filter((cap) => capMatches(cap, query, i18n.language)) : caps),
    [caps, i18n.language, query],
  )

  if (query.trim() && visible.length === 0) return <></>

  const effects = caps.map((cap) => (perms.overrides[cap.id] ?? 'default') as Effect)
  const uniform = effects.every((effect) => effect === effects[0]) ? effects[0] ?? null : null

  return (
    <section>
      <div className="border-b border-hairline bg-surface-tinted px-4 pb-3">
        <div className="flex flex-col gap-1">
          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            className="flex min-h-11 flex-1 items-center justify-between gap-2 text-start focus-visible:rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-expanded={open}
          >
            <span className="text-sm font-semibold">
              {domainLabel}
              <bdi dir="ltr" className="ms-2 text-xs font-normal tabular-nums text-muted-foreground">
                {visible.length === caps.length ? caps.length : `${visible.length} / ${caps.length}`}
              </bdi>
            </span>
            <ChevronDown
              className={cn(
                'h-4 w-4 text-muted-foreground transition-transform motion-reduce:transition-none',
                open && 'rotate-180',
              )}
              strokeWidth={1.7}
              aria-hidden
            />
          </button>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium">{t('access.permissions.bulkApply')} ({caps.length})</span>
            <EffectToggle
              compact
              value={uniform}
              disabled={writePending || saving === `domain:${domain}`}
              groupLabel={`${t('access.permissions.bulkApply')} ${domainLabel}`}
              onChange={(next) => onBulk(caps, next, domainLabel, open ? caps.length - visible.length : caps.length)}
            />
          </div>
        </div>
      </div>
      {open && (
        <div className="divide-y divide-hairline">
          {visible.map((cap) => {
            const roleDefault = roleDefaults.has(cap.id)
            const override = perms.overrides[cap.id]
            const value: Effect = override ?? 'default'
            const { label, description } = localizeCapability(cap, cap.id, i18n.language)
            return (
              <div
                key={cap.id}
                className="flex flex-col gap-2 px-4 py-3 [overflow-wrap:anywhere]"
              >
                <div className="flex min-w-0 flex-col gap-1">
                  <bdi className="text-sm font-medium text-foreground" dir="auto">
                    {label}
                  </bdi>
                  {description ? (
                    <bdi className="text-xs leading-relaxed text-muted-foreground" dir="auto">
                      {description}
                    </bdi>
                  ) : null}
                  <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <bdi className="font-mono text-[0.92em]" dir="ltr">
                      {cap.id}
                    </bdi>
                    <span
                      className={cn(
                        'inline-flex items-center rounded px-1.5 py-px font-medium',
                        roleDefault
                          ? 'bg-success-soft text-success'
                          : 'bg-surface-tinted text-muted-foreground',
                      )}
                    >
                      {t('access.permissions.inherited', {
                        state: roleDefault
                          ? t('access.permissions.state.grant')
                          : t('access.permissions.state.deny'),
                      })}
                    </span>
                    {override ? (
                      <span className="inline-flex items-center rounded bg-warning-soft px-1.5 py-px font-medium text-warning">
                        {t('access.permissions.overridden')}
                      </span>
                    ) : null}
                  </span>
                </div>
                <div className="shrink-0 sm:pt-0.5">
                  <EffectToggle
                    value={value}
                    disabled={writePending || saving === cap.id}
                    groupLabel={label}
                    onChange={(next) => onSet(cap.id, next)}
                  />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

export function AdvancedPermissionsPanel({
  user,
  perms,
  capabilities,
  mirroredServiceIds,
}: {
  user: AdminUserRead
  perms: UserPermissionRead
  capabilities: readonly CapabilityRead[]
  /** Services the Mirror's Services section already controls. */
  mirroredServiceIds: ReadonlySet<string>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState<string | null>(null)
  const [bulk, setBulk] = useState<{
    caps: CapabilityRead[]
    effect: Effect
    label: string
    hidden: number
  } | null>(null)
  const permissionWritesPending =
    useIsMutating({ mutationKey: ['user-permission-write', user.id] }) > 0

  const catalog = useMemo(
    () =>
      capabilities.filter((capability) => {
        if (SERVICES_OWNED_CAPABILITIES.has(capability.id)) return false
        if (capability.id.startsWith('books.servicerecords.')) return false
        if (capability.id.startsWith('books.category.')) return false
        if (!capability.id.startsWith('books.service.')) return true
        return !mirroredServiceIds.has(capability.id.slice('books.service.'.length))
      }),
    [capabilities, mirroredServiceIds],
  )
  const grouped = useMemo(() => {
    const order: string[] = []
    const byDomain: Record<string, CapabilityRead[]> = {}
    for (const cap of catalog) {
      if (!byDomain[cap.domain]) {
        byDomain[cap.domain] = []
        order.push(cap.domain)
      }
      byDomain[cap.domain]!.push(cap)
    }
    return order.map((domain) => ({ domain, caps: byDomain[domain]! }))
  }, [catalog])

  const visibleCount = query.trim()
    ? catalog.filter((cap) => capMatches(cap, query, i18n.language)).length
    : catalog.length

  const setMutation = useMutation({
    mutationKey: ['user-permission-write', user.id],
    scope: { id: `user-permission-write:${user.id}` },
    mutationFn: ({ capability, effect }: { capability: string; effect: PermissionEffect | null }) =>
      api.setUserPermission(user.id, capability, effect),
    onSuccess: (data) => {
      queryClient.setQueryData(['user-permissions', user.id], data)
    },
    onError: () => toast.error(t('access.permissions.saveError')),
    onSettled: () => setSaving(null),
  })
  const bulkMutation = useMutation({
    mutationKey: ['user-permission-write', user.id],
    scope: { id: `user-permission-write:${user.id}` },
    mutationFn: ({ items }: { items: Array<{ capability: string; effect: PermissionEffect | null }> }) =>
      api.setUserPermissionsBulk(user.id, items),
    onSuccess: (data) => {
      queryClient.setQueryData(['user-permissions', user.id], data)
    },
    onError: () => toast.error(t('access.permissions.saveError')),
    onSettled: () => setSaving(null),
  })

  const handleSet = (capability: string, effect: Effect): void => {
    setSaving(capability)
    setMutation.mutate({ capability, effect: effect === 'default' ? null : effect })
  }
  const handleBulk = (caps: CapabilityRead[], effect: Effect): void => {
    setSaving(`domain:${caps[0]?.domain ?? ''}`)
    bulkMutation.mutate({
      items: caps.map((cap) => ({
        capability: cap.id,
        effect: effect === 'default' ? null : effect,
      })),
    })
  }

  return (
    <section className="max-h-[calc(100dvh-2rem)] scroll-pt-36 overflow-y-auto rounded-xl border border-hairline bg-surface">
      <header className="flex min-h-14 items-center gap-3 px-4 py-3">
        <ShieldCheck className="h-5 w-5 shrink-0 text-primary" strokeWidth={1.7} aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block font-semibold text-foreground">
            {t('access.permissions.mirror.advanced')}
          </span>
          <span className="block text-[0.78em] text-muted-foreground">
            {t('access.permissions.mirror.advancedCaption')}
          </span>
        </span>
        <span className="rounded-full bg-primary-soft px-2.5 py-1 font-mono text-[0.72em] font-semibold text-primary">
          {catalog.length}
        </span>
      </header>

      <div className="border-t border-hairline">
        <div className="sticky top-0 z-10 space-y-2 border-b border-border bg-surface px-4 py-3">
          <AccountIdentity user={user} />
          <div className="flex min-h-11 items-center gap-2.5 rounded-lg border border-border bg-surface px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.8} aria-hidden />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('access.permissions.searchPlaceholder')}
              aria-label={t('access.permissions.searchPlaceholder')}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
            {query.trim() ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="flex min-h-9 items-center gap-1 rounded px-2 text-xs font-medium text-muted-foreground hover:text-foreground max-sm:min-h-11"
                aria-label={t('access.permissions.clearSearch')}
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                {t('access.permissions.clearSearch')}
              </button>
            ) : null}
          </div>
          {query.trim() ? (
            <p role="status" className="mt-2 text-xs text-muted-foreground">
              {t('access.permissions.results', { count: visibleCount })}
            </p>
          ) : null}
        </div>

        <div className="divide-y divide-border">
          {query.trim() && visibleCount === 0 ? (
            <EmptyState
              message={t('access.permissions.noResults')}
              description={t('access.permissions.noResultsHint')}
              actionLabel={t('access.permissions.clearSearch')}
              onAction={() => setQuery('')}
            />
          ) : (
            grouped.map(({ domain, caps }) => (
              <DomainGroup
                key={domain}
                domain={domain}
                caps={caps}
                perms={perms}
                onSet={handleSet}
                onBulk={(caps, effect, label, hidden) => setBulk({ caps, effect, label, hidden })}
                saving={saving}
                writePending={permissionWritesPending}
                query={query}
              />
            ))
          )}
        </div>
      </div>
      {bulk && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setBulk(null) }}
          title={t('access.permissions.bulkTitle', { domain: bulk.label, total: bulk.caps.length })}
          description={
            <>
              <AccountIdentity user={user} />
              <p>{t(`access.permissions.bulkEffect.${bulk.effect}`)}</p>
              {bulk.hidden > 0 && (
                <p className="font-medium text-foreground">{t('access.permissions.bulkHidden', { hidden: bulk.hidden })}</p>
              )}
            </>
          }
          confirmLabel={t('access.permissions.bulkApply')}
          onConfirm={() => handleBulk(bulk.caps, bulk.effect)}
          destructive={bulk.effect === 'deny'}
        />
      )}
    </section>
  )
}
