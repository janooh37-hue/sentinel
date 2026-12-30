import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useIsMutating, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, Eye, Search, ShieldCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { canLimitEmployees, EmployeePlacesSection } from '@/components/access/EmployeePlacesField'
import { ServicePermissionsEditor } from '@/components/access/ServicePermissionsEditor'
import { useDrafts } from '@/components/access/useDrafts'
import { hasWorkforceScope, scopeChanged, WorkforceScopeSection, type ScopeDraft } from '@/components/access/WorkforceScopeSection'
import { ServiceArtwork, type ServiceArtworkId } from '@/components/ui/service-artwork'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import {
  api,
  ApiError,
  apiErrorMessage,
  type AdminUserRead,
  type EmployeePlace,
  type PermissionRequestRead,
  type TemplateMeta,
  type UserPermissionRead,
} from '@/lib/api'
import { authUsersQuery, permissionRequestsQuery, userPermissionsQuery, workforceScopesQuery } from '@/lib/accessQueries'
import { useAuth } from '@/lib/authContext'
import { QUICK_ACTION_IDS } from '@/lib/dashboardLayout'
import { DUTY_COVER_READ_CAPS } from '@/lib/dutyCover'
import { samePlaces } from '@/lib/employeePlaces'
import { FRIDAY_DUTY_READ_CAPS } from '@/lib/fridayDutyAccess'
import { useKeptRead } from '@/lib/keptRead'
import { BOOKS_LEDGER_CAP, canOpenPapers, EMAIL_CAP, RECORDS_CAP } from '@/lib/paperAccess'
import { applyPermissionChanges, type AccessState, type PermissionChange } from '@/lib/permissionGroups'
import {
  localizeCapability,
  type CapabilityCatalog,
  useCapabilityCatalog,
} from '@/lib/useCapabilityCatalog'
import { cn } from '@/lib/utils'
import { artworkForTemplate, emojiForTemplate } from '@/pages/application/formEmoji'
import { lostAccess } from '@/pages/employees/useScopedRead'

interface PageBlueprintItem {
  key: string
  capability: string | null
  locked?: boolean
}

interface BlueprintItem {
  id: string
  capability: string | null
  label: string
  locked?: boolean
  glyph?: string
  artwork?: ServiceArtworkId
}

const PAGE_BLUEPRINT: readonly PageBlueprintItem[] = [
  { key: 'nav.dashboard', capability: null, locked: true },
  { key: 'nav.employees', capability: 'employees.view' },
  { key: 'nav.ledger', capability: BOOKS_LEDGER_CAP },
  { key: 'ledger.tabs.email', capability: EMAIL_CAP },
  { key: 'nav.leaves', capability: 'leaves.view' },
  { key: 'nav.services', capability: 'documents.generate' },
  { key: 'nav.records', capability: RECORDS_CAP },
  { key: 'nav.permits', capability: 'permits.view' },
  { key: 'nav.vehicles', capability: 'vehicles.view' },
  { key: 'nav.assets', capability: 'store.view' },
  { key: 'access.permissions.pages.settings', capability: 'settings.view' },
  { key: 'access.permissions.pages.expiry', capability: 'expiry.view' },
]

const MIRROR_MOBILE_QUERY = '(max-width: 759px)'

function userLabel(user: AdminUserRead): string {
  return (user.display_name || user.name_en || user.email.split('@')[0]) ?? user.email
}

function initialsOf(user: AdminUserRead): string {
  const parts = userLabel(user).trim().split(/\s+/).filter(Boolean)
  return (parts[0]?.[0] ?? user.email[0] ?? '?') + (parts[1]?.[0] ?? '')
}

function roleTone(role: AdminUserRead['role']): string {
  if (role === 'admin') return 'bg-accent-soft text-accent'
  if (role === 'manager') return 'bg-info-soft text-info'
  return 'bg-surface-tinted text-muted-foreground'
}

