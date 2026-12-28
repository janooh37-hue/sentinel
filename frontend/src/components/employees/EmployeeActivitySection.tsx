import { useInfiniteQuery } from '@tanstack/react-query'
import { Clock3 } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { DutyCoverActivity } from './DutyCoverActivity'
import { EmployeeBadgeCard } from './EmployeeBadgeCard'
import { DutyLocationActivity } from './DutyLocationActivity'
import { StatusActivity } from './StatusActivity'
import { StatusPill } from './StatusPill'
import { ACTIVITY_FILTERS, type ActivityFilter } from './employeeActivityModel'
import { EMPLOYEE_STATUSES } from './schema'
import { ApiError, api, type EmployeeActivityItemRead, type EmployeeActivityKind, type EmployeeListItem } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { bidi } from '@/lib/bidi'
import { todayIso } from '@/lib/leaveDateMath'

const PAGE_SIZE = 25

function accessLost(error: unknown): boolean {
  return error instanceof ApiError && [401, 403, 404].includes(error.status)
}

const KIND_STYLES: Record<EmployeeActivityKind, { soft: string; color: string; icon: React.JSX.Element }> = {
  employee_added: {
    soft: 'var(--surface-tinted)',
    color: 'var(--text-muted)',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="7" r="3.5" /><path d="M2.5 20v-2a4 4 0 0 1 4-4h5a4 4 0 0 1 4 4v2M19 8v6m-3-3h6" /></svg>,
  },
  document: {
    soft: '#e6f0f6',
    color: '#0d5c8a',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M6 2h7l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm7 1.5V8h4.5" /></svg>,
  },
  leave: {
    soft: '#e5f3ee',
    color: '#047857',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2v3M16 2v3M3.5 9.5h17M5 4.5h14a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 19 20.5H5A1.5 1.5 0 0 1 3.5 19V6A1.5 1.5 0 0 1 5 4.5z" /></svg>,
  },
  violation: {
    soft: '#f9ede4',
    color: '#b3541e',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 3 2.5 20h19L12 3zm0 6v5m0 3v.5" /></svg>,
  },
  ledger: {
    soft: '#f1eef8',
    color: '#6b4fb0',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 5.5h17v13h-17zM3.5 6.5 12 13l8.5-6.5" /></svg>,
  },
  duty_location: {
    soft: 'var(--primary-soft)',
    color: 'var(--primary-on-soft)',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 21s7-6 7-12a7 7 0 1 0-14 0c0 6 7 12 7 12Zm0-9.5h.01" /></svg>,
  },
  duty_cover: {
    soft: 'var(--primary-soft)',
    color: 'var(--primary-on-soft)',
    icon: <Clock3 width={16} height={16} strokeWidth={1.8} />,
  },
  status: {
    soft: 'var(--info-soft)',
    color: 'var(--info)',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8h13m-4-4 4 4-4 4M20 16H7m4-4-4 4 4 4" /></svg>,
  },
  id_change: {
    soft: 'var(--primary-soft)',
    color: 'var(--primary-text)',
    icon: <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 8h13m-4-4 4 4-4 4M20 16H7m4-4-4 4 4 4" /></svg>,
  },
}

function activityHref(item: EmployeeActivityItemRead): string {
  switch (item.kind) {
    case 'employee_added':
      return `/employees?employee=${encodeURIComponent(item.employee_id)}`
    case 'document':
      return `/books?open=${item.target_id}`
    case 'leave':
      return `/leaves?open=${item.source_id}`
    case 'violation':
      return `/employees/${encodeURIComponent(item.employee_id)}?tab=violations&open=${item.source_id}`
    case 'ledger':
      return `/ledger/email?mail=${item.source_id}`
    case 'duty_location':
    case 'duty_cover':
    case 'id_change':
      return `/employees/${encodeURIComponent(item.employee_id)}?tab=activity`
    case 'status':
      return `/employees/${encodeURIComponent(item.employee_id)}`
  }
}

export interface EmployeeActivitySectionProps {
  employee: EmployeeListItem | null
  canReadCover: boolean
  kind: ActivityFilter
  onKindChange: (kind: ActivityFilter) => void
  onClearFilters: () => void
}

