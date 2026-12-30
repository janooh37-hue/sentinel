/**
 * DutyLocationsPage — roster of employees grouped by duty unit → post, with
 * single assign/edit and a multi-select internal-transfer workflow that
 * generates a General Book transfer letter.
 *
 * Al Wathba 1, Al Wathba 2 and the female staff each have a tab with units of
 * their own: both sites hold the same units, and nobody is listed in two tabs.
 *
 * Reached from the Services gallery (🚚 tile) and from the Employees section
 * tabs, and gated on `documents.generate` and `documents.duty_transfer` (the
 * route + the server). Groups the employee roster client-side via
 * `lib/dutyUnits`.
 *
 * It wears the same navy band and `EmployeesSectionTabs` as its Employees
 * siblings, so arriving from either entry leaves the other sections one tap
 * away. The route stays `/duty-locations` so existing links keep working.
 *
 * The supervisor hierarchy over this same rail is a separate page under
 * Employees (`/employees/org-tree`): it is a fact about people rather than part
 * of the transfer-letter workflow, and it needs no `documents.generate`.
 *
 * Temporary covers are managed under Services; this page links active cover
 * notes on the home roster but does not assign or manage covers.
 *
 * Responsive (≤720px): the unit rail collapses to a horizontal chip-strip and
 * the layout stacks to a single column (UnitRail handles its own flex/scroll;
 * the grid drops to one column below md).
 */

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Search } from 'lucide-react'

import { EmployeesSectionTabs } from '@/components/employees/EmployeesSectionTabs'
import { CapabilityGate } from '@/components/shell/CapabilityGate'
import { useAttendanceAttention } from '@/components/employees/useAttendanceAttention'
import type { DutyTransferResult, EmployeeLookupItem } from '@/lib/api'
import { dutyRosterQuery } from '@/lib/dutyRoster'
import { bidi } from '@/lib/bidi'
import { canUsePermanentDutyRoster, canViewDutyCover } from '@/lib/dutyCover'
import { useCapabilities } from '@/lib/useCapabilities'
import {
  ENDED_SERVICE,
  FEMALE_STAFF_UNIT,
  ROSTER_SECTIONS,
  SCHEDULE_UNITS,
  TRANSFERRED,
  UNASSIGNED,
  departedGroup,
  departedTallies,
  groupRoster,
  isDepartedKey,
  postsForUnit,
  rosterSection,
  sectionLabel,
  sectionUnit,
  unitLabel,
  unitTallies,
  type RosterSection,
} from '@/lib/dutyUnits'
import { DEFAULT_SITE } from '@/lib/employeeSite'
import { groupByPosition } from '@/lib/positions'
import { parseUtcMs } from '@/lib/time'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { UnitRail, type UnitRailItem } from './UnitRail'
import { RosterTable, type RosterCoverNote } from './RosterTable'
import { AssignPopover } from './AssignPopover'
import { TransferDialog } from './TransferDialog'
import { SelectionTray } from './SelectionTray'
import { SavedRecordActions } from '@/components/books/SavedRecordActions'
import { SupervisorDesignations } from './SupervisorDesignations'
import { LeaveDigestPanel } from './LeaveDigestPanel'
import { coverTimestampFormatter } from './dutyCoverDates'
import { useDutyCovers } from './dutyCoverQueries'