function useMirrorMobile(): boolean {
  const [mobile, setMobile] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(MIRROR_MOBILE_QUERY).matches,
  )
  useEffect(() => {
    const media = window.matchMedia(MIRROR_MOBILE_QUERY)
    const update = (): void => setMobile(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  return mobile
}

function withChanges(current: UserPermissionRead, changes: readonly PermissionChange[]): UserPermissionRead {
  const overrides = { ...current.overrides }
  for (const { capability, effect } of changes) {
    if (effect === null) delete overrides[capability]
    else overrides[capability] = effect
  }
  const effective = applyPermissionChanges(new Set(current.effective), changes, new Set(current.role_defaults))
  return { ...current, effective: [...effective], overrides }
}

function MirrorDevice({
  user,
  roleLabel,
  hiddenCount,
  pages,
  services,
  categories,
  showCreation,
  showRecords,
  expanded,
  mobile,
  onExpandedChange,
}: {
  user: AdminUserRead
  roleLabel: string
  hiddenCount: number
  pages: BlueprintItem[]
  services: BlueprintItem[]
  categories: BlueprintItem[]
  showCreation: boolean
  showRecords: boolean
  expanded: boolean
  mobile: boolean
  onExpandedChange: (expanded: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const content = (
    <aside
      data-testid="mirror-device"
      aria-label={t('access.permissions.mirror.viewingAs', { name: userLabel(user) })}
      className={cn(
        'mirror-device flex flex-col rounded-[1.9rem] bg-primary p-2 text-primary-foreground shadow-xl min-[900px]:sticky min-[900px]:top-4 min-[900px]:self-start',
        mobile &&
          'fixed inset-x-3 z-[45] max-h-[min(68vh,620px)] shadow-2xl bottom-[calc(var(--mobile-dock-h,calc(3.5rem+var(--safe-bottom)))+0.5rem)] md:bottom-4',
      )}
    >
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[1.4rem] bg-primary text-primary-foreground">
      {mobile ? (
        <button
          type="button"
          className="flex min-h-12 w-full items-center gap-3 border-b border-primary-foreground/15 px-4 py-2 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-foreground"
          aria-expanded={expanded}
          aria-controls="mirror-device-screen"
          onClick={() => onExpandedChange(!expanded)}
        >
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-foreground/10 text-[0.78em] font-bold">
            {initialsOf(user)}
          </span>
          <span className="min-w-0 flex-1">
            <bdi className="block truncate text-[0.82em] font-semibold" dir="auto">
              {t('access.permissions.mirror.viewingAs', { name: userLabel(user) })}
            </bdi>
            <span className="block text-[0.7em] text-primary-foreground">
              {roleLabel} · {t('access.permissions.mirror.hiddenCount', { count: hiddenCount })}
            </span>
          </span>
          <ChevronDown
            className={cn(
              'h-4 w-4 transition-transform motion-reduce:transition-none',
              expanded && 'rotate-180',
            )}
            strokeWidth={1.8}
            aria-hidden
          />
        </button>
      ) : (
        <div className="flex items-center gap-3 border-b border-primary-foreground/15 px-5 py-4">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-primary-foreground/10 text-sm font-bold">
            {initialsOf(user)}
          </span>
          <span className="min-w-0">
            <bdi className="block truncate text-[0.86em] font-semibold" dir="auto">
              {t('access.permissions.mirror.viewingAs', { name: userLabel(user) })}
            </bdi>
            <span className="block text-[0.72em] text-primary-foreground">
              {roleLabel} · {t('access.permissions.mirror.hiddenCount', { count: hiddenCount })}
            </span>
          </span>
        </div>
      )}

      {!mobile || expanded ? (
        <div
          id="mirror-device-screen"
          className={cn(
            'max-h-[calc(100dvh-8rem)] space-y-5 overflow-y-auto p-4',
            mobile && 'min-h-0 flex-1',
          )}
        >
          <section data-mirror-region="page">
            <h3 className="mb-2 text-[0.68em] font-semibold uppercase tracking-[0.08em] text-primary-foreground">
              {t('access.permissions.mirror.blueprintPages')}
            </h3>
            <div className="flex flex-wrap gap-1.5">
              {pages.map((page) => (
                <span key={page.id} className="rounded-md bg-primary-foreground/10 px-2 py-1 text-[0.68em]">
                  {page.label}
                </span>
              ))}
            </div>
          </section>

          {showCreation || services.length > 0 ? (
            <section data-mirror-region="service">
              <div className="mb-2 flex items-center justify-between gap-3 text-[0.68em] font-semibold uppercase tracking-[0.08em] text-primary-foreground">
                <h3>{t('access.permissions.mirror.blueprintServices')}</h3>
                <span>{t('access.permissions.mirror.availableCount', { count: services.length })}</span>
              </div>
              {services.length === 0 ? (
                <p className="text-[0.7em] text-primary-foreground">
                  {t('access.permissions.mirror.nothingVisible')}
                </p>
              ) : (
                <div className="grid grid-cols-2 gap-2">
                  {services.map((service) => (
                    <span
                      key={service.id}
                      className="rounded-lg border border-primary-foreground/10 bg-primary-foreground/10 px-2.5 py-2 text-[0.7em]"
                    >
                      {service.artwork ? (
                        <ServiceArtwork
                          artwork={service.artwork}
                          size="inline"
                          className="me-1 align-text-bottom"
                        />
                      ) : (
                        <span className="me-1" aria-hidden>{service.glyph}</span>
                      )}
                      <bdi dir="auto">{service.label}</bdi>
                    </span>
                  ))}
                </div>
              )}
            </section>
          ) : null}

          {showRecords ? (
            <section data-mirror-region="category">
              <h3 className="mb-2 text-[0.68em] font-semibold uppercase tracking-[0.08em] text-primary-foreground">
                {t('access.permissions.mirror.blueprintCategories')}
              </h3>
              {categories.length === 0 ? (
                <p className="text-[0.7em] text-primary-foreground">
                  {t('access.permissions.mirror.nothingVisible')}
                </p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {categories.map((category) => (
                    <span key={category.id} className="rounded-full border border-primary-foreground/15 px-2.5 py-1 text-[0.68em]">
                      <bdi dir="auto">{category.label}</bdi>
                    </span>
                  ))}
                </div>
              )}
            </section>
          ) : null}

          {showCreation ? (
            <section>
              <h3 className="mb-2 text-[0.68em] font-semibold uppercase tracking-[0.08em] text-primary-foreground">
                {t('access.permissions.mirror.quickActions')}
              </h3>
              {services.length === 0 ? (
                <p className="text-[0.7em] text-primary-foreground">
                  {t('access.permissions.mirror.nothingVisible')}
                </p>
              ) : (
                <div className="grid grid-cols-3 gap-1.5">
                  {services.slice(0, 6).map((service) => (
                    <span key={service.id} className="rounded-md bg-primary-foreground/10 px-2 py-1.5 text-center text-[0.64em]">
                      {service.artwork ? (
                        <ServiceArtwork
                          artwork={service.artwork}
                          size="row"
                          className="mx-auto mb-0.5"
                        />
                      ) : (
                        <span className="block text-base" aria-hidden>{service.glyph}</span>
                      )}
                      <bdi dir="auto">{service.label}</bdi>
                    </span>
                  ))}
                </div>
              )}
            </section>
          ) : null}
        </div>
      ) : null}
      </div>
    </aside>
  )

  if (!mobile) return content
  return createPortal(
    <div dir={document.documentElement.dir || 'ltr'} data-print-hide>
      {content}
    </div>,
    document.body,
  )
}

function RequestStrip({
  requests,
  catalog,
  decidingId,
  onDecide,
}: {
  requests: PermissionRequestRead[]
  catalog: Pick<CapabilityCatalog, 'byId'>
  decidingId: number | null
  onDecide: (id: number, userId: number, decision: 'permanent' | 'refused') => void
}): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  if (requests.length === 0) return null
  const formatter = new Intl.DateTimeFormat(i18n.language, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })
  return (
    <div className="border-t border-warning/25 bg-warning-soft px-4 py-3 text-foreground">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <strong className="text-[0.82em]">{t('access.permissions.mirror.requestedAccess')}</strong>
        <Link
          to="/access-requests?tab=permission-requests"
          className="inline-flex min-h-11 items-center rounded-sm px-2 text-[0.72em] font-medium text-warning underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('access.permReq.tab')}
        </Link>
      </div>
      <div className="space-y-2">
        {requests.map((request) => {
          const text = localizeCapability(
            catalog.byId.get(request.capability),
            request.capability,
            i18n.language,
          )
          return (
            <div
              key={request.id}
              className="flex flex-col gap-2 rounded-lg bg-surface/70 p-3 sm:flex-row sm:items-center"
            >
              <span className="min-w-0 flex-1">
                <bdi className="block text-[0.82em] font-semibold" dir="auto">
                  {text.label}
                </bdi>
                {text.description ? (
                  <bdi className="block text-[0.72em] text-muted-foreground" dir="auto">
                    {text.description}
                  </bdi>
                ) : null}
                <span className="block font-mono text-[0.68em] text-muted-foreground">
                  {formatter.format(new Date(request.created_at))}
                </span>
              </span>
              <span className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={decidingId !== null}
                  onClick={() => onDecide(request.id, request.user_id, 'permanent')}
                  className="min-h-11 rounded-full bg-primary px-4 text-[0.78em] font-semibold text-primary-foreground hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {t('access.permReq.grantPermanent')}
                </button>
                <button
                  type="button"
                  disabled={decidingId !== null}
                  onClick={() => onDecide(request.id, request.user_id, 'refused')}
                  className="min-h-11 rounded-full border border-accent/30 bg-surface px-4 text-[0.78em] font-semibold text-accent hover:bg-accent-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  {t('access.permissions.mirror.refuse')}
                </button>
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** Unsaved edits belong to the administrator who made them, not to the next account. */
export function PermissionsPage(): React.JSX.Element {
  return <PermissionsWorkspace key={useAuth().user?.id} />
}

function PermissionsWorkspace(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedUserParam = searchParams.get('user')
  const requestedUserId = requestedUserParam === null ? null : Number(requestedUserParam)
  const [mirrorExpanded, setMirrorExpanded] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [peopleOpen, setPeopleOpen] = useState(true)
  const [peopleQuery, setPeopleQuery] = useState('')
  const [decidingId, setDecidingId] = useState<number | null>(null)
  const mobile = useMirrorMobile()
  const isAr = i18n.language.startsWith('ar')
  const capabilityCatalog = useCapabilityCatalog()

  const usersRead = useKeptRead(authUsersQuery)
  const templatesQuery = useQuery({
    queryKey: ['templates'],
    queryFn: api.listTemplates,
    staleTime: Infinity,
  })
  const requestsRead = useKeptRead(permissionRequestsQuery)

  const users = useMemo(
    () => (usersRead.data ?? []).filter((user) => user.status === 'active'),
    [usersRead.data],
  )
  // The rail filter narrows who is listed, never who is being edited: the
  // selection lives in `?user=` so a filtered-out person keeps their workspace.
  const filteredUsers = useMemo(() => {
    const needle = peopleQuery.trim().toLowerCase()
    if (!needle) return users
    return users.filter((user) => userLabel(user).toLowerCase().includes(needle))
  }, [peopleQuery, users])
  const selectedUser =
    requestedUserId === null
      ? (users.find((user) => user.role !== 'admin') ?? null)
      : (users.find(
          (user) => user.id === requestedUserId && user.role !== 'admin',
        ) ?? null)
  const requestedAdmin =
    requestedUserId !== null &&
    users.some((user) => user.id === requestedUserId && user.role === 'admin')
  const requestedUserMissing =
    requestedUserParam !== null &&
    (usersRead.data ?? []).length > 0 &&
    selectedUser == null &&
    !requestedAdmin
  const selectedId = selectedUser?.id ?? null
  const permissionWritesPending =
    useIsMutating({ mutationKey: ['user-permission-write', selectedId] }) > 0

  const permissionsRead = useKeptRead({
    ...userPermissionsQuery(selectedUser?.id ?? 0),
    enabled: selectedUser != null,
  })
  const permissions = permissionsRead.data
  const placeDrafts = useDrafts<EmployeePlace[] | null>()
  const scopeDrafts = useDrafts<ScopeDraft>()
  // An outage keeps unsaved edits. A refusal ends them all; a person who no longer exists, theirs.
  const personGone = permissionsRead.query.error instanceof ApiError && permissionsRead.query.error.status === 404
  if (usersRead.refused || capabilityCatalog.refused || (permissionsRead.refused && !personGone)) {
    if (placeDrafts.ids.length > 0) placeDrafts.clear()
    if (scopeDrafts.ids.length > 0) scopeDrafts.clear()
  } else if (personGone && selectedId !== null) {
    if (placeDrafts.of(selectedId).value !== undefined) placeDrafts.of(selectedId).set(undefined)
    if (scopeDrafts.of(selectedId).value !== undefined) scopeDrafts.of(selectedId).set(undefined)
  }
  // What is saved for everyone with a scope draft, as last read; the open editor asks.
  const scopedIds = scopeDrafts.ids
  const savedScopes = useQueries({ queries: scopedIds.map((id) => ({ ...workforceScopesQuery(id), enabled: false })) })
  const scopedAccess = useQueries({ queries: scopedIds.map((id) => ({ ...userPermissionsQuery(id), enabled: false })) })
  /** Marked exactly when their editor offers Save. */
  const unsaved = (user: AdminUserRead): boolean => {
    const places = placeDrafts.of(user.id).value
    if (places !== undefined && canLimitEmployees(user.role) && !samePlaces(places, user.employee_places)) return true
    const at = scopedIds.indexOf(user.id)
    return at !== -1 && scopeChanged(scopeDrafts.of(user.id).value, savedScopes[at]?.data) &&
      hasWorkforceScope(user, new Set(scopedAccess[at]?.data?.effective))
  }
  const effective = useMemo(() => new Set(permissions?.effective ?? []), [permissions?.effective])
  const access = useMemo<AccessState | null>(
    () =>
      permissions
        ? {
            effective: new Set(permissions.effective),
            roleDefaults: new Set(permissions.role_defaults),
            ceiling: permissions.ceiling === null ? null : new Set(permissions.ceiling),
          }
        : null,
    [permissions],
  )

  const templatesById = useMemo(() => {
    const byId: Record<string, TemplateMeta> = {}
    for (const template of templatesQuery.data?.items ?? []) byId[template.id] = template
    return byId
  }, [templatesQuery.data?.items])

  const pageItems = useMemo<BlueprintItem[]>(
    () =>
      PAGE_BLUEPRINT.map((page) => ({
        id: page.capability ?? 'dashboard',
        capability: page.capability,
        label: t(page.key),
        locked: page.locked,
      })),
    [t],
  )
  // The preview's tiles: feature-minted forms (vehicle fines/accidents) have none.
  const serviceItems = useMemo<BlueprintItem[]>(() => {
    const ids: string[] = [...QUICK_ACTION_IDS]
    for (const template of templatesQuery.data?.items ?? []) {
      if (!template.feature_minted && !ids.includes(template.id)) ids.push(template.id)
    }
    return ids.map((id) => {
      const template = templatesById[id]
      return {
        id,
        capability: `books.service.${id}`,
        label: (isAr ? template?.name_ar : template?.name_en) || id,
        glyph: emojiForTemplate(id),
        artwork: artworkForTemplate(id),
      }
    })
  }, [isAr, templatesById, templatesQuery.data?.items])
  const dutyTransferItem: BlueprintItem = {
    id: 'duty-transfer',
    capability: 'documents.duty_transfer',
    label: t('access.permissions.mirror.dutyTransfer'),
    artwork: 'duty-locations',
  }
  const fridayDutyItem: BlueprintItem = {
    id: 'friday-duty',
    capability: null,
    label: t('fridayDuty.title'),
    artwork: 'friday-duty',
  }
  const dutyCoverItem: BlueprintItem = {
    id: 'temporary-duty-cover',
    capability: null,
    label: t('dutyLocations.cover.title'),
    artwork: 'duty-resumption',
  }
  const categoryItems = useMemo<BlueprintItem[]>(
    () =>
      capabilityCatalog.entries
        .filter((entry) => entry.id.startsWith('books.category.'))
        .map((entry) => {
          const { label } = localizeCapability(entry, entry.id, i18n.language)
          return {
            id: entry.id.slice('books.category.'.length),
            capability: entry.id,
            label,
          }
        }),
    [capabilityCatalog.entries, i18n.language],
  )
  const hasFridayDuty = FRIDAY_DUTY_READ_CAPS.some((capability) => effective.has(capability))
  const hasDutyCover = DUTY_COVER_READ_CAPS.some((capability) => effective.has(capability))
  const editableItems = [
    ...pageItems.filter((item) => !item.locked),
    ...serviceItems,
    dutyTransferItem,
    ...categoryItems,
  ]
  const hiddenCount = permissions
    ? editableItems.reduce(
        (count, item) => count + (item.capability && !effective.has(item.capability) ? 1 : 0),
        0,
      )
    : 0
  const canViewRecords = effective.has(RECORDS_CAP)
  const canCreateRecords = canOpenPapers((id) => effective.has(id)) && effective.has('documents.generate')
  const visiblePages = pageItems.filter(
    (item) => item.locked || (item.capability != null && effective.has(item.capability)),
  )
  const visibleServices = [
    ...(canCreateRecords
      ? [
          ...serviceItems.filter(
            (item) => item.capability != null && effective.has(item.capability),
          ),
          ...(effective.has('documents.duty_transfer') && effective.has('books.service.General Book')
            ? [dutyTransferItem]
            : []),
        ]
      : []),
    ...(hasFridayDuty ? [fridayDutyItem] : []),
    ...(hasDutyCover ? [dutyCoverItem] : []),
  ]
  const visibleCategories = canViewRecords
    ? categoryItems.filter(
        (item) => item.capability != null && effective.has(item.capability),
      )
    : []
  const selectedRequests = (requestsRead.data ?? []).filter(
    (request) => request.user_id === selectedUser?.id && request.status === 'pending',
  )

  const saveMutation = useMutation({
    mutationKey: ['user-permission-write', selectedId],
    scope: { id: `user-permission-write:${selectedId ?? 'none'}` },
    mutationFn: ({ userId, changes }: { userId: number; changes: PermissionChange[] }) =>
      api.setUserPermissionsBulk(userId, changes),
    onMutate: async ({ userId, changes }) => {
      const queryKey = ['user-permissions', userId] as const
      await queryClient.cancelQueries({ queryKey })
      const previous = queryClient.getQueryData<UserPermissionRead>(queryKey)
      if (previous) queryClient.setQueryData(queryKey, withChanges(previous, changes))
      return { previous, queryKey }
    },
    onError: (error, _variables, context) => {
      // Not when a refusal emptied it meanwhile.
      if (context?.previous) queryClient.setQueryData<UserPermissionRead>(context.queryKey, (current) => current && context.previous)
      if (context && lostAccess(error)) void queryClient.invalidateQueries({ queryKey: context.queryKey })
      toast.error(
        typeof error === 'object' && error !== null && 'code' in error
          ? apiErrorMessage(error)
          : t('access.permissions.saveError'),
      )
    },
    onSuccess: (data, variables) => {
      queryClient.setQueryData(['user-permissions', variables.userId], data)
    },
  })

  const decideMutation = useMutation({
    mutationFn: ({
      id,
      decision,
    }: {
      id: number
      userId: number
      decision: 'permanent' | 'refused'
    }) => api.decidePermissionRequest(id, { decision }),
    onMutate: ({ id }) => setDecidingId(id),
    onError: () => toast.error(t('access.permissions.saveError')),
    onSettled: (_data, _error, variables) => {
      setDecidingId(null)
      void queryClient.invalidateQueries({ queryKey: ['permission-requests'] })
      void queryClient.invalidateQueries({
        queryKey: ['user-permissions', variables.userId],
      })
    },
  })

  const stale = [
    ...(usersRead.refreshFailed ? [usersRead.query] : []),
    ...(permissionsRead.refreshFailed ? [permissionsRead.query] : []),
    ...(capabilityCatalog.refreshFailed ? [capabilityCatalog] : []),
  ]

  const selectUser = (user: AdminUserRead): void => {
    if (user.role === 'admin') return
    setSearchParams({ user: String(user.id) }, { replace: true })
  }

  if (usersRead.query.isLoading) {
    return (
      <div className="flex flex-1 flex-col overflow-auto bg-background p-6">
        <Skeleton className="mx-auto h-10 w-full max-w-[1280px]" />
        <Skeleton className="mx-auto mt-5 h-[520px] w-full max-w-[1280px] rounded-2xl" />
      </div>
    )
  }

  if (usersRead.failed) {
    return (
      <div className="flex flex-1 items-center justify-center bg-background p-8">
        <EmptyState message={t('access.permissions.loadError')} />
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[1280px] flex-1 px-4 pb-24 pt-5 sm:px-8 sm:pb-12">
        <header className="mb-5">
          <h1 className="text-[1.7em] font-bold tracking-tight text-foreground">
            {t('access.permissions.mirror.title')}
          </h1>
          <p className="mt-1 max-w-[72ch] text-[0.86em] leading-relaxed text-muted-foreground">
            {t('access.permissions.mirror.help')}
          </p>
        </header>
        {stale.length > 0 ? (
          <DashboardAlert
            className="mb-4"
            message={t('common.refreshFailed')}
            onRetry={() => stale.forEach((read) => void read.refetch())}
          />
        ) : null}
        <div className="grid grid-cols-1 gap-4 min-[1100px]:gap-6 min-[1100px]:[grid-template-columns:280px_minmax(0,1fr)]">
          <aside
            aria-label={t('access.permissions.mirror.people')}
            className="rounded-2xl border border-hairline bg-surface p-4 min-[1100px]:sticky min-[1100px]:top-4 min-[1100px]:self-start"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[0.7em] font-semibold uppercase tracking-[0.08em] rtl:tracking-normal text-muted-foreground">
                {t('access.permissions.mirror.people')}
              </h2>
              <button
                type="button"
                aria-label={t('access.permissions.mirror.people')}
                aria-expanded={peopleOpen}
                aria-controls="permissions-people-list"
                onClick={() => setPeopleOpen((value) => !value)}
                className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring min-[1100px]:hidden"
              >
                <ChevronDown
                  className={cn(
                    'h-4 w-4 transition-transform motion-reduce:transition-none',
                    peopleOpen && 'rotate-180',
                  )}
                  strokeWidth={1.8}
                  aria-hidden
                />
              </button>
            </div>

            <div
              id="permissions-people-list"
              className={cn('mt-2.5', !peopleOpen && 'hidden min-[1100px]:block')}
            >
              <div className="flex min-h-11 items-center gap-2 rounded-lg border border-border bg-surface px-2.5 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/10">
                <Search
                  className="h-4 w-4 shrink-0 text-muted-foreground"
                  strokeWidth={1.8}
                  aria-hidden
                />
                <input
                  value={peopleQuery}
                  onChange={(event) => setPeopleQuery(event.target.value)}
                  placeholder={t('access.permissions.mirror.searchPeople')}
                  aria-label={t('access.permissions.mirror.searchPeople')}
                  className="min-w-0 flex-1 bg-transparent text-[0.82em] outline-none placeholder:text-muted-foreground"
                />
              </div>

              {filteredUsers.length === 0 ? (
                <p role="status" className="px-1 py-4 text-[0.78em] text-muted-foreground">
                  {t('common.noResults')}
                </p>
              ) : (
                <div
                  role="group"
                  aria-label={t('access.permissions.mirror.pickUser')}
                  className="mt-2 flex flex-col gap-1.5 min-[1100px]:max-h-[min(60vh,32rem)] min-[1100px]:overflow-y-auto min-[1100px]:[scrollbar-width:thin]"
                >
                  {filteredUsers.map((user) => {
                    const selected = user.id === selectedUser?.id
                    const adminUser = user.role === 'admin'
                    return (
                      <button
                        key={user.id}
                        type="button"
                        disabled={adminUser}
                        onClick={() => selectUser(user)}
                        aria-pressed={selected}
                        title={adminUser ? t('access.permissions.mirror.adminNote') : undefined}
                        className={cn(
                          'flex min-h-12 w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                          selected
                            ? 'border-primary bg-primary-soft'
                            : 'border-transparent hover:border-border hover:bg-surface-tinted',
                          adminUser && 'cursor-not-allowed opacity-60',
                        )}
                      >
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary text-[0.72em] font-bold text-primary-foreground">
                          {initialsOf(user)}
                        </span>
                        <span className="min-w-0 flex-1">
                          <bdi
                            className="block truncate text-[0.82em] font-semibold text-foreground"
                            dir="auto"
                          >
                            {userLabel(user)}
                          </bdi>
                          <span
                            className={cn(
                              'mt-0.5 inline-flex rounded-full px-2 py-0.5 text-[0.62em] font-semibold',
                              roleTone(user.role),
                            )}
                          >
                            {t(`access.roleName.${user.role}`)}
                          </span>
                          {unsaved(user) ? (
                            <span className="ms-1.5 text-xs text-warning">{t('access.permissions.unsaved')}</span>
                          ) : null}
                          {adminUser ? (
                            <span className="ms-1 text-[0.62em] text-muted-foreground">
                              {t('access.permissions.mirror.adminNote')}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              <p className="mt-2.5 border-t border-hairline pt-2.5 text-[0.7em] text-muted-foreground">
                {t('access.permissions.mirror.peopleCount', { count: users.length })}
              </p>
            </div>
          </aside>

          <div className="min-w-0">
            {!selectedUser ? (
              requestedAdmin ? (
                <EmptyState
                  icon={ShieldCheck}
                  message={t('access.permissions.mirror.adminNote')}
                />
              ) : requestedUserMissing ? (
                <div className="flex flex-col items-center gap-3">
                  <EmptyState
                    icon={ShieldCheck}
                    message={t('access.permissions.mirror.userNotFound')}
                  />
                  <Link
                    to="/access-requests"
                    className="inline-flex min-h-11 items-center rounded-full border border-hairline bg-surface px-4 text-[0.82em] font-medium text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {t('access.title')}
                  </Link>
                </div>
              ) : (
                <EmptyState icon={ShieldCheck} message={t('access.permissions.empty')} />
              )
            ) : permissionsRead.failed || (capabilityCatalog.status === 'error' && !capabilityCatalog.refreshFailed) ? (
              <EmptyState message={t('access.permissions.loadError')} />
            ) : permissionsRead.query.isLoading || !permissions || capabilityCatalog.status === 'loading' ? (
              <Skeleton className="h-[520px] w-full rounded-2xl" />
            ) : (
              <>
                <section
                  className="relative rounded-2xl border border-hairline bg-surface shadow-sm"
                >
                  <div className="flex flex-col gap-3 border-b border-hairline px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary text-[0.74em] font-bold text-primary-foreground">
                        {initialsOf(selectedUser)}
                      </span>
                      <span className="min-w-0">
                        <bdi
                          className="block truncate text-[0.84em] font-semibold text-foreground"
                          dir="auto"
                        >
                          {userLabel(selectedUser)}
                        </bdi>
                        <span
                          className={cn(
                            'mt-0.5 inline-flex rounded-full px-2 py-0.5 text-[0.62em] font-semibold',
                            roleTone(selectedUser.role),
                          )}
                        >
                          {t(`access.roleName.${selectedUser.role}`)}
                        </span>
                      </span>
                    </div>
                    <span
                      className={cn(
                        'shrink-0 self-start rounded-full px-3 py-1.5 text-[0.72em] sm:self-auto',
                        hiddenCount > 0
                          ? 'bg-accent-soft text-accent'
                          : 'bg-surface-tinted text-muted-foreground',
                      )}
                    >
                      <strong className="font-mono">{hiddenCount}</strong>{' '}
                      {t('access.permissions.mirror.hiddenLabel', { count: hiddenCount })}
                    </span>
                  </div>

                  <div className="p-5 sm:p-6">
                    <EmployeePlacesSection
                      key={`places-${selectedUser.id}`}
                      user={selectedUser}
                      seesEmployeesPage={effective.has('employees.view')}
                      draft={placeDrafts.of(selectedUser.id)}
                    />
                    <WorkforceScopeSection user={selectedUser} effective={effective} draft={scopeDrafts.of(selectedUser.id)} />
                    {access ? (
                      <ServicePermissionsEditor
                        key={selectedUser.id}
                        access={access}
                        catalog={capabilityCatalog.entries}
                        templates={templatesQuery.data?.items ?? []}
                        saving={permissionWritesPending}
                        onChange={(changes) => saveMutation.mutate({ userId: selectedUser.id, changes })}
                      />
                    ) : null}
                  </div>
                  <RequestStrip
                    requests={selectedRequests}
                    catalog={capabilityCatalog}
                    decidingId={decidingId}
                    onDecide={(id, userId, decision) => decideMutation.mutate({ id, userId, decision })}
                  />

                  {!mobile ? (
                    <div className="border-t border-hairline px-4 py-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="inline-flex min-w-0 items-center gap-2 text-[0.74em] text-muted-foreground">
                          <Eye className="h-4 w-4 shrink-0" strokeWidth={1.7} aria-hidden />
                          <bdi className="truncate" dir="auto">
                            {t('access.permissions.mirror.viewingAs', {
                              name: userLabel(selectedUser),
                            })}
                          </bdi>
                        </span>
                        <button
                          type="button"
                          aria-expanded={previewOpen}
                          aria-controls="permissions-mirror-preview"
                          onClick={() => setPreviewOpen((value) => !value)}
                          className="inline-flex min-h-9 shrink-0 items-center rounded-full border border-hairline bg-surface-tinted px-3.5 text-[0.74em] font-medium text-primary transition-colors hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {previewOpen
                            ? t('access.permissions.mirror.closePreview')
                            : t('access.permissions.mirror.openPreview')}
                        </button>
                      </div>

                      {previewOpen ? (
                        <div id="permissions-mirror-preview" className="mt-3">
                          <MirrorDevice
                            user={selectedUser}
                            roleLabel={t(`access.roleName.${selectedUser.role}`)}
                            hiddenCount={hiddenCount}
                            pages={visiblePages}
                            services={visibleServices}
                            categories={visibleCategories}
                            showCreation={canCreateRecords}
                            showRecords={canViewRecords}
                            expanded
                            mobile={false}
                            onExpandedChange={() => {}}
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                </section>

                {mobile ? (
                  <MirrorDevice
                    user={selectedUser}
                    roleLabel={t(`access.roleName.${selectedUser.role}`)}
                    hiddenCount={hiddenCount}
                    pages={visiblePages}
                    services={visibleServices}
                    categories={visibleCategories}
                    showCreation={canCreateRecords}
                    showRecords={canViewRecords}
                    expanded={mirrorExpanded}
                    mobile
                    onExpandedChange={setMirrorExpanded}
                  />
                ) : null}
              </>
            )}
          </div>

        </div>
      </div>
    </div>
  )
}

export default PermissionsPage
