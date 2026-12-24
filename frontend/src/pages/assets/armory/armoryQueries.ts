import { useEffect, useRef } from 'react'
import { type QueryClient, type QueryKey, useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'

import {
  api, ApiError, apiErrorMessage,
  type ArmoryGuardFilters, type ArmoryHandingCreate, type ArmoryItemCreate, type ArmoryItemFilters, type ArmoryItemUpdate,
  type ArmoryPaperFilters, type ArmoryPeopleFilters, type ArmoryQualificationUpsert, type ArmoryReceiptCreate,
  type ArmoryReturnCreate, type ArmorySafeUpdate, type ArmorySafeWrite, type ArmorySerialMovementCreate, type ArmorySerialRegistrationCreate,
} from '@/lib/api'
import { ARMORY_EDIT_CAP, ARMORY_QUERY_KEY, ARMORY_VIEW_CAP } from '@/lib/armory'
import { useAuth } from '@/lib/authContext'
import i18n from '@/lib/i18n'
import { useCapabilities } from '@/lib/useCapabilities'

/** Principal (user id) every Armory read is bound to; `null` before sign-in. */
type Principal = number | null

/** Every Armory key starts with `['armory', principal]`, so one prefix clears or refreshes them all. */
export const armoryKeys = {
  all: ARMORY_QUERY_KEY,
  principal: (principal: Principal) => [...ARMORY_QUERY_KEY, principal] as const,
  safes: (p: Principal) => [...ARMORY_QUERY_KEY, p, 'safes'] as const,
  items: (p: Principal, filters: ArmoryItemFilters = {}) => [...ARMORY_QUERY_KEY, p, 'items', filters] as const,
  item: (p: Principal, itemId: number | null, safeId: number | null) => [...ARMORY_QUERY_KEY, p, 'item', itemId, safeId] as const,
  papers: (p: Principal, filters: ArmoryPaperFilters = {}) => [...ARMORY_QUERY_KEY, p, 'papers', filters] as const,
  paper: (p: Principal, paperId: number | null) => [...ARMORY_QUERY_KEY, p, 'paper', paperId] as const,
  people: (p: Principal, filters: ArmoryPeopleFilters) => [...ARMORY_QUERY_KEY, p, 'people', filters] as const,
  guards: (p: Principal, filters: ArmoryGuardFilters = {}) => [...ARMORY_QUERY_KEY, p, 'guards', filters] as const,
  guard: (p: Principal, employeeId: string | null) => [...ARMORY_QUERY_KEY, p, 'guard', employeeId] as const,
}

/** Refreshes every live Armory read. */
export function invalidateArmoryQueries(client: QueryClient): Promise<void> {
  return client.invalidateQueries({ queryKey: ARMORY_QUERY_KEY })
}

/** A 401/403 answer means the cached payload must not stay on screen. */
export function isArmoryAccessError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403)
}

/** No clear answer to a write (network loss, a proxy error): it may have been saved. */
export function isArmoryOutcomeUnknown(error: unknown): boolean {
  return error instanceof ApiError ? error.status >= 500 || error.status < 400 : Boolean(error)
}

export interface ArmoryAccess {
  principal: Principal
  canView: boolean
  /** Writes require both capabilities. */
  canEdit: boolean
  /** Capabilities still loading: render nothing protected, start no request. */
  isLoading: boolean
}

export function useArmoryAccess(): ArmoryAccess {
  const { user } = useAuth()
  const { has, isLoading } = useCapabilities()
  const canView = has(ARMORY_VIEW_CAP)
  return { principal: user?.id ?? null, canView, canEdit: canView && has(ARMORY_EDIT_CAP), isLoading }
}

/**
 * Drops every cached Armory read when view is lost or the signed-in principal
 * changes. Mount once at the Armory route (and any surface that outlives it).
 * The route guard unmounts the page before a denied render, so the unmount
 * also checks the freshest capability list and clears when view is gone.
 */
export function useArmoryCacheLifecycle(): ArmoryAccess {
  const access = useArmoryAccess()
  const client = useQueryClient()
  const previous = useRef<{ principal: Principal; canView: boolean } | null>(null)
  useEffect(() => {
    const last = previous.current
    previous.current = { principal: access.principal, canView: access.canView }
    if (access.isLoading) return
    if (!access.canView || (last && last.principal !== access.principal)) clearArmoryCache(client)
  }, [access.canView, access.isLoading, access.principal, client])
  useEffect(() => () => {
    const capabilities = client.getQueryData<string[]>(['my-capabilities'])
    if (!capabilities?.includes(ARMORY_VIEW_CAP)) clearArmoryCache(client)
  }, [client])
  return access
}

function clearArmoryCache(client: QueryClient): void {
  void client.cancelQueries({ queryKey: ARMORY_QUERY_KEY })
  client.removeQueries({ queryKey: ARMORY_QUERY_KEY })
}

type Need = 'view' | 'edit'