export function EmployeeActivitySection({
  employee,
  canReadCover,
  kind,
  onKindChange,
  onClearFilters,
}: EmployeeActivitySectionProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language.startsWith('ar') ? 'ar' : 'en'
  const chipGroupRef = useRef<HTMLDivElement>(null)
  const employeeId = employee?.id
  const { user } = useAuth()

  useLayoutEffect(() => {
    // Keep a shared link's selected chip visible without scrolling the page.
    const group = chipGroupRef.current
    if (!group || group.scrollWidth <= group.clientWidth) return
    const selected = group.querySelector('[aria-pressed="true"]')
    if (!selected) return
    const { left, right } = group.getBoundingClientRect()
    const chip = selected.getBoundingClientRect()
    const offset = chip.left < left ? chip.left - left : Math.max(0, chip.right - right)
    if (offset) group.scrollBy({ left: offset })
  }, [employeeId, kind, lang])

  const activityQuery = useInfiniteQuery({
    queryKey: ['employee-activity', user?.id, employeeId ?? null, kind, canReadCover],
    enabled: user !== null,
    initialPageParam: 0,
    // Never resume a denied pagination request with its old pages.
    retry: (failures, error) => failures < 1 && !accessLost(error),
    queryFn: async ({ client, queryKey, pageParam, signal }) => {
      try {
        return await api.listEmployeeActivity({
          ...(employeeId ? { employee_id: employeeId } : {}),
          ...(kind === 'all' ? {} : { kind }),
          limit: PAGE_SIZE,
          offset: pageParam,
        })
      } catch (error) {
        if (!signal.aborted && accessLost(error)) {
          // A denial while loading more also invalidates the pages already shown.
          client.removeQueries({ queryKey: ['employee-activity', user?.id], type: 'inactive' })
          client.setQueryData(queryKey, { pages: [], pageParams: [] })
        }
        throw error
      }
    },
    getNextPageParam: (lastPage, pages) => {
      const loaded = pages.reduce((count, page) => count + page.items.length, 0)
      return loaded < lastPage.total ? loaded : undefined
    },
    staleTime: 30_000,
    refetchOnMount: 'always',
    // A different employee or chip starts at page one, including on Back.
    gcTime: 0,
  })

  const dayFormatter = useMemo(
    () => new Intl.DateTimeFormat(lang, { dateStyle: 'medium', timeZone: 'Asia/Dubai', numberingSystem: 'latn' }),
    [lang],
  )
  const timeFormatter = useMemo(
    () => new Intl.DateTimeFormat(lang, { timeStyle: 'short', timeZone: 'Asia/Dubai', numberingSystem: 'latn' }),
    [lang],
  )
  const joiningDateFormatter = useMemo(
    () => new Intl.DateTimeFormat(lang === 'ar' ? 'ar-AE' : 'en', {
      day: 'numeric', month: 'long', year: 'numeric', numberingSystem: 'latn', timeZone: 'UTC',
    }),
    [lang],
  )
  const loading = activityQuery.isPending || !activityQuery.isFetchedAfterMount
  const pages = !loading && activityQuery.isSuccess ? activityQuery.data.pages : undefined
  const items = useMemo(
    () => pages?.flatMap((page) => canReadCover ? page.items : page.items.filter((item) => item.kind !== 'duty_cover')) ?? [],
    [canReadCover, pages],
  )
  const total = pages?.[0]?.total ?? 0
  const allItemsShown = items.length === total
  const filtered = employee != null || kind !== 'all'
  const dayGroups = useMemo(() => {
    const groups: Array<{ day: string; items: EmployeeActivityItemRead[] }> = []
    for (const item of items) {
      const day = dayFormatter.format(new Date(item.occurred_at))
      const last = groups[groups.length - 1]
      if (last?.day === day) {
        last.items.push(item)
      } else {
        groups.push({ day, items: [item] })
      }
    }
    return groups
  }, [dayFormatter, items])
  const typeLabel = t('employees.activity.typeLabel')
  const filters = ACTIVITY_FILTERS.filter((value) => value !== 'duty_cover' || canReadCover).map((value) => ({
    value,
    label: t(value === 'id_change' ? 'employees.idChangeActivity.label' : `employees.activity.${value}`),
  }))

  return (
    <section
      className={`w-full border-y border-hairline bg-background px-4 md:px-8 lookup-phone:px-[max(.75rem,var(--safe-left),var(--safe-right))] lookup-phone:py-4 ${employee ? 'py-5 md:py-6' : 'py-8 lg:py-10'}`}
      aria-labelledby="employee-activity-title"
    >
      <div className={`mx-auto w-full max-w-[1440px] ${employee ? 'grid gap-5 lg:grid-cols-[340px_minmax(0,1fr)] lg:items-start lg:gap-8' : ''}`}>
        {employee && <EmployeeBadgeCard key={employee.id} employee={employee} />}
        <div className="min-w-0">
          <header className="mb-3 flex flex-col gap-2 sm:mb-6 sm:gap-3 md:flex-row md:items-end md:justify-between lookup-phone:mb-2 lookup-phone:flex-row lookup-phone:flex-wrap lookup-phone:items-baseline lookup-phone:justify-between lookup-phone:gap-x-3 lookup-phone:gap-y-1">
            <div className="min-w-0">
              {!employee && <p className="mb-2 text-xs font-semibold uppercase tracking-[0.16em] text-primary rtl:tracking-normal lookup-phone:hidden">{t('employees.activity.eyebrow')}</p>}
              <h2 id="employee-activity-title" className="text-2xl font-bold tracking-tight text-foreground rtl:tracking-normal md:text-3xl lookup-phone:text-lg/normal lookup-phone:wrap-anywhere">{t('employees.activity.title')}</h2>
              {!employee && <p className="mt-2 max-w-2xl text-sm text-muted-foreground lookup-phone:hidden">{t('employees.activity.subtitle')}</p>}
            </div>
            {!loading && !activityQuery.isError && (
              <p className={`min-w-0 text-sm font-medium text-muted-foreground lookup-phone:text-xs lookup-phone:wrap-anywhere ${total === 0 ? 'lookup-phone:hidden' : ''}`}>
                <span className={`${employee ? 'hidden sm:inline' : ''} ${allItemsShown ? 'lookup-phone:inline' : 'lookup-phone:hidden'}`}>
                  {t('employees.activity.resultCount', { count: total })}<span className="lookup-phone:hidden">{' · '}</span>
                </span>
                <span className={allItemsShown ? 'lookup-phone:hidden' : undefined}>
                  {t('employees.activity.showing', { shown: items.length, total })}
                </span>
              </p>
            )}
          </header>

          <label className="mb-3 hidden flex-wrap items-center gap-x-3 gap-y-1 lookup-phone:flex">
            <span className="min-w-0 text-sm font-medium text-muted-foreground wrap-anywhere">{typeLabel}</span>
            <select
              value={kind}
              onChange={(event) => onKindChange(event.currentTarget.value as ActivityFilter)}
              className="min-h-[44px] min-w-0 max-w-full grow rounded-lg border border-border bg-surface px-3 py-1.5 text-base font-semibold text-foreground"
            >
              {filters.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>

          <div
            ref={chipGroupRef}
            role="group"
            aria-label={typeLabel}
            className={`flex gap-1.5 lookup-phone:hidden ${employee
              ? 'mb-3 overflow-x-auto pb-1 [scrollbar-width:thin] sm:mb-6 sm:flex-wrap sm:overflow-visible sm:pb-0'
              : 'mb-6 flex-wrap'
            }`}
          >
            {filters.map(({ value, label }) => (
              <button
                key={value}
                type="button"
                aria-pressed={kind === value}
                onClick={() => onKindChange(value)}
                className={`min-h-[44px] shrink-0 rounded-full px-4 py-2.5 text-[12.5px] font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset lg:min-h-0 ${
                  kind === value
                    ? 'bg-primary text-primary-foreground focus-visible:ring-primary-foreground'
                    : 'border border-border bg-surface text-muted-foreground hover:bg-surface-raised focus-visible:ring-primary'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {loading && (
            <div role="status" aria-label={t('employees.activity.loading')} className="space-y-3">
              <div className="h-16 rounded-xl bg-surface-raised motion-safe:animate-pulse" />
              <div className="h-16 rounded-xl bg-surface-raised motion-safe:animate-pulse" />
            </div>
          )}

          {activityQuery.isError && (
            <div className="rounded-2xl border border-destructive/30 bg-surface p-6 text-center">
              <p className="text-sm text-destructive">{t('employees.activity.loadError')}</p>
              <button
                type="button"
                onClick={() => void activityQuery.refetch()}
                className="mt-4 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary lookup-phone:min-h-[44px]"
              >
                {t('employees.activity.retry')}
              </button>
            </div>
          )}

          {!loading && !activityQuery.isError && items.length === 0 && (
            <div className="rounded-2xl border border-border bg-surface p-8 text-center">
              <p className="text-sm text-muted-foreground">
                {t(filtered ? 'employees.activity.emptyFiltered' : 'employees.activity.empty')}
              </p>
              {filtered && (
                <button
                  type="button"
                  onClick={onClearFilters}
                  className="mt-4 rounded-lg border border-border px-4 py-2 text-sm font-semibold text-foreground hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary lookup-phone:min-h-[44px]"
                >
                  {t('employees.activity.clearFilters')}
                </button>
              )}
            </div>
          )}

          {!loading && !activityQuery.isError && items.length > 0 && (
            <div className="overflow-hidden rounded-2xl border border-border bg-surface">
              {dayGroups.map((group) => (
                <div key={group.day}>
                  <h3 className="border-b border-hairline bg-surface-raised px-5 py-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground rtl:tracking-normal lookup-phone:px-3 lookup-phone:normal-case lookup-phone:tracking-normal lookup-phone:wrap-anywhere">
                    {group.day}
                  </h3>
                  {group.items.map((item) => (
                    <ActivityRow
                      key={`${item.kind}-${item.source_id}`}
                      item={item}
                      lang={lang}
                      dayFormatter={dayFormatter}
                      timeFormatter={timeFormatter}
                      joiningDateFormatter={joiningDateFormatter}
                      showEmployee={employee == null}
                      t={t}
                    />
                  ))}
                </div>
              ))}
              {activityQuery.hasNextPage && (
                <button
                  type="button"
                  onClick={() => void activityQuery.fetchNextPage()}
                  disabled={activityQuery.isFetchingNextPage}
                  className="mx-auto mt-6 block w-full rounded-lg border border-border px-4 py-2 text-sm font-semibold text-foreground hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:cursor-wait disabled:opacity-60 md:w-auto lookup-phone:mt-0 lookup-phone:min-h-[44px]"
                >
                  {t('employees.activity.loadMore')}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

interface ActivityRowProps {
  item: EmployeeActivityItemRead
  lang: 'en' | 'ar'
  dayFormatter: Intl.DateTimeFormat
  timeFormatter: Intl.DateTimeFormat
  joiningDateFormatter: Intl.DateTimeFormat
  showEmployee: boolean
  t: (key: string, options?: Record<string, unknown>) => string
}

function ActivityRow({
  item,
  lang,
  dayFormatter,
  timeFormatter,
  joiningDateFormatter,
  showEmployee,
  t,
}: ActivityRowProps): React.JSX.Element {
  const employeeName = pickEmployeeName(
    { name_en: item.employee_name_en, name_ar: item.employee_name_ar },
    lang,
  )
  const isAdded = item.kind === 'employee_added'
  const showEmployeeColumn = showEmployee && !isAdded
  const initials = showEmployeeColumn
    ? employeeName.split(' ').filter(Boolean).slice(0, 2).map((word) => word[0]).join('').toUpperCase()
    : ''
  const addedStatus = isAdded ? EMPLOYEE_STATUSES.find((status) => status === item.status) : undefined
  const date = new Date(item.occurred_at)
  const action = isAdded || item.kind === 'duty_location' || item.kind === 'duty_cover' || item.kind === 'status' || item.kind === 'id_change'
    ? null
    : t(
        `employees.activity.actions.${item.kind}`,
        item.kind === 'leave' ? { title: item.title, days: item.days ?? 0 } : { title: item.title },
      )
  const destinationKey = {
    document: 'employees.activity.openDocument',
    leave: 'employees.activity.openLeave',
    violation: 'employees.activity.openViolation',
    ledger: 'employees.activity.openLedger',
    duty_location: 'employees.activity.openEmployeeActivity',
    duty_cover: 'employees.activity.openEmployeeActivity',
    status: 'employees.activity.statusEvent.openProfile',
    id_change: 'employees.activity.openEmployeeActivity',
    employee_added: 'employees.activity.openEmployeeActivity',
  }[item.kind]
  const kindStyle = KIND_STYLES[item.kind]

  return (
    <Link
      to={activityHref(item)}
      className="group flex items-center gap-2.5 border-b border-hairline px-3.5 py-3.5 last:border-b-0 hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:gap-3.5 sm:px-5 lookup-phone:grid lookup-phone:grid-cols-[auto_minmax(0,1fr)_auto] lookup-phone:gap-x-2 lookup-phone:gap-y-1.5 lookup-phone:px-3 lookup-phone:py-3 lookup-phone:wrap-anywhere"
    >
      <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] lookup-phone:col-start-1 lookup-phone:row-start-1 lookup-phone:size-[28px] lookup-phone:self-start lookup-phone:rounded-lg" style={{ background: kindStyle.soft, color: kindStyle.color }}>
        {kindStyle.icon}
      </span>
      <span className="min-w-0 flex-1 lookup-phone:col-span-full lookup-phone:row-start-2 lookup-phone:[&_.truncate]:overflow-visible lookup-phone:[&_.truncate]:whitespace-pre-line">
        {isAdded ? (
          <>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="min-w-0 text-sm font-semibold text-foreground [overflow-wrap:anywhere]">
                {t(item.actor_name ? 'employees.activity.added.withActor' : 'employees.activity.added.sentence', {
                  name: bidi(employeeName),
                  id: bidi(item.employee_id),
                  ...(item.actor_name ? { actor: bidi(item.actor_name) } : {}),
                })}
              </span>
              {addedStatus && <StatusPill status={addedStatus} />}
            </span>
            {item.joining_date && (
              <time dateTime={item.joining_date} className="mt-1 block text-xs text-muted-foreground">
                {t(item.joining_date > todayIso() ? 'employees.activity.added.joins' : 'employees.activity.added.joined', {
                  date: joiningDateFormatter.format(new Date(`${item.joining_date}T00:00:00Z`)),
                })}
              </time>
            )}
          </>
        ) : item.kind === 'duty_location' ? (
          <DutyLocationActivity item={item} />
        ) : item.kind === 'duty_cover' ? (
          item.duty_cover && <DutyCoverActivity cover={item.duty_cover} actorName={item.actor_name ?? null} showDetails />
        ) : item.kind === 'status' ? (
          <StatusActivity item={item} />
        ) : item.kind === 'id_change' ? (
          <>
            <span className="block text-sm font-semibold text-foreground">{t('employees.idChangeActivity.sentence', { reference: bidi(item.reference), title: bidi(item.title) })}</span>
            {item.reason && <span className="mt-0.5 block text-xs text-muted-foreground">{t('employees.idChangeActivity.reason')}: <bdi dir="auto">{item.reason}</bdi></span>}
            {item.actor_name && <span className="mt-0.5 block text-xs text-muted-foreground">{t('employees.idChangeActivity.actor', { actor: bidi(item.actor_name) })}</span>}
          </>
        ) : (
          <>
            <span dir="auto" className="block truncate text-sm font-semibold text-foreground lookup-phone:[text-align:match-parent]">{item.title}</span>
            <span dir="auto" className="mt-0.5 block truncate text-xs text-muted-foreground lookup-phone:[text-align:match-parent]">{action}{item.detail ? <> · <bdi>{item.detail}</bdi></> : null}</span>
          </>
        )}
      </span>
      {showEmployeeColumn && (
        <span className="hidden w-[210px] shrink-0 items-center gap-2.5 md:flex lookup-phone:col-span-2 lookup-phone:col-start-2 lookup-phone:row-start-1 lookup-phone:block lookup-phone:w-auto">
          <span aria-hidden className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-primary-soft text-[10.5px] font-bold text-primary-on-soft lookup-phone:hidden">{initials}</span>
          <span className="min-w-0 lookup-phone:flex lookup-phone:flex-wrap lookup-phone:items-baseline lookup-phone:gap-x-2">
            <span dir="auto" className="block truncate text-[13px] font-semibold text-foreground lookup-phone:overflow-visible lookup-phone:text-xs lookup-phone:whitespace-normal">{employeeName}</span>
            <span dir="auto" className="block font-mono text-[11px] text-faint lookup-phone:text-xs">{item.employee_id}</span>
          </span>
        </span>
      )}
      {!isAdded && (
        <span dir="auto" className={`hidden shrink-0 font-mono text-xs tabular-nums text-muted-foreground sm:block lookup-phone:block lookup-phone:[text-align:match-parent] ${
          showEmployeeColumn ? 'lookup-phone:col-span-2 lookup-phone:row-start-3' : 'lookup-phone:col-start-2 lookup-phone:row-start-1'
        }`}>
          {item.reference}
        </span>
      )}
      <time
        dateTime={item.occurred_at}
        className={`shrink-0 text-end text-xs tabular-nums text-muted-foreground sm:w-[84px] lookup-phone:col-start-3 lookup-phone:w-auto ${
          showEmployeeColumn ? 'lookup-phone:row-start-3' : 'lookup-phone:row-start-1'
        }`}
      >
        <span className="sr-only">{dayFormatter.format(date)} · </span>{timeFormatter.format(date)}
      </time>
      <span className="sr-only">{t(destinationKey)}</span>
    </Link>
  )
}

