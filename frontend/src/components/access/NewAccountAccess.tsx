import { useId, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { canLimitEmployees, EmployeePlacesField } from '@/components/access/EmployeePlacesField'
import { ServicePermissionsEditor } from '@/components/access/ServicePermissionsEditor'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { EmptyState } from '@/components/ui/empty-state'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Skeleton } from '@/components/ui/skeleton'
import { authUsersQuery, userPermissionsQuery } from '@/lib/accessQueries'
import { api, type EmployeePlace, type InitialPermission, type UserRole } from '@/lib/api'
import { useKeptRead } from '@/lib/keptRead'
import {
  applyPermissionChanges,
  copiedAccess,
  ledgerWriterAccess,
  permissionOverrides,
  withOwnPapers,
  type AccessState,
  type PermissionChange,
} from '@/lib/permissionGroups'
import { useCapabilityCatalog } from '@/lib/useCapabilityCatalog'
import { cn } from '@/lib/utils'

const START_ROLE = 'role'
const START_LEDGER = 'ledger'

/**
 * The access an account is created or approved with. `permissions` is null until
 * the role is loaded, so an account is never saved with access nobody saw.
 */
export function useNewAccountAccess(role: UserRole, employeeId: string | null, enabled = true): {
  permissions: InitialPermission[] | null
  /** Whose names the account may choose; null is everyone. */
  employeePlaces: EmployeePlace[] | null
  section: React.JSX.Element
} {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const startId = useId()
  const isAdmin = role === 'admin'
  const load = enabled && !isAdmin
  const [start, setStart] = useState(START_ROLE)
  const [edits, setEdits] = useState<readonly PermissionChange[]>([])
  const [places, setPlaces] = useState<EmployeePlace[] | null>(null)
  const [editedRole, setEditedRole] = useState(role)
  const startOver = (): void => {
    setStart(START_ROLE)
    setEdits([])
    setPlaces(null)
  }
  if (editedRole !== role) {
    // Another role is another starting point; edits made against the old one do not carry over.
    setEditedRole(role)
    startOver()
  }

  const catalog = useCapabilityCatalog()
  const roleRead = useKeptRead({
    queryKey: ['role-permissions', role],
    queryFn: () => api.getRolePermissions(role),
    enabled: load,
  })
  const templatesQuery = useQuery({ queryKey: ['templates'], queryFn: api.listTemplates, staleTime: Infinity, enabled: load })
  const usersRead = useKeptRead({ ...authUsersQuery, enabled: load })
  const sourceId = start === START_ROLE || start === START_LEDGER ? null : Number(start)
  const sourceRead = useKeptRead({
    ...userPermissionsQuery(sourceId ?? 0),
    enabled: load && sourceId !== null,
  })
  // Not an outage: access ended, so nothing chosen with it stays. A copied limit without
  // its person would read as "everyone", so the starting point goes too.
  const refused = roleRead.refused || usersRead.refused || sourceRead.refused || catalog.refused
  if (refused && (start !== START_ROLE || edits.length > 0 || places !== null)) startOver()
  const catalogReady = catalog.status === 'ready' || catalog.refreshFailed
  const people = (usersRead.data ?? []).filter(
    (user) => user.status === 'active' && (user.role === 'operator' || user.role === 'manager'),
  )

  const access = useMemo<AccessState | null>(() => {
    if (!roleRead.data || !catalogReady) return null
    const roleDefaults = new Set(roleRead.data.role_defaults)
    let base: Set<string>
    if (sourceId !== null) {
      if (!sourceRead.data) return null
      base = copiedAccess(sourceRead.data, catalog.entries, roleDefaults)
    } else base = start === START_LEDGER ? ledgerWriterAccess(catalog.entries) : roleDefaults
    const ownPapers = edits.filter(({ capability }) => capability === 'books.author').at(-1)
    return withOwnPapers({
      effective: applyPermissionChanges(base, edits, roleDefaults),
      roleDefaults,
      ceiling: roleRead.data.ceiling === null ? null : new Set(roleRead.data.ceiling),
    }, (ownPapers ? ownPapers.effect : sourceRead.data?.overrides['books.author']) === 'deny')
  }, [catalog.entries, catalogReady, edits, roleRead.data, sourceId, sourceRead.data, start])

  const failed = roleRead.failed || (catalog.status === 'error' && !catalog.refreshFailed) || (sourceId !== null && sourceRead.failed)
  const stale = roleRead.refreshFailed || catalog.refreshFailed || (sourceId !== null && sourceRead.refreshFailed)
  const reload = (): void => {
    void roleRead.query.refetch()
    void queryClient.invalidateQueries({ queryKey: ['capability-catalog'] })
    if (sourceId !== null) void sourceRead.query.refetch()
  }

  const section = isAdmin ? (
    <p className="text-[0.85em] text-muted-foreground">{t('access.create.adminAccess')}</p>
  ) : (
    <section aria-label={t('access.create.accessTitle')} className="flex flex-col gap-3 border-t border-hairline pt-4">
      <div>
        <h3 className="text-[0.95em] font-semibold text-foreground">{t('access.create.accessTitle')}</h3>
        <p className="mt-0.5 text-[0.8em] text-muted-foreground">{t('access.create.accessHint')}</p>
      </div>
      {roleRead.data?.ceiling === null ? (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={startId} className="text-[0.8em] font-medium text-foreground">{t('access.create.startFrom')}</label>
          <select
            id={startId}
            value={start}
            onChange={(event) => {
              setStart(event.target.value)
              setEdits([])
              setPlaces(people.find((user) => String(user.id) === event.target.value)?.employee_places ?? null)
            }}
            className={cn(NATIVE_SELECT, 'h-11 w-full max-w-md')}
          >
            <option value={START_ROLE}>{t('access.create.startRole', { role: t(`access.roleName.${role}`) })}</option>
            {/* The correspondent role is that starting point, without editing other papers. */}
            {role !== 'correspondent' && <option value={START_LEDGER}>{t('access.create.startLedger')}</option>}
            {people.length > 0 ? (
              <optgroup label={t('access.create.startPerson')}>
                {people.map((user) => (
                  <option key={user.id} value={user.id}>{user.display_name || user.name_en || user.email}</option>
                ))}
              </optgroup>
            ) : null}
          </select>
          {sourceId !== null || start === START_LEDGER ? (
            <p className="text-[0.78em] text-muted-foreground">
              {t(sourceId !== null ? 'access.create.copyHint' : 'access.create.ledgerHint')}
            </p>
          ) : null}
        </div>
      ) : null}
      {failed ? (
        <EmptyState
          message={t('access.permissions.loadError')}
          actionLabel={t('common.retry')}
          onAction={reload}
        />
      ) : access === null ? (
        <Skeleton className="h-64 w-full rounded-xl" />
      ) : (
        <>
        {stale ? <DashboardAlert message={t('common.refreshFailed')} onRetry={reload} /> : null}
        {canLimitEmployees(role) ? (
          <EmployeePlacesField
            key={`${role}:${start}`}
            value={places}
            onChange={setPlaces}
            onRefused={startOver}
            employeeId={employeeId}
            seesEmployeesPage={access.effective.has('employees.view')}
          />
        ) : null}
        <ServicePermissionsEditor
          access={access}
          catalog={catalog.entries}
          templates={templatesQuery.data?.items ?? []}
          saving={false}
          onChange={(changes) => setEdits((previous) => [...previous, ...changes])}
        />
        </>
      )}
    </section>
  )

  return {
    permissions: isAdmin ? [] : access === null || failed ? null : permissionOverrides(access.effective, access.roleDefaults),
    employeePlaces: isAdmin ? null : places,
    section,
  }
}
