/**
 * MobileOrgList — scrollable hierarchy list for `< md` viewports on the Org Tree
 * page. Tap a unit to expand its reporting tree, tap any employee row to open
 * their detail file.
 */

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, ChevronRight, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { api, type EmployeeListItem, type OrgNodeRead } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { pickPosition } from '@/lib/employeePosition'
import { buildForest, type OrgNode, type OrgPerson } from '@/lib/orgTree'
import type { UnitRailItem } from '@/pages/dutyLocations/UnitRail'

interface MobileOrgListProps {
  units: readonly UnitRailItem[]
  activeKey: string | null
  grouped: ReadonlyMap<string, ReadonlyMap<string, readonly EmployeeListItem[]>>
  totalAssigned: number
  totalEmployees: number
  onSelectUnit: (key: string) => void
}

function personInitials(name: string, fallbackId: string): string {
  const words = (name || fallbackId).trim().split(/\s+/)
  return `${words[0]?.[0] ?? ''}${words.at(-1)?.[0] ?? ''}`.toUpperCase()
}

function matchesQuery(
  person: {
    id: string
    name_en: string
    name_ar?: string | null
    position?: string | null
    position_ar?: string | null
    duty_post?: string | null
  },
  needle: string,
): boolean {
  if (!needle) return true
  return [
    person.id,
    person.name_en,
    person.name_ar,
    person.position,
    person.position_ar,
    person.duty_post,
  ]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLocaleLowerCase().includes(needle))
}

function subtreeMatches(node: OrgNode, needle: string): boolean {
  return matchesQuery(node.person, needle) || node.children.some((child) => subtreeMatches(child, needle))
}

function OrgPersonRow({
  id,
  name,
  position,
  dutyPost,
  childCount,
  isCollapsed,
  onToggleChildren,
}: {
  id: string
  name: string
  position: string | null
  dutyPost: string | null
  childCount: number
  isCollapsed: boolean
  onToggleChildren?: () => void
}): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <div className="flex items-center gap-1 rounded-xl border border-hairline bg-surface transition-colors hover:bg-surface-raised">
      <Link
        to={`/employees/${encodeURIComponent(id)}`}
        className="flex min-h-[48px] min-w-0 flex-1 items-center gap-3 px-3 py-2 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          aria-hidden
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-primary-soft font-mono text-xs font-bold text-primary"
        >
          {personInitials(name, id)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-foreground" dir="auto">
            {name}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <bdi dir="ltr" className="font-mono text-[0.92em]">
              {id}
            </bdi>
            {position && (
              <>
                <span aria-hidden className="text-faint">·</span>
                <span className="truncate" dir="auto">{position}</span>
              </>
            )}
            {dutyPost && (
              <>
                <span aria-hidden className="text-faint">·</span>
                <span className="truncate" dir="auto">{dutyPost}</span>
              </>
            )}
          </span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-faint rtl:rotate-180" aria-hidden />
      </Link>

      {childCount > 0 && onToggleChildren && (
        <button
          type="button"
          aria-expanded={!isCollapsed}
          aria-label={t(`employees.orgTree.${isCollapsed ? 'expandReports' : 'collapseReports'}`)}
          onClick={onToggleChildren}
          className="me-1 inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-0.5 rounded-lg text-xs font-semibold text-primary hover:bg-primary-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="font-mono tabular-nums">{childCount}</span>
          <ChevronDown
            className={`h-3.5 w-3.5 transition-transform ${isCollapsed ? '-rotate-90 rtl:rotate-90' : ''}`}
            aria-hidden
          />
        </button>
      )}
    </div>
  )
}

