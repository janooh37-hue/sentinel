/**
 * EmployeeLookupPage — all activity or a selected employee's badge and feed.
 *
 * The lookup URL holds the selected employee and activity kind. Dashboard
 * roster filters are a separate view, replaced when an employee is selected.
 *
 * `?create=list` adds many employees from one list.
 *
 * Intake handoff: the create form is addressed by `?create=1`; its extraction
 * payload stays in history state because it is not shareable.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { AttendanceHeroCard } from '@/components/employees/AttendanceHeroCard'
import { useAttendanceAttention } from '@/components/employees/useAttendanceAttention'
import { EmployeeForm, type NumberHolder } from '@/components/employees/EmployeeForm'
import { EmployeeActivitySection } from '@/components/employees/EmployeeActivitySection'
import { EmployeeSearchHero } from '@/components/employees/EmployeeSearchHero'
import { EmployeesSectionTabs } from '@/components/employees/EmployeesSectionTabs'
import { LookupHeroCards } from '@/components/employees/LookupHeroCards'
import { ACTIVITY_FILTERS, activityEmployeeKey, resolveActivityEmployee, type ActivityFilter } from '@/components/employees/employeeActivityModel'
import type { EmployeeFormOutput } from '@/components/employees/schema'
import { EMPLOYEE_STATUSES } from '@/components/employees/schema'
import { Button } from '@/components/ui/button'
import { canViewDutyCover } from '@/lib/dutyCover'
import { dutyRosterQuery } from '@/lib/dutyRoster'
import { pickEmployeeName } from '@/lib/employeeName'
import { EMPLOYEE_SITES } from '@/lib/employeeSite'
import { recordRecentEmployee } from '@/lib/employeeRecents'
import { api, ApiError, apiErrorMessage } from '@/lib/api'
import type { EmployeeCreate, ListEmployeesParams } from '@/lib/api'
import type { ExtractionResponse } from '@/lib/extraction'
import { useCapabilities } from '@/lib/useCapabilities'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { useUrlOverlay } from '@/lib/urlState'

const BulkAddEmployees = lazy(() => import('./bulk/BulkAddEmployees').then((module) => ({ default: module.BulkAddEmployees })))

const ROSTER_PARAMS = ['status', 'site', 'pending', 'violations', 'open_violations', 'working', 'present', 'on_leave', 'page'] as const

function clearRosterParams(params: URLSearchParams): void {
  for (const key of ROSTER_PARAMS) params.delete(key)
}

/** Who holds the number, when that is why a new employee was refused. */
function numberHolder(err: unknown, number: string): NumberHolder | null {
  if (!(err instanceof ApiError) || (err.code !== 'EMPLOYEE_EXISTS' && err.code !== 'EMPLOYEE_ID_TAKEN')) return null
  const { owner_id: id, owner_name_en: nameEn, owner_name_ar: nameAr } = err.details
  if (typeof id !== 'string') return null
  return {
    number: number.toUpperCase(),
    id,
    name_en: typeof nameEn === 'string' ? nameEn : id,
    name_ar: typeof nameAr === 'string' ? nameAr : null,
  }
}