/** Shared read wrapper: capability-gated, principal-bound, masked and evicted after 401/403. */
function useArmoryQuery<T>(need: Need, key: (principal: Principal) => QueryKey, queryFn: () => Promise<T>, enabled = true): UseQueryResult<T> {
  const access = useArmoryAccess()
  const client = useQueryClient()
  const allowed = (need === 'edit' ? access.canEdit : access.canView) && !access.isLoading && access.principal !== null
  const queryKey = key(access.principal)
  const query = useQuery({ queryKey, queryFn, enabled: allowed && enabled, retry: (count, error) => !isArmoryAccessError(error) && count < 2 })
  const denied = isArmoryAccessError(query.error)
  const serialKey = JSON.stringify(queryKey)
  useEffect(() => {
    if (denied) client.removeQueries({ queryKey: JSON.parse(serialKey) as QueryKey, exact: true })
  }, [client, denied, serialKey])
  if (!denied && allowed) return query
  return { ...query, data: undefined } as UseQueryResult<T>
}

// ── Reads ────────────────────────────────────────────────────────────────────

export function useArmorySafes() {
  return useArmoryQuery('view', p => armoryKeys.safes(p), () => api.listArmorySafes())
}
export function useArmoryItems(filters: ArmoryItemFilters = {}) {
  return useArmoryQuery('view', p => armoryKeys.items(p, filters), () => api.listArmoryItems(filters))
}
export function useArmoryItem(itemId: number | null, safeId: number | null) {
  return useArmoryQuery('view', p => armoryKeys.item(p, itemId, safeId), () => api.getArmoryItem(itemId as number, safeId ?? undefined), itemId !== null)
}
/** Serials and batches of several items in one safe, sharing `useArmoryItem`'s cache and eviction. */
export function useArmoryItemDetails(itemIds: readonly number[], safeId: number | null) {
  const access = useArmoryAccess()
  const client = useQueryClient()
  const allowed = access.canView && !access.isLoading && access.principal !== null && safeId !== null
  const details = useQueries({
    queries: itemIds.map(itemId => ({
      queryKey: armoryKeys.item(access.principal, itemId, safeId),
      queryFn: () => api.getArmoryItem(itemId, safeId ?? undefined),
      enabled: allowed,
      retry: (count: number, error: Error) => !isArmoryAccessError(error) && count < 2,
    })),
    combine: results => results.map(({ data, error, isError, refetch }) => (
      { data: allowed && !isArmoryAccessError(error) ? data : undefined, error, isError, refetch }
    )),
  })
  const deniedKeys = JSON.stringify(itemIds.filter((_, index) => isArmoryAccessError(details[index]?.error)).map(itemId => armoryKeys.item(access.principal, itemId, safeId)))
  useEffect(() => {
    for (const queryKey of JSON.parse(deniedKeys) as QueryKey[]) client.removeQueries({ queryKey, exact: true })
  }, [client, deniedKeys])
  return details
}
export function useArmoryPapers(filters: ArmoryPaperFilters = {}) {
  return useArmoryQuery('view', p => armoryKeys.papers(p, filters), () => api.listArmoryPapers(filters))
}
export function useArmoryPaper(paperId: number | null) {
  return useArmoryQuery('view', p => armoryKeys.paper(p, paperId), () => api.getArmoryPaper(paperId as number), paperId !== null)
}
/** Editor-only people picker. */
export function useArmoryPeople(filters: ArmoryPeopleFilters, enabled = true) {
  return useArmoryQuery('edit', p => armoryKeys.people(p, filters), () => api.listArmoryPeople(filters), enabled)
}
export function useArmoryGuards(filters: ArmoryGuardFilters = {}) {
  return useArmoryQuery('view', p => armoryKeys.guards(p, filters), () => api.listArmoryGuards(filters))
}
/** Versioned: `data` is `{ data, etag }`; pass `etag` to `useSaveArmoryQualification`. */
export function useArmoryGuard(employeeId: string | null) {
  return useArmoryQuery('view', p => armoryKeys.guard(p, employeeId), () => api.getArmoryGuard(employeeId as string), employeeId !== null && employeeId !== '')
}

// ── Writes ───────────────────────────────────────────────────────────────────

/**
 * Typed Armory write: refreshes every live Armory read on success. A 403 also
 * refreshes the caller's capabilities, so revoked controls disappear. Without a
 * clear answer the write may be saved, so the reads behind the form refresh too.
 */
export function useArmoryMutation<TData, TVariables>(mutationFn: (variables: TVariables) => Promise<TData>) {
  const client = useQueryClient()
  return useMutation({
    mutationFn,
    retry: false,
    // Offline a paused write would hold the form and save by itself later: fail now instead.
    networkMode: 'always',
    onSuccess: () => invalidateArmoryQueries(client),
    onError: error => {
      if (isArmoryAccessError(error)) void client.invalidateQueries({ queryKey: ['my-capabilities'] })
      else if (isArmoryOutcomeUnknown(error) || armoryErrorRecovery(error) !== 'none') void invalidateArmoryQueries(client)
    },
  })
}

