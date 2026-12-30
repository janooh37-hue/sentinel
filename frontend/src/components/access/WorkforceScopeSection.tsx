import { useEffect, useEffectEvent, useId, useState } from 'react'
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { workforceScopesQuery } from '@/lib/accessQueries'
import {
  api,
  ApiError,
  apiErrorMessage,
  type AdminUserRead,
  type Versioned,
  type WorkforceScopeReplace,
  type WorkforceScopeWrite,
} from '@/lib/api'
import { DUTY_COVER_MANAGE_CAP } from '@/lib/dutyCover'
import { dutyRosterQuery } from '@/lib/dutyRoster'
import { postsForUnit, unitLabel, unitOptions } from '@/lib/dutyUnits'
import { useKeptRead } from '@/lib/keptRead'
import { toast } from '@/lib/toast'
import { lostAccess } from '@/pages/employees/useScopedRead'

import type { Draft } from './useDrafts'

/** Unsaved scope entries, with the version they were made against. */
export interface ScopeDraft extends Versioned<WorkforceScopeReplace> {
  /** Someone else saved another scope meanwhile. */
  conflict?: boolean
}

interface Props {
  user: AdminUserRead
  effective: ReadonlySet<string>
  /** Kept by the parent, so that opening another person keeps it. */
  draft: Draft<ScopeDraft>
}

type LocationScopeKind = Exclude<WorkforceScopeWrite['scope_kind'], 'organization'>

const SELECT_CLASS = 'min-h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

function scopeKey(entry: WorkforceScopeWrite): string {
  return JSON.stringify([entry.scope_kind, entry.department ?? null, entry.duty_unit ?? null, entry.duty_post ?? null])
}

function scopeSetKey(entries: WorkforceScopeWrite[]): string {
  return entries.map(scopeKey).sort().join('\n')
}

/** Whether a draft would change the saved scope: what Save offers, and the list marks. */
// eslint-disable-next-line react-refresh/only-export-components
export function scopeChanged(draft: ScopeDraft | undefined, saved: Versioned<WorkforceScopeReplace> | undefined): boolean {
  return draft !== undefined && scopeSetKey(draft.data.scopes ?? []) !== scopeSetKey(saved?.data.scopes ?? [])
}

/** What a scope is for: seeing people, whose absences follow it too, and managing cover. */
function scopeUses(user: AdminUserRead, effective: ReadonlySet<string>): { viewPeople: boolean; manageCover: boolean } {
  const applies = user.role !== 'admin'
  return {
    viewPeople: applies && ['workforce.people.view', 'leaves.view', 'leaves.edit'].some((cap) => effective.has(cap)),
    manageCover: applies && effective.has(DUTY_COVER_MANAGE_CAP),
  }
}

// eslint-disable-next-line react-refresh/only-export-components
export function hasWorkforceScope(user: AdminUserRead, effective: ReadonlySet<string>): boolean {
  const { viewPeople, manageCover } = scopeUses(user, effective)
  return viewPeople || manageCover
}

export function WorkforceScopeSection({ user, effective, draft }: Props): React.JSX.Element | null {
  const { viewPeople, manageCover } = scopeUses(user, effective)
  if (!(viewPeople || manageCover)) return null
  return <WorkforceScopeEditor key={user.id} userId={user.id} viewPeople={viewPeople} manageCover={manageCover} draft={draft} />
}