function MobileOrgBranch({
  node,
  depth,
  needle,
  language,
  collapsed,
  onToggle,
}: {
  node: OrgNode
  depth: number
  needle: string
  language: string
  collapsed: ReadonlySet<string>
  onToggle: (id: string) => void
}): React.JSX.Element | null {
  if (needle && !subtreeMatches(node, needle)) return null

  const person: OrgPerson = node.person
  const name = pickEmployeeName(person, language)
  const position =
    language.startsWith('ar') && person.position_ar?.trim() ? person.position_ar : person.position
  const visibleChildren = needle
    ? node.children.filter((child) => subtreeMatches(child, needle))
    : node.children
  const isCollapsed = !needle && collapsed.has(person.id)

  return (
    <li className="space-y-1.5">
      <OrgPersonRow
        id={person.id}
        name={name}
        position={position}
        dutyPost={person.duty_post ?? null}
        childCount={node.children.length}
        isCollapsed={isCollapsed}
        onToggleChildren={node.children.length > 0 ? () => onToggle(person.id) : undefined}
      />
      {visibleChildren.length > 0 && !isCollapsed && (
        <ul
          className={`space-y-1.5 border-s-2 border-hairline ${
            depth < 4 ? 'ms-3 ps-2.5' : 'ms-1.5 ps-2'
          }`}
        >
          {visibleChildren.map((child) => (
            <MobileOrgBranch
              key={child.person.id}
              node={child}
              depth={depth + 1}
              needle={needle}
              language={language}
              collapsed={collapsed}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

export function MobileOrgList({
  units,
  activeKey,
  grouped,
  totalAssigned,
  totalEmployees,
  onSelectUnit,
}: MobileOrgListProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [search, setSearch] = useState('')
  const [expandedUnits, setExpandedUnits] = useState<Set<string>>(
    () => new Set(activeKey ? [activeKey] : []),
  )
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(() => new Set())

  const treeQuery = useQuery({
    queryKey: ['org-tree'],
    queryFn: api.listOrgTree,
  })

  const nodesByUnit = useMemo(() => {
    const map = new Map<string, OrgNodeRead[]>()
    for (const node of treeQuery.data ?? []) {
      const unitKey = node.duty_unit?.trim()
      if (!unitKey) continue
      const list = map.get(unitKey)
      if (list) list.push(node)
      else map.set(unitKey, [node])
    }
    return map
  }, [treeQuery.data])

  const needle = search.trim().toLocaleLowerCase()

  function toggleUnit(unitKey: string): void {
    setExpandedUnits((current) => {
      const next = new Set(current)
      if (next.has(unitKey)) {
        next.delete(unitKey)
      } else {
        next.add(unitKey)
        onSelectUnit(unitKey)
      }
      return next
    })
  }

  function toggleNode(id: string): void {
    setCollapsedNodes((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div className="space-y-3" data-testid="mobile-org-list">
      <div className="flex flex-col gap-2">
        <label className="relative flex items-center">
          <Search
            className="pointer-events-none absolute start-3 h-4 w-4 text-muted-foreground"
            aria-hidden
          />
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t('employees.orgTree.searchPlaceholder')}
            aria-label={t('employees.orgTree.searchPlaceholder')}
            className="min-h-[44px] w-full rounded-xl border border-border bg-surface ps-9 pe-3 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </label>
        <div className="flex flex-wrap gap-x-4 px-1 text-sm tabular-nums text-muted-foreground">
          <span>{t('dutyLocations.rail.totalAssigned', { assigned: totalAssigned, total: totalEmployees })}</span>
          <span>{t('dutyLocations.rail.unassignedCount', { count: totalEmployees - totalAssigned })}</span>
        </div>
      </div>

      {treeQuery.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 py-4 text-sm text-destructive-text">
          {t('employees.orgTree.loadError')}
          <Button variant="secondary" onClick={() => void treeQuery.refetch()}>{t('common.retry')}</Button>
        </div>
      ) : (
      <div className="space-y-2.5">
        {units.map((unit) => {
          const unitOrgNodes = nodesByUnit.get(unit.key) ?? []
          const unitPosts = grouped.get(unit.key)
          const fallbackEmployees = unitPosts ? Array.from(unitPosts.values()).flat() : []
          const forest = unitOrgNodes.length > 0 ? buildForest(unitOrgNodes) : []

          const matchingForest = needle
            ? forest.filter((root) => subtreeMatches(root, needle))
            : forest
          const matchingFallback = needle
            ? fallbackEmployees.filter((emp) => matchesQuery(emp, needle))
            : fallbackEmployees

          if (needle) {
            const hasMatches =
              unitOrgNodes.length > 0 ? matchingForest.length > 0 : matchingFallback.length > 0
            if (!hasMatches) return null
          }

          const isExpanded = needle.length > 0 || expandedUnits.has(unit.key)

          return (
            <section
              key={unit.key}
              className="overflow-hidden rounded-2xl border border-border bg-surface-raised shadow-sm"
            >
              <button
                type="button"
                aria-expanded={isExpanded}
                onClick={() => toggleUnit(unit.key)}
                className="flex min-h-[52px] w-full items-center gap-3 bg-surface px-4 py-3 text-start transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1 truncate text-sm font-bold text-foreground" dir="auto">
                  {unit.label}
                </span>
                <span className="rounded-full bg-surface-tinted px-2.5 py-0.5 font-mono text-xs font-semibold text-muted-foreground tabular-nums">
                  {unit.count}
                </span>
                <ChevronDown
                  className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform ${
                    isExpanded ? 'rotate-180' : ''
                  }`}
                  aria-hidden
                />
              </button>

              {isExpanded && (
                <div className="border-t border-hairline px-3 py-2.5">
                  {treeQuery.isLoading ? (
                    <div className="space-y-2">
                      <Skeleton className="h-12 w-full rounded-xl" />
                      <Skeleton className="h-12 w-full rounded-xl" />
                    </div>
                  ) : matchingForest.length > 0 ? (
                    <ul className="space-y-1.5">
                      {matchingForest.map((root) => (
                        <MobileOrgBranch
                          key={root.person.id}
                          node={root}
                          depth={0}
                          needle={needle}
                          language={i18n.language}
                          collapsed={collapsedNodes}
                          onToggle={toggleNode}
                        />
                      ))}
                    </ul>
                  ) : matchingFallback.length > 0 ? (
                    <ul className="space-y-1.5">
                      {matchingFallback.map((employee) => (
                        <li key={employee.id}>
                          <OrgPersonRow
                            id={employee.id}
                            name={pickEmployeeName(employee, i18n.language)}
                            position={pickPosition(employee, i18n.language) ?? null}
                            dutyPost={employee.duty_post ?? null}
                            childCount={0}
                            isCollapsed={false}
                          />
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="py-4 text-center text-xs text-muted-foreground">
                      {t('employees.orgTree.empty')}
                    </p>
                  )}
                </div>
              )}
            </section>
          )
        })}
      </div>
      )}
    </div>
  )
}