/** Creates a safe, or updates `safe` from the values the keeper saw. */
export function useSaveArmorySafe() {
  return useArmoryMutation(({ safe, body }: { safe: { id: number; seen: ArmorySafeUpdate['seen'] } | null; body: ArmorySafeWrite }) =>
    safe === null ? api.createArmorySafe(body) : api.updateArmorySafe(safe.id, { ...body, seen: safe.seen }))
}
export function useCreateArmoryItem() {
  return useArmoryMutation((body: ArmoryItemCreate) => api.createArmoryItem(body))
}
export function useUpdateArmoryItem() {
  return useArmoryMutation(({ itemId, body }: { itemId: number; body: ArmoryItemUpdate }) => api.updateArmoryItem(itemId, body))
}
export function useRegisterArmorySerials() {
  return useArmoryMutation(({ itemId, body }: { itemId: number; body: ArmorySerialRegistrationCreate }) => api.registerArmorySerials(itemId, body))
}
export function useMoveArmorySerial() {
  return useArmoryMutation(({ serialId, body }: { serialId: number; body: ArmorySerialMovementCreate }) => api.moveArmorySerial(serialId, body))
}
export function useCreateArmoryReceipt() {
  return useArmoryMutation((body: ArmoryReceiptCreate) => api.createArmoryReceipt(body))
}
export function useCreateArmoryHanding() {
  return useArmoryMutation((body: ArmoryHandingCreate) => api.createArmoryHanding(body))
}
export function useCreateArmoryReturn() {
  return useArmoryMutation(({ handingId, body }: { handingId: number; body: ArmoryReturnCreate }) => api.createArmoryReturn(handingId, body))
}
export function useCancelArmoryPaper() {
  return useArmoryMutation(({ paperId, reason }: { paperId: number; reason: string }) => api.cancelArmoryPaper(paperId, reason))
}
export function useUploadArmoryPaperFile() {
  return useArmoryMutation(({ paperId, file, seen }: { paperId: number; file: File; seen: string | null }) => api.uploadArmoryPaperFile(paperId, file, seen))
}
export function useSaveArmoryQualification() {
  return useArmoryMutation(({ employeeId, body, etag }: { employeeId: string; body: ArmoryQualificationUpsert; etag: string }) => api.saveArmoryQualification(employeeId, body, etag))
}

// ── Errors ───────────────────────────────────────────────────────────────────

/**
 * How the UI recovers from an Armory error: `refresh` reloads the stale data
 * behind the open draft, `reload` reloads a versioned record. Never an
 * automatic resubmit.
 */
export type ArmoryRecovery = 'refresh' | 'reload' | 'none'

const RECOVERY: Readonly<Record<string, ArmoryRecovery>> = {
  armory_duplicate_serial: 'refresh', armory_batch_expiry_conflict: 'refresh', armory_insufficient_stock: 'refresh',
  armory_serial_unavailable: 'refresh', armory_stale_return: 'refresh', armory_expired_batch: 'refresh',
  armory_already_voided: 'refresh', armory_void_dependency: 'refresh', armory_write_conflict: 'refresh',
  armory_settled: 'refresh', armory_serial_moved: 'refresh', armory_request_changed: 'refresh',
  armory_record_changed: 'refresh', armory_scan_changed: 'refresh',
  armory_version_mismatch: 'reload',
}

export function armoryErrorRecovery(error: unknown): ArmoryRecovery {
  return error instanceof ApiError && Object.hasOwn(RECOVERY, error.code) ? RECOVERY[error.code] : 'none'
}

/** Translate Armory errors without exposing any server-provided message. */
export function armoryErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return apiErrorMessage(error)
  const { code, status } = error
  if (code.startsWith('ARMORY_PAPER_FILE_')) {
    const reason = code.endsWith('TOO_LARGE') ? 'fileTooLarge' : code.endsWith('EMPTY') ? 'fileEmpty' : 'fileFormat'
    return i18n.t(`assets.armory.errors.${reason}`)
  }
  if (!code.startsWith('armory_')) return i18n.t('errors.generic')
  if (code === 'armory_not_found') {
    const resource = typeof error.details.resource === 'string' ? error.details.resource : ''
    const key = `assets.armory.errors.notFound.${resource}`
    return i18n.t(/^[a-z_]+$/.test(resource) && i18n.exists(key) ? key : 'assets.armory.errors.notFound.generic')
  }
  const camel = code.slice('armory_'.length).replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
  const key = `assets.armory.errors.${camel}`
  if (i18n.exists(key)) return i18n.t(key)
  if (status === 404) return i18n.t('assets.armory.errors.notFound.generic')
  if (status === 412) return i18n.t('assets.armory.errors.versionMismatch')
  if (status === 409) return i18n.t('assets.armory.errors.conflict')
  if (status === 422 || status === 400) return i18n.t('assets.armory.errors.invalidInput')
  return i18n.t('errors.generic')
}