export function DutyLocationsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { attention } = useAttendanceAttention()
  const { has } = useCapabilities()
  const canUsePermanent = canUsePermanentDutyRoster(has)
  const canReadCovers = canViewDutyCover(has)
  const coverList = useDutyCovers(canUsePermanent && canReadCovers)

  const employeesQuery = useQuery({
    ...dutyRosterQuery,
    enabled: canUsePermanent,
  })

  const employees = useMemo<EmployeeLookupItem[]>(
    () => (canUsePermanent ? employeesQuery.data ?? [] : []),
    [canUsePermanent, employeesQuery.data],
  )

  // Only working staff are posted, counted in the tallies or offered as
  // destination suggestions; departed staff are listed apart.
  const workingEmployees = useMemo(
    () => employees.filter((e) => departedGroup(e.status) === null),
    [employees],
  )
  const sectionCounts = useMemo(() => {
    const counts: Record<RosterSection, number> = { al_wathba_1: 0, al_wathba_2: 0, female_staff: 0 }
    for (const employee of workingEmployees) counts[rosterSection(employee)] += 1
    return counts
  }, [workingEmployees])

  // Opens on the first section with someone in it, and stays there when people move.
  const [chosenSection, setChosenSection] = useState<RosterSection | null>(null)
  const firstSection = ROSTER_SECTIONS.find((key) => sectionCounts[key] > 0)
  if (chosenSection === null && firstSection) setChosenSection(firstSection)
  const section = chosenSection ?? firstSection ?? ROSTER_SECTIONS[0]
  const isFemaleSection = section === 'female_staff'

  const grouped = useMemo(
    () => groupRoster(employees.filter((e) => rosterSection(e) === section), sectionUnit),
    [employees, section],
  )

  // Selection (employee ids) — a transfer basket that spans units.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')

  const [assignTarget, setAssignTarget] = useState<EmployeeLookupItem | null>(null)
  const [transferOpen, setTransferOpen] = useState(false)
  const [completedTransfer, setCompletedTransfer] = useState<DutyTransferResult | null>(null)

  const railItems = useMemo<UnitRailItem[]>(
    () => [
      ...unitTallies(grouped.units, t('dutyLocations.unassigned'), SCHEDULE_UNITS),
      ...departedTallies(grouped.departed, {
        [ENDED_SERVICE]: t('dutyLocations.endedService'),
        [TRANSFERRED]: t('dutyLocations.transferred'),
      }),
    ],
    [grouped, t],
  )

  // The active unit key: any rail key is selectable (incl. empty seed units).
  // Default to the first unit that actually has employees (rail is seed-first,
  // so that's the first populated seed, falling back to Unassigned on a fresh
  // roster), else the first rail item.
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const resolvedActiveKey = useMemo(() => {
    const validKeys = new Set(railItems.map((r) => r.key))
    if (activeKey && validKeys.has(activeKey)) return activeKey
    return (
      railItems.find((r) => !isDepartedKey(r.key) && r.count > 0)?.key ??
      railItems.find((r) => r.count > 0)?.key ??
      railItems[0]?.key ??
      null
    )
  }, [activeKey, railItems])

  const totalEmployees = sectionCounts[section]
  const unassigned = grouped.units.get(UNASSIGNED)
  const unassignedCount = unassigned
    ? [...unassigned.values()].reduce((a, l) => a + l.length, 0)
    : 0
  const totalAssigned = totalEmployees - unassignedCount

  // Active unit roster, post-grouped (status-grouped for a departed group) +
  // search-filtered.
  const activeIsDeparted = isDepartedKey(resolvedActiveKey)
  const activePosts = !resolvedActiveKey
    ? undefined
    : isDepartedKey(resolvedActiveKey)
      ? grouped.departed.get(resolvedActiveKey)
      : grouped.units.get(resolvedActiveKey)

  const activeCoverNotes = useMemo(() => {
    if (!canUsePermanent || !canReadCovers || activeIsDeparted || activePosts === undefined) return undefined
    let formatter: Intl.DateTimeFormat | undefined
    let notes: Map<string, RosterCoverNote> | undefined
    for (const cover of coverList.rows) {
      if (
        !cover.in_home_scope ||
        parseUtcMs(cover.starts_at) > coverList.now
      ) {
        continue
      }
      formatter ??= coverTimestampFormatter(i18n.language)
      notes ??= new Map()
      notes.set(cover.employee_id, {
        coverId: cover.id,
        text: t('dutyLocations.cover.homeRowActive', {
          destination: bidi(cover.to_post?.trim() || unitLabel(cover.to_unit, t)),
          time: bidi(formatter.format(parseUtcMs(cover.ends_at))),
        }),
      })
    }
    return notes
  }, [activeIsDeparted, activePosts, canReadCovers, canUsePermanent, coverList.now, coverList.rows, i18n.language, t])

  const byPosition = isFemaleSection && !activeIsDeparted
  const filteredGroups = useMemo(() => {
    const out = new Map<string, EmployeeLookupItem[]>()
    if (!activePosts) return out
    const q = search.trim().toLowerCase()
    for (const [post, list] of byPosition ? groupByPosition([...activePosts.values()].flat(), i18n.language) : activePosts) {
      const rows = q
        ? list.filter(
            (e) =>
              e.id.toLowerCase().includes(q) ||
              e.name_en.toLowerCase().includes(q) ||
              (e.name_ar ?? '').toLowerCase().includes(q),
          )
        : list
      if (rows.length > 0) out.set(post, rows)
    }
    return out
  }, [activePosts, byPosition, i18n.language, search])

  // The selected employees, resolved to full records (for the transfer dialog).
  // Someone who departed since being ticked drops out: they cannot be posted.
  const selectedEmployees = useMemo(
    () => workingEmployees.filter((e) => selected.has(e.id)),
    [workingEmployees, selected],
  )

  const activeLabel =
    railItems.find((r) => r.key === resolvedActiveKey)?.label ?? resolvedActiveKey ?? ''
  const activeUnitCount = railItems.find((r) => r.key === resolvedActiveKey)?.count ?? 0
  const activePostCount = activePosts ? activePosts.size : 0
  // Female staff share one set of supervisors, whichever schedule they follow.
  const settingsUnit = isFemaleSection ? FEMALE_STAFF_UNIT : resolvedActiveKey
  const settingsSite = isFemaleSection ? DEFAULT_SITE : section

  function toggle(id: string, on: boolean): void {
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }

  // The selection is a transfer basket, NOT a view filter: it deliberately
  // survives rail navigation so one letter can gather people from several units.
  function selectUnit(key: string): void {
    setActiveKey(key)
  }

  const showPermanent = canUsePermanent && !employeesQuery.isError && !employeesQuery.isLoading

  return (
    <div className="flex flex-1 flex-col overflow-y-auto overflow-x-hidden bg-background">
      {/* shrink-0: the roster below is tall, and without it this band
          collapses and swallows the title and the section tabs. */}
      <section
        className="relative shrink-0 overflow-hidden pt-[18px] text-white"
        style={{ background: 'var(--hero-grad)' }}
      >
        <div className="relative mx-auto max-w-[1400px] px-3 sm:px-6 md:px-8">
          <h1 className="text-xl font-semibold md:text-2xl">{t('dutyLocations.page.title')}</h1>
          <p className="mt-1 hidden text-[0.8em] opacity-[.76] sm:block">
            {t('dutyLocations.page.subtitle')}
          </p>
        </div>
        <div className="mt-3.5">
          <EmployeesSectionTabs attentionCount={attention} />
        </div>
      </section>

      <div className="mx-auto w-full max-w-[1400px] flex-1 px-3 pb-24 pt-4 sm:px-6 md:px-8">
        {completedTransfer?.book_id != null && completedTransfer.ref && (
          <SavedRecordActions
            bookId={completedTransfer.book_id}
            refNumber={completedTransfer.ref}
            detail={t('dutyLocations.completion.detail', { count: completedTransfer.moved.length })}
            className="mb-5"
          />
        )}

        {canUsePermanent && employeesQuery.isError && (
          <div role="alert" className="flex flex-wrap items-center gap-3 py-6 text-sm">
            <p>{t('dutyLocations.page.loadError')}</p>
            <Button size="sm" variant="secondary" onClick={() => void employeesQuery.refetch()}>{t('common.retry')}</Button>
          </div>
        )}
        {canUsePermanent && employeesQuery.isPending && (
          <Skeleton className="h-[520px] w-full rounded-2xl" />
        )}
        {showPermanent && (
          <Tabs
            value={section}
            onValueChange={(value) => setChosenSection(value as RosterSection)}
            className="overflow-hidden rounded-2xl border border-border bg-surface shadow-sm"
          >
            <TabsList aria-label={t('dutyLocations.sections')} className="gap-0 px-1 sm:gap-2 sm:px-3">
              {ROSTER_SECTIONS.map((key) => (
                <TabsTrigger
                  key={key}
                  value={key}
                  className="h-12 gap-2 px-2 font-semibold max-sm:h-16 max-sm:flex-1 max-sm:flex-col max-sm:justify-center max-sm:gap-1"
                >
                  <bdi>{sectionLabel(key, t)}</bdi>{' '}
                  <span className="rounded-full bg-surface-tinted px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground">
                    {sectionCounts[key]}
                  </span>
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value={section} className="mt-0 grid grid-cols-1 md:grid-cols-[268px_minmax(0,1fr)]">
              <UnitRail
                units={railItems}
                activeKey={resolvedActiveKey ?? ''}
                totalAssigned={totalAssigned}
                totalEmployees={totalEmployees}
                unassignedCount={unassignedCount}
                onSelect={selectUnit}
              />

              <section className="flex min-h-[420px] min-w-0 flex-col">
                {/* Detail head */}
                <div className="flex flex-wrap items-center gap-3 border-b border-hairline px-4 py-3.5 sm:px-5">
                  <div>
                    <div className="text-[1.05em] font-bold" dir="auto">
                      {activeLabel}
                    </div>
                    <div className="text-[0.78em] text-muted-foreground">
                      {activeIsDeparted
                        ? t('dutyLocations.roster.departedSummary', {
                            count: activeUnitCount,
                          })
                        : t('dutyLocations.roster.summary', {
                            employees: activeUnitCount,
                            posts: activePostCount,
                          })}
                    </div>
                    {resolvedActiveKey === ENDED_SERVICE && (
                      <p className="mt-0.5 text-[0.78em] text-faint">
                        {t('dutyLocations.roster.endedServiceNote')}
                      </p>
                    )}
                    {resolvedActiveKey === TRANSFERRED && (
                      <p className="mt-0.5 text-[0.78em] text-faint">
                        {t('dutyLocations.roster.transferredNote')}
                      </p>
                    )}
                  </div>
                  <label className="relative ms-auto flex w-full items-center sm:w-72">
                    <Search
                      className="pointer-events-none absolute start-3 h-4 w-4 text-muted-foreground"
                      strokeWidth={1.8}
                      aria-hidden
                    />
                    <input
                      type="search"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder={t('dutyLocations.roster.searchPlaceholder')}
                      aria-label={t('dutyLocations.roster.searchScope', { unit: activeLabel })}
                      className="min-h-11 w-full rounded-md border border-input bg-surface ps-9 pe-3 text-base text-foreground placeholder:text-muted-foreground sm:h-9 sm:min-h-0 sm:text-sm"
                    />
                  </label>
                </div>

                <div className="flex-1 overflow-y-auto">
                  <RosterTable
                    groups={filteredGroups}
                    byPosition={byPosition}
                    searching={!!search.trim()}
                    selected={selected}
                    coverNotes={activeCoverNotes}
                    onToggle={toggle}
                    onAssign={setAssignTarget}
                    departed={activeIsDeparted}
                  />
                </div>

                {/* Both settings panels require a real unit and settings.edit. */}
                {settingsUnit && resolvedActiveKey !== UNASSIGNED && !activeIsDeparted && (
                  <CapabilityGate cap="settings.edit">
                    {isFemaleSection && (
                      <p className="border-t border-hairline bg-surface-raised px-4 py-3 text-[0.82em] text-muted-foreground sm:px-5">
                        {t('dutyLocations.femaleStaffSettings')}
                      </p>
                    )}
                    <SupervisorDesignations
                      key={`supervisors:${settingsSite}:${settingsUnit}`}
                      unit={settingsUnit}
                      site={settingsSite}
                      posts={postsForUnit(
                        workingEmployees.filter((e) => rosterSection(e) === section),
                        settingsUnit,
                      )}
                    />
                    <LeaveDigestPanel key={`${settingsSite}:${settingsUnit}`} unit={settingsUnit} site={settingsSite} />
                  </CapabilityGate>
                )}
              </section>
            </TabsContent>
          </Tabs>
        )}
      </div>

      {/* Sticky selection bar + cross-unit review tray. Gated on the RESOLVED
          selection, not the raw id set: a refetch can drop an id from the
          roster (deleted elsewhere, or no longer returned by the server), and a
          bar reading "0 selected" over a dead Transfer button is worse than none. */}
      {canUsePermanent && selectedEmployees.length > 0 && (
        <SelectionTray
          employees={selectedEmployees}
          onRemove={(id) => toggle(id, false)}
          onClear={() => setSelected(new Set())}
          onTransfer={() => setTransferOpen(true)}
        />
      )}

      {/* Assign / edit a single employee */}
      {canUsePermanent && assignTarget && (
        <AssignPopover
          open={assignTarget !== null}
          employee={assignTarget}
          allEmployees={workingEmployees}
          onOpenChange={(open) => {
            if (!open) setAssignTarget(null)
          }}
        />
      )}

      {/* Transfer the selection */}
      {canUsePermanent && transferOpen && selectedEmployees.length > 0 && (
        <TransferDialog
          open={transferOpen}
          employees={selectedEmployees}
          allEmployees={workingEmployees}
          onOpenChange={setTransferOpen}
          onTransferred={(result) => {
            setSelected(new Set())
            setCompletedTransfer(result.book_id != null && result.ref ? result : null)
          }}
        />
      )}
    </div>
  )
}
