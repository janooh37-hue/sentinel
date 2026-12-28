/**
 * EmployeesOrgTreePage — the supervisor hierarchy, as a section of Employees.
 *
 * Sits beside Directory and Attendance in `EmployeesSectionTabs` (route
 * `/employees/org-tree`), because "who reports to whom" is a fact about people,
 * not about the transfer-letter workflow that owns /duty-locations. Living here
 * also means it is two clicks from anywhere: the top nav's Employees entry, then
 * one section tab.
 *
 * Read-only on `employees.view` (the route gate), re-linkable on
 * `employees.edit` — `OrgTreeView` owns that distinction.
 *
 * A reporting structure is per-unit, so the page keeps the duty rail as its
 * selector but drops the Unassigned bucket: those people have no unit to build
 * a tree in. The rail is shared with the roster via `unitTallies`, so both
 * pages agree on unit order and headcount.
 *
 * `?unit=` carries the selection so a company is linkable and survives reload.
 */

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ListTree, Network } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router-dom'

import { EmployeesSectionTabs } from '@/components/employees/EmployeesSectionTabs'
import { useAttendanceAttention } from '@/components/employees/useAttendanceAttention'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { api, type EmployeeListItem } from '@/lib/api'
import { UNASSIGNED, departedGroup, groupByUnit, unitLabel, unitTallies } from '@/lib/dutyUnits'
import { useIsMobile } from '@/lib/useIsMobile'
import { UnitRail } from '@/pages/dutyLocations/UnitRail'
import { MobileOrgList } from './MobileOrgList'
import { OrgTreeView } from './OrgTreeView'

async function loadRoster(): Promise<EmployeeListItem[]> {
  const { items: rows, total } = await api.listEmployees({ limit: 500, offset: 0 })
  while (rows.length < total) {
    const page = await api.listEmployees({ limit: 500, offset: rows.length })
    if (!page.items.length) break
    rows.push(...page.items)
  }
  return rows
}

export function EmployeesOrgTreePage(): React.JSX.Element {
  const { t } = useTranslation()
  const { attention } = useAttendanceAttention()
  const [params, setParams] = useSearchParams()
  const isMobile = useIsMobile()
  const [mobileMode, setMobileMode] = useState<'list' | 'canvas'>('list')

  const employeesQuery = useQuery({
    queryKey: ['employees', 'org-tree-roster'],
    queryFn: loadRoster,
  })

  // Resigned, Terminated and Transferred staff are out of the unit structure,
  // so neither the rail nor the totals count them.
  const workingEmployees = useMemo(
    () => employeesQuery.data?.filter((e) => departedGroup(e.status) === null) ?? [],
    [employeesQuery.data],
  )
  const grouped = useMemo(() => groupByUnit(workingEmployees), [workingEmployees])

  const railItems = useMemo(
    () => unitTallies(grouped, t('dutyLocations.unassigned'))
      .filter((r) => r.key !== UNASSIGNED)
      .map((r) => ({ ...r, label: unitLabel(r.label, t) })),
    [grouped, t],
  )

  // The URL wins when it names a real unit; otherwise fall back to the first
  // unit that actually has people, so a fresh visit never opens an empty chart.
  const requested = params.get('unit')
  const activeKey = useMemo(() => {
    if (requested && railItems.some((r) => r.key === requested)) return requested
    return railItems.find((r) => r.count > 0)?.key ?? railItems[0]?.key ?? null
  }, [requested, railItems])

  function selectUnit(key: string): void {
    const next = new URLSearchParams(params)
    next.set('unit', key)
    setParams(next, { replace: true })
  }

  const totalEmployees = workingEmployees.length
  const totalAssigned = railItems.reduce((total, item) => total + item.count, 0)
  const unassignedCount = totalEmployees - totalAssigned

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      {/* shrink-0: sibling content is tall, and without it this band collapses
          and swallows the title and the section tabs. */}
      <section
        className="relative shrink-0 overflow-hidden pt-[18px] text-white"
        style={{ background: 'var(--hero-grad)' }}
      >
        <div className="relative mx-auto max-w-[1400px] px-3 sm:px-6 md:px-8">
          <h1 className="text-xl font-semibold md:text-2xl">{t('employees.orgTree.title')}</h1>
          <p className="mt-1 hidden text-[0.8em] opacity-[.76] sm:block">{t('employees.orgTree.subtitle')}</p>
        </div>
        <div className="mt-3.5">
          <EmployeesSectionTabs attentionCount={attention} />
        </div>
      </section>

      <div className="mx-auto w-full max-w-[1400px] flex-1 px-3 pb-10 pt-4 sm:px-6 md:px-8">
        {employeesQuery.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-sm text-destructive-text">
            {t('employees.orgTree.loadError')}
            <Button variant="secondary" onClick={() => void employeesQuery.refetch()}>{t('common.retry')}</Button>
          </div>
        ) : employeesQuery.isLoading ? (
          <Skeleton className="h-[520px] w-full rounded-2xl" />
        ) : isMobile ? (
          <div className="space-y-3">
            <div
              role="group"
              aria-label={t('employees.orgTree.title')}
              className="flex gap-1 rounded-xl bg-surface-tinted p-1"
            >
              <button
                type="button"
                aria-pressed={mobileMode === 'list'}
                onClick={() => setMobileMode('list')}
                className={`inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-lg px-3 text-sm font-semibold transition-colors ${
                  mobileMode === 'list'
                    ? 'bg-surface text-primary shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <ListTree className="h-4 w-4 shrink-0" aria-hidden />
                {t('dutyLocations.rail.units')}
              </button>
              <button
                type="button"
                aria-pressed={mobileMode === 'canvas'}
                onClick={() => setMobileMode('canvas')}
                className={`inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-lg px-3 text-sm font-semibold transition-colors ${
                  mobileMode === 'canvas'
                    ? 'bg-surface text-primary shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Network className="h-4 w-4 shrink-0" aria-hidden />
                {t('employees.orgTree.title')}
              </button>
            </div>

            {mobileMode === 'list' ? (
              <MobileOrgList
                units={railItems}
                activeKey={activeKey}
                grouped={grouped}
                totalAssigned={totalAssigned}
                totalEmployees={totalEmployees}
                onSelectUnit={selectUnit}
              />
            ) : (
              <div
                data-org-tree-fullscreen-host
                className="grid overflow-hidden rounded-2xl border border-border bg-surface shadow-sm"
              >
                <UnitRail
                  units={railItems}
                  activeKey={activeKey}
                  totalAssigned={totalAssigned}
                  totalEmployees={totalEmployees}
                  unassignedCount={unassignedCount}
                  onSelect={selectUnit}
                />
                <section className="flex min-h-[480px] flex-col">
                  <OrgTreeView unit={activeKey ?? ''} />
                </section>
              </div>
            )}
          </div>
        ) : (
          <div
            data-org-tree-fullscreen-host
            className="grid overflow-hidden rounded-2xl border border-border bg-surface shadow-sm md:grid-cols-[268px_1fr]"
          >
            <UnitRail
              units={railItems}
              activeKey={activeKey}
              totalAssigned={totalAssigned}
              totalEmployees={totalEmployees}
              unassignedCount={unassignedCount}
              onSelect={selectUnit}
            />
            <section className="flex min-h-[520px] flex-col">
              <OrgTreeView unit={activeKey ?? ''} />
            </section>
          </div>
        )}
      </div>
    </div>
  )
}