function WorkforceScopeEditor({ userId, viewPeople, manageCover, draft: { value: draft, set: setDraft } }: {
  userId: number
  viewPeople: boolean
  manageCover: boolean
  draft: Draft<ScopeDraft>
}): React.JSX.Element {
  const { t } = useTranslation()
  const headingId = useId()
  const queryClient = useQueryClient()
  const { queryKey } = workforceScopesQuery(userId)
  const [kind, setKind] = useState<LocationScopeKind>('department')
  const [department, setDepartment] = useState('')
  const [unit, setUnit] = useState('')
  const [post, setPost] = useState('')
  const scopesRead = useKeptRead(workforceScopesQuery(userId))
  const { query: scopesQuery, refused } = scopesRead
  // Refused, not merely unavailable: the unsaved choices go with the saved ones.
  const dropDraft = useEffectEvent(() => setDraft(undefined))
  useEffect(() => {
    if (refused) dropDraft()
  }, [refused])
  const dirty = !refused && scopeChanged(draft, scopesRead.data)
  // A draft already saved, though its answer was lost, gives way to the newer version.
  const snapshot: ScopeDraft | undefined = refused ? undefined : dirty || draft?.conflict ? draft : scopesRead.data
  const conflict = snapshot?.conflict === true
  const scopes = snapshot?.data.scopes ?? []
  const organization = scopes.some((entry) => entry.scope_kind === 'organization')
  const locationsQuery = useQuery({
    ...dutyRosterQuery,
    staleTime: 60_000,
    enabled: !organization,
  })
  const employees = locationsQuery.data ?? []
  const departments = [...new Set(employees.map((employee) => employee.department?.trim()).filter((value): value is string => !!value))]
  const departmentEmployees = department
    ? employees.filter((employee) => employee.department?.trim() === department)
    : employees
  const units = unitOptions(departmentEmployees)
  const posts = postsForUnit(departmentEmployees, unit)
  const candidate: WorkforceScopeWrite = {
    scope_kind: kind,
    department: department || null,
    duty_unit: kind === 'department' ? null : unit || null,
    duty_post: kind === 'duty_post' ? post || null : null,
  }
  const candidateValid = kind === 'department' ? department !== '' : unit !== '' && (kind !== 'duty_post' || post !== '')
  const duplicate = scopes.some((entry) => scopeKey(entry) === scopeKey(candidate))
  const refreshConflict = async (): Promise<void> => {
    const latest = await scopesQuery.refetch()
    if (!latest.isError && latest.data) {
      const etag = latest.data.etag
      setDraft((current) => current && { ...current, etag })
    }
  }
  const mutationKey = ['workforce-scope-write', userId]
  const mutation = useMutation({
    mutationKey,
    mutationFn: (next: ScopeDraft) =>
      api.replaceUserWorkforceScopes(userId, next.etag, next.data),
    retry: false,
    onSuccess: async (saved) => {
      queryClient.setQueryData(queryKey, saved)
      setDraft(undefined)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: ['workforce'] }),
      ])
      toast.success(t('access.permissions.scope.saved'))
    },
    onError: async (error) => {
      if (error instanceof ApiError && (error.status === 409 || error.status === 412 || error.code === 'WORKFORCE_VERSION_CONFLICT')) {
        setDraft((current) => current && { ...current, conflict: true })
        await refreshConflict()
        toast.error(t('access.permissions.scope.conflict'))
      } else {
        toast.error(apiErrorMessage(error))
        // Perhaps this administrator's own access ended: ask again.
        if (lostAccess(error)) void queryClient.invalidateQueries({ queryKey })
      }
    },
  })
  // A save goes on when another person is opened in between.
  const saving = useIsMutating({ mutationKey }) > 0

  const changeScopes = (next: WorkforceScopeWrite[]): void => {
    if (!snapshot) return
    const changed: ScopeDraft = { ...snapshot, data: { scopes: next } }
    setDraft(conflict || scopeChanged(changed, scopesRead.data) ? changed : undefined)
  }
  const chooseOrganization = (wholeOrganization: boolean): void => {
    changeScopes(wholeOrganization
      ? [{ scope_kind: 'organization', department: null, duty_unit: null, duty_post: null }]
      : scopes.filter((entry) => entry.scope_kind !== 'organization'))
  }
  const scopeLabel = (entry: WorkforceScopeWrite): string =>
    [t(`access.permissions.scope.kinds.${entry.scope_kind}`), entry.department, unitLabel(entry.duty_unit, t), entry.duty_post]
      .filter(Boolean).join(' · ')

  const title = t(viewPeople ? 'access.permissions.scope.title' : 'access.permissions.scope.coverTitle')
  const emptyLabel = t(viewPeople ? 'access.permissions.scope.selfOnly' : 'access.permissions.scope.noManagedPosts')
  return (
    <section aria-labelledby={headingId} className="mb-5 border-b border-hairline pb-5">
      <h3 id={headingId} className="font-semibold tracking-tight text-foreground">
        {title}
      </h3>
      {viewPeople && <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{t('access.permissions.scope.selfHint')}</p>}
      {manageCover && <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{t('access.permissions.scope.coverHint')}</p>}
      {conflict ? (
        <div className="mt-3 space-y-2 text-sm text-destructive-text">
          <p role="alert">{t('access.permissions.scope.conflict')}</p>
          {scopesQuery.isFetching ? (
            <p role="status">{t('access.permissions.scope.latestLoading')}</p>
          ) : scopesQuery.isError ? (
            <>
              <p role="alert">{t('access.permissions.scope.refreshError')}</p>
              <Button type="button" variant="ghost" onClick={() => void refreshConflict()} className="min-h-11">
                {t('access.permissions.scope.retry')}
              </Button>
            </>
          ) : (
            <div className="text-foreground">
              <p id={`${headingId}-server`} className="font-semibold">{t('access.permissions.scope.serverScope')}</p>
              <ul aria-labelledby={`${headingId}-server`} className="mt-1 space-y-1">
                {scopesQuery.data?.data.scopes?.length ? scopesQuery.data.data.scopes.map((entry) => (
                  <li key={scopeKey(entry)} className="min-w-0 break-words">
                    <bdi dir="auto">{entry.scope_kind === 'organization' ? t('access.permissions.scope.organization') : scopeLabel(entry)}</bdi>
                  </li>
                )) : <li>{emptyLabel}</li>}
              </ul>
            </div>
          )}
        </div>
      ) : null}
      {scopesQuery.isError && !conflict ? (
        <div className="mt-3">
          <p role="alert" className="text-sm text-destructive-text">{t(scopesRead.refreshFailed ? 'common.refreshFailed' : 'access.permissions.scope.loadError')}</p>
          <Button type="button" variant="ghost" onClick={() => void scopesQuery.refetch()}>
            {t('access.permissions.scope.retry')}
          </Button>
        </div>
      ) : null}
      {!snapshot ? (
        scopesQuery.isError ? null : <Skeleton className="mt-4 h-24 w-full rounded-lg" />
      ) : (
        <div className="mt-4 space-y-4">
          <fieldset disabled={saving} className="space-y-2">
            <legend className="sr-only">{title}</legend>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name={headingId}
                checked={!organization}
                onChange={() => chooseOrganization(false)}
                className="h-4 w-4 shrink-0 accent-primary"
              />
              {t(viewPeople ? 'access.permissions.scope.selected' : 'access.permissions.scope.selectedPosts')}
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name={headingId}
                checked={organization}
                onChange={() => chooseOrganization(true)}
                className="h-4 w-4 shrink-0 accent-primary"
              />
              {t('access.permissions.scope.organization')}
            </label>
          </fieldset>
          {!organization ? (
            <div className="space-y-4">
              {scopes.length === 0 ? (
                <p className="text-sm text-muted-foreground">{emptyLabel}</p>
              ) : (
                <ul aria-label={t('access.permissions.scope.entries')} className="divide-y divide-hairline">
                  {scopes.map((entry) => (
                    <li key={scopeKey(entry)} className="flex min-w-0 items-start justify-between gap-2 py-2">
                      <bdi dir="auto" className="min-w-0 break-words pt-2 text-sm">{scopeLabel(entry)}</bdi>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={saving}
                        aria-label={t('access.permissions.scope.remove', { name: scopeLabel(entry) })}
                        onClick={() => changeScopes(scopes.filter((item) => scopeKey(item) !== scopeKey(entry)))}
                        className="min-h-11 shrink-0"
                      >
                        {t('access.permissions.scope.removeEntry')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              {locationsQuery.isError ? (
                <div>
                  <p role="alert" className="text-sm text-destructive-text">{t('access.permissions.scope.locationsError')}</p>
                  <Button type="button" variant="ghost" onClick={() => void locationsQuery.refetch()}>
                    {t('access.permissions.scope.retry')}
                  </Button>
                </div>
              ) : locationsQuery.isPending ? (
                <p role="status" className="text-sm text-muted-foreground">{t('access.permissions.scope.locationsLoading')}</p>
              ) : (
                <fieldset disabled={saving} className="grid min-w-0 gap-3 sm:grid-cols-2">
                  <legend className="sr-only">{t('access.permissions.scope.add')}</legend>
                  <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-muted-foreground">
                    {t('access.permissions.scope.type')}
                    <select
                      value={kind}
                      onChange={(event) => {
                        const next = event.target.value
                        if (next === 'department' || next === 'duty_unit' || next === 'duty_post') setKind(next)
                        setUnit('')
                        setPost('')
                      }}
                      className={SELECT_CLASS}
                    >
                      <option value="department">{t('access.permissions.scope.kinds.department')}</option>
                      <option value="duty_unit">{t('access.permissions.scope.kinds.duty_unit')}</option>
                      <option value="duty_post">{t('access.permissions.scope.kinds.duty_post')}</option>
                    </select>
                  </label>
                  <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-muted-foreground">
                    {t(kind === 'department' ? 'access.permissions.scope.kinds.department' : 'access.permissions.scope.departmentOptional')}
                    <select
                      value={department}
                      onChange={(event) => {
                        setDepartment(event.target.value)
                        setUnit('')
                        setPost('')
                      }}
                      className={SELECT_CLASS}
                    >
                      <option value="">{t(kind === 'department' ? 'access.permissions.scope.chooseDepartment' : 'access.permissions.scope.allDepartments')}</option>
                      {departments.map((value) => <option key={value} value={value}>{value}</option>)}
                    </select>
                  </label>
                  {kind !== 'department' ? (
                    <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-muted-foreground">
                      {t('access.permissions.scope.kinds.duty_unit')}
                      <select
                        value={unit}
                        onChange={(event) => {
                          setUnit(event.target.value)
                          setPost('')
                        }}
                        className={SELECT_CLASS}
                      >
                        <option value="">{t('access.permissions.scope.chooseUnit')}</option>
                        {units.map((value) => <option key={value} value={value}>{unitLabel(value, t)}</option>)}
                      </select>
                    </label>
                  ) : null}
                  {kind === 'duty_post' ? (
                    <label className="grid min-w-0 gap-1.5 text-xs font-semibold text-muted-foreground">
                      {t('access.permissions.scope.kinds.duty_post')}
                      <select value={post} onChange={(event) => setPost(event.target.value)} className={SELECT_CLASS}>
                        <option value="">{t('access.permissions.scope.choosePost')}</option>
                        {posts.map((value) => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>
                  ) : null}
                  {duplicate ? (
                    <p role="status" className="text-sm text-muted-foreground sm:col-span-2">{t('access.permissions.scope.duplicate')}</p>
                  ) : null}
                  <div className="sm:col-span-2">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!candidateValid || duplicate}
                      onClick={() => changeScopes([...scopes, candidate])}
                      className="min-h-11"
                    >
                      {t('access.permissions.scope.add')}
                    </Button>
                  </div>
                </fieldset>
              )}
            </div>
          ) : null}
          <div className="flex flex-wrap justify-end gap-2">
            {conflict ? (
              <Button
                type="button"
                variant="outline"
                disabled={saving || scopesQuery.isFetching || scopesQuery.isError}
                onClick={() => setDraft(undefined)}
                className="min-h-11"
              >
                {t('access.permissions.scope.discard')}
              </Button>
            ) : null}
            <Button
              type="button"
              disabled={!dirty || saving || scopesQuery.isFetching || scopesQuery.isError}
              onClick={() => mutation.mutate(snapshot)}
              className="min-h-11"
            >
              {saving ? t('access.permissions.scope.saving') : t('access.permissions.scope.save')}
            </Button>
          </div>
        </div>
      )}
    </section>
  )
}