export function EmployeeLookupPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const canReadCover = canViewDutyCover(has)
  const navigate = useNavigate()
  const location = useLocation()
  const qc = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const pendingParams = useRef<URLSearchParams | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const employeeParam = searchParams.get('employee')
  const requestedId = employeeParam?.trim() || null
  const kindParam = searchParams.get('kind')
  const requestedKind = ACTIVITY_FILTERS.find((value) => value === kindParam)
  const kind = (requestedKind !== 'duty_cover' || canReadCover ? requestedKind : null) ?? 'all'
  const clearKind = kind === 'all' && !(capabilitiesLoading && kindParam === 'duty_cover')
  const selectionQuery = useQuery({
    queryKey: activityEmployeeKey(requestedId),
    queryFn: () => requestedId ? resolveActivityEmployee(requestedId) : null,
    enabled: requestedId !== null,
    staleTime: (query) => query.state.data ? 30_000 : 0,
  })
  const employee = selectionQuery.isError ? null : selectionQuery.data ?? null
  const employeeNotFound = requestedId !== null && selectionQuery.isSuccess && selectionQuery.data === null && !selectionQuery.isFetching

  useEffect(() => {
    pendingParams.current = null
  }, [location.key])

  const updateParams = useCallback((update: (next: URLSearchParams) => void, replace = false) => {
    // Multiple actions can run before React Router commits the first navigation.
    const base = pendingParams.current ?? searchParams
    const next = new URLSearchParams(base)
    update(next)
    if (next.toString() === base.toString()) return
    pendingParams.current = next
    setSearchParams(next, {
      replace: replace || base.has('create'),
      state: location.state,
      preventScrollReset: true,
    })
  }, [location.state, searchParams, setSearchParams])

  useEffect(() => {
    if (employeeParam === null && (kindParam === null || !clearKind)) return
    if (employee && employee.id !== employeeParam) {
      // Canonicalize former numbers and case variants without another lookup.
      qc.setQueryData(activityEmployeeKey(employee.id), employee)
    }
    updateParams((next) => {
      if (clearKind && next.get('kind') === kindParam) next.delete('kind')
      if (employeeParam === null || next.get('employee') !== employeeParam) return
      clearRosterParams(next)
      if (requestedId === null || employeeNotFound) {
        next.delete('employee')
        if (employeeNotFound) {
          next.delete('kind')
          toast.info(t('employees.activity.employeeNotFound'))
        }
      } else if (employee) {
        next.set('employee', employee.id)
      }
    }, true)
  }, [clearKind, employee, employeeNotFound, employeeParam, kindParam, qc, requestedId, t, updateParams])

  useEffect(() => {
    if (employee) recordRecentEmployee(employee)
  }, [employee])

  useEffect(() => {
    if (requestedId && pageRef.current) pageRef.current.scrollTop = 0
  }, [requestedId])

  const filters: ListEmployeesParams = {
    status: EMPLOYEE_STATUSES.find((status) => status === searchParams.get('status')),
    site: EMPLOYEE_SITES.find((site) => site === searchParams.get('site')),
    pending: ['1', 'true'].includes(searchParams.get('pending') ?? '') || undefined,
    open_violations: searchParams.get('violations') === 'open' || undefined,
    working: searchParams.get('working') === 'true' || undefined,
    present: searchParams.get('present') === 'true' || undefined,
    on_leave: searchParams.get('on_leave') === 'true' || undefined,
  }
  const filtered = requestedId === null && Object.values(filters).some(Boolean)
  const rawPage = Number(searchParams.get('page') ?? 1)
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1
  const filteredQuery = useQuery({
    queryKey: ['employees', 'dashboard-filter', filters, page],
    queryFn: () => api.listEmployees({ ...filters, limit: 30, offset: (page - 1) * 30 }),
    enabled: filtered,
  })
  const changePage = (nextPage: number) => updateParams((next) => {
    next.set('page', String(nextPage))
  })

  // Intake keeps its large extraction payload in history state, not the URL.
  const intakeState = location.state as {
    injectedExtraction?: ExtractionResponse
    focusEmployeeSearch?: boolean
  } | null
  const canCreate = has('employees.create')
  const overlay = useUrlOverlay('create')
  const creating = canCreate && overlay.value === '1'
  useEffect(() => {
    if (!capabilitiesLoading && !canCreate && overlay.value !== null) {
      updateParams((next) => next.delete('create'), true)
    }
  }, [canCreate, capabilitiesLoading, overlay.value, updateParams])
  const [createError, setCreateError] = useState<string | null>(null)
  const [holder, setHolder] = useState<NumberHolder | null>(null)
  // The duty roster's own query: it only feeds the unit and post suggestions.
  const rosterQuery = useQuery({ ...dutyRosterQuery, enabled: creating })
  const [createInjection, setCreateInjection] = useState<
    ExtractionResponse | undefined
  >(() => intakeState?.injectedExtraction)
  const createFormRef = useRef<HTMLDivElement>(null)
  // Same ordered list as the hero card and the register queue.
  const attendance = useAttendanceAttention()

  useEffect(() => {
    if (!creating || !createFormRef.current) return
    createFormRef.current.scrollIntoView({ block: 'start' })
    createFormRef.current
      .querySelector<HTMLElement>(
        'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])',
      )
      ?.focus({ preventScroll: true })
  }, [creating])


  // Cheap shared cache with Dashboard — exposes today's on-leave set so we
  // can both filter and tint status pills without a new endpoint.
  const dashboardQuery = useQuery({
    queryKey: ['dashboard'],
    queryFn: api.getDashboardSummary,
    staleTime: 60_000,
  })
  const onLeaveIds = useMemo(() => {
    const set = new Set<string>()
    for (const item of dashboardQuery.data?.on_leave_today ?? []) {
      set.add(item.employee_id)
    }
    return set
  }, [dashboardQuery.data])

  const createMutation = useMutation({
    mutationFn: (payload: EmployeeCreate) => api.createEmployee(payload),
    onSuccess: (row) => {
      void qc.invalidateQueries({ queryKey: ['employees'] })
      setCreateError(null)
      setHolder(null)
      setCreateInjection(undefined)
      toast.success(t('employees.toast.created'))
      // Replace the `?create=1` entry: close() would queue an async Back that
      // can land after this navigation. Back from the record returns to the list.
      navigate(`/employees/${encodeURIComponent(row.id)}`, { replace: true })
    },
    onError: (err, payload) => {
      // A used number is explained beside the number itself.
      const taken = numberHolder(err, payload.id)
      setHolder(taken)
      setCreateError(taken ? null : apiErrorMessage(err))
      toast.error(apiErrorMessage(err))
    },
  })

  // Not while a list is open: it would replace the list and what was pasted.
  const handleCreate = canCreate && !creating && overlay.value !== 'list' ? () => {
    overlay.open('1')
    setCreateError(null)
    setHolder(null)
  } : undefined
  useShortcutAction('newItem', handleCreate ?? null)

  const submitCreate = (values: EmployeeFormOutput): void => {
    // `effective_date` is the write-only reactivation return date — update only.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { effective_date: _ignored, ...createValues } = values
    createMutation.mutate(createValues satisfies EmployeeCreate)
  }

  if (canCreate && overlay.value === 'list') {
    return (
      <Suspense fallback={<div role="status" className="p-6 text-muted-foreground">{t('common.loading')}</div>}>
        <BulkAddEmployees onClose={overlay.close} />
      </Suspense>
    )
  }

  const handleSelect = (id: string) => updateParams((next) => {
    clearRosterParams(next)
    next.set('employee', id)
  })

  const handleKindChange = (value: ActivityFilter) => updateParams((next) => {
    if (value === 'all') next.delete('kind')
    else next.set('kind', value)
  })

  const clearActivityFilters = () => updateParams((next) => {
    next.delete('employee')
    next.delete('kind')
  })

  if (creating) {
    const cancel = () => {
      overlay.close()
      setCreateError(null)
      setHolder(null)
      setCreateInjection(undefined)
    }
    return (
      <div className="flex-1 overflow-auto bg-background">
        <div ref={createFormRef} className="mx-auto w-full max-w-[1240px] px-4 pb-10 pt-5 md:px-8">
          <h1 className="mb-4 text-xl font-semibold">{t('employees.lookup.newEmployee')}</h1>
          {createError && (
            <div role="alert" className="mb-4 text-sm text-destructive-text">{createError}</div>
          )}
          <EmployeeForm
            mode="create"
            roster={rosterQuery.data}
            numberHolder={holder}
            initialExtraction={createInjection}
            onSubmit={submitCreate}
            onCancel={cancel}
            submitting={createMutation.isPending}
          />
        </div>
      </div>
    )
  }

  return (
    <div ref={pageRef} className="flex flex-1 flex-col overflow-auto bg-background">
      <EmployeeSearchHero
        focusOnMount={intakeState?.focusEmployeeSearch}
        onSelect={handleSelect}
        onCreate={handleCreate}
        onCreateList={canCreate ? () => overlay.open('list') : undefined}
        onLeaveIds={onLeaveIds}
        filters={requestedId === null ? filters : undefined}
        compact={requestedId !== null}
        onClear={requestedId !== null ? clearActivityFilters : undefined}
      >
        {requestedId === null && (
          <>
            <LookupHeroCards
              onSelectRecent={handleSelect}
              onOpenProfile={(id) => navigate(`/employees/${encodeURIComponent(id)}`)}
              extraCard={<AttendanceHeroCard onOpen={() => navigate('/employees/attendance')} />}
            />
            <div className="mt-3">
              <EmployeesSectionTabs attentionCount={attendance.attention} />
            </div>
          </>
        )}
      </EmployeeSearchHero>

      {requestedId !== null && !employee ? (
        <div className="mx-auto w-full max-w-[1440px] px-4 py-6 text-sm md:px-8">
          {selectionQuery.isError ? (
            <>
              <p role="alert" className="text-destructive-text">{t('employees.activity.employeeLoadError')}</p>
              <div className="mt-2">
                <Button variant="secondary" onClick={() => void selectionQuery.refetch()}>{t('common.retry')}</Button>
              </div>
            </>
          ) : (
            <p role="status" className="text-muted-foreground">{t('common.loading')}</p>
          )}
        </div>
      ) : filtered ? (
        <section className="mx-auto w-full max-w-[1180px] px-4 py-6 md:px-8" aria-label={t('dashboard.widgets.workspace.results')}>
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
            <h2 className="text-[0.9em] font-semibold">{t('dashboard.widgets.workspace.results')}{filteredQuery.data ? ` · ${filteredQuery.data.total}` : ''}</h2>
            <Link to="/employees" className="text-[0.78em] text-primary underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{t('dashboard.widgets.workspace.clearFilters')}</Link>
          </div>
          <p className="pb-3 text-[0.78em] text-muted-foreground">
            {[filters.site && t(`employees.site.${filters.site}`), filters.status && t(`employees.status.${filters.status}`), filters.pending && t('dashboard.widgets.pending_departures.title'), filters.open_violations && t('dashboard.widgets.violations.title'), filters.working && t('dashboard.widgets.workspace.working'), filters.present && t('dashboard.widgets.workspace.onSite'), filters.on_leave && t('dashboard.widgets.workspace.onLeave')].filter(Boolean).join(' · ')}
          </p>
          {filteredQuery.isPending ? <div role="status" aria-label={t('common.loading')} className="h-20 rounded-lg bg-surface-tinted motion-safe:animate-pulse" /> : filteredQuery.isError ? (
            <p role="alert">{t('common.loadError')} <Button variant="ghost" onClick={() => void filteredQuery.refetch()}>{t('common.retry')}</Button></p>
          ) : filteredQuery.data.items.length === 0 ? <p className="text-muted-foreground">{t('dashboard.widgets.workspace.noMatches')}</p> : (
            <ul className="divide-y divide-hairline rounded-xl border border-hairline bg-surface">
              {filteredQuery.data.items.map((employee) => <li key={employee.id}><Link to={`/employees/${encodeURIComponent(employee.id)}${filters.open_violations ? '?tab=violations' : ''}`} className="flex items-center justify-between gap-3 px-4 py-3 text-start hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                <span className="min-w-0"><bdi className="block truncate font-medium">{pickEmployeeName(employee, i18n.language)}</bdi><bdi className="font-mono text-[0.75em] text-muted-foreground">{employee.id}</bdi>{employee.former_ids?.map((id) => <span key={id} className="ms-2 inline-block text-[0.75em] text-muted-foreground">{t('employees.idChangeActivity.formerly', { id })}</span>)}</span><span className="text-[0.75em] text-muted-foreground">{t(`employees.status.${employee.status}`)}</span>
              </Link></li>)}
            </ul>
          )}
          {filteredQuery.data && filteredQuery.data.total > 30 && <nav className="flex items-center justify-between gap-2 pt-3" aria-label={t('dashboard.widgets.workspace.pages')}>
            <Button variant="ghost" disabled={page === 1} onClick={() => changePage(page - 1)}>{t('dashboard.widgets.workspace.previous')}</Button>
            <bdi dir="ltr" className="font-mono text-[0.78em]">{page} / {Math.ceil(filteredQuery.data.total / 30)}</bdi>
            <Button variant="ghost" disabled={page * 30 >= filteredQuery.data.total} onClick={() => changePage(page + 1)}>{t('dashboard.widgets.workspace.next')}</Button>
          </nav>}
        </section>
      ) : (
        <EmployeeActivitySection
          employee={employee}
          canReadCover={canReadCover}
          kind={kind}
          onKindChange={handleKindChange}
          onClearFilters={clearActivityFilters}
        />
      )}
    </div>
  )
}
