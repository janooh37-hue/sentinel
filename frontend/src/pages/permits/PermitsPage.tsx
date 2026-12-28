/**
 * Security Permits — the register page.
 *
 * Layout mirrors LeavesPage: a TAMM-style header (eyebrow · title · subtitle),
 * one search over companies, people, IDs and plates, a strip of counted filters, and
 * the permits table, soonest to end first.
 * Issuing / editing goes through PermitFormDialog; viewing and amending
 * (add/remove people, renew, revoke, delete) through PermitDetailDialog.
 *
 * Whether a permit is expired / expiring is decided server-side from its end
 * date, so the badges here are always correct without any client clock logic.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import { Car, Plus, Printer, ShieldCheck, Paperclip, X } from 'lucide-react'
import { toast } from '@/lib/toast'

import { api, ApiError, type PermitListItem, type PermitRead, type PermitZone } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { EmptyState } from '@/components/ui/empty-state'
import { FilterSheet } from '@/components/ui/filter-sheet'
import { SkeletonRow } from '@/components/ui/skeleton'
import { RefreshButton } from '@/components/refresh/RefreshButton'
import { cn } from '@/lib/utils'
import { useIsMobile } from '@/lib/useIsMobile'
import { useReducedMotion } from '@/lib/useFakeProgress'
import { useCapabilities } from '@/lib/useCapabilities'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { PermitFormDialog } from './PermitFormDialog'
import { PermitDetailDialog } from './PermitDetailDialog'
import { PermitAccessBadge } from './PermitAccessBadge'
import { PermitFilterBar, type FilterTile } from './PermitFilterBar'
import { PermitQuickView } from './PermitQuickView'
import { ItemPermitsTab } from './ItemPermitsTab'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { STATIONERY } from '@/lib/stationery'
import { useSearchParam, useUrlOverlay } from '@/lib/urlState'
import {
  approvalTone,
  fmtDate,
  fmtLongDate,
  missingScans,
  needsRenewal,
  permitWindow,
  rowStatus,
  type PermitApprovalState,
} from './permitUtils'
import { usePrefetchLetter, type PrefetchHandlers } from './usePrefetchLetter'

const LETTER_FILTERS = ['attention', 'pending'] as const
const ZONE_OPTIONS: ('' | PermitZone)[] = ['', 'green', 'red', 'work_residence']

const fieldCls =
  'h-11 rounded-md border border-input bg-surface px-2.5 text-sm text-foreground transition-colors hover:border-border-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background motion-reduce:transition-none md:h-9'
/** Toolbar buttons: 44px touch target below md, shared `sm` size from md up. */
const actionCls = 'h-11 md:h-8'

/** Segmented tab: the shared underline trigger reshaped into a pill inside the track. */
const tabCls =
  'h-auto min-h-11 flex-1 justify-center whitespace-normal rounded-md border-0 px-2 py-1.5 text-center leading-tight ' +
  'md:h-9 md:min-h-0 md:flex-none md:whitespace-nowrap md:px-6 md:py-0 md:text-[0.86em] ' +
  'mb-0 after:hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-0 motion-reduce:transition-none ' +
  'data-[state=inactive]:hover:bg-surface/60 ' +
  'data-[state=active]:bg-surface data-[state=active]:font-semibold data-[state=active]:text-primary data-[state=active]:shadow-sm ' +
  '[[data-theme=dark]_&]:data-[state=active]:bg-surface-tinted [[data-theme=dark]_&]:data-[state=active]:text-foreground [[data-theme=dark]_&]:data-[state=active]:shadow-none'

export function PermitsPage(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const canCreate = has('permits.create')
  const canEdit = has('permits.edit')
  const canRenew = has('permits.edit')

  const [state] = useSearchParam('state')
  const [letterParam] = useSearchParam('letter')
  const letter = LETTER_FILTERS.find((key) => key === letterParam)
  const [zone, setZone] = useSearchParam('zone')
  const [q, setQ] = useSearchParam('q')
  const [tabParam, setTab] = useSearchParam('tab')
  const tab = tabParam === 'items' ? 'items' : 'security'
  const detailOverlay = useUrlOverlay('open')
  const actionOverlay = useUrlOverlay('action')

  const navigate = useNavigate()
  const location = useLocation()
  const isMobile = useIsMobile()
  const reducedMotion = useReducedMotion()
  const previewOverlay = useUrlOverlay('preview')

  const [editing, setEditing] = useState<PermitRead | null>(null)
  // The right to edit was taken away while the form was open.
  if (editing && !canEdit && !capabilitiesLoading) setEditing(null)
  const [highlightedId, setHighlightedId] = useState<number | null>(null)
  // Set by onSaved when a permit was just issued; consumed when the form closes.
  const createdRef = useRef<PermitRead | null>(null)
  const [lastCreated, setLastCreated] = useState<PermitRead | null>(null)
  // A deep-linked preview of a permit the list doesn't contain falls back to the full dialog once.
  const fallbackRef = useRef<number | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [printing, setPrinting] = useState(false)
  // Set by a row's Renew button: the detail dialog then starts on its renewal panel.
  const [renewingId, setRenewingId] = useState<number | null>(null)

  // Debounce the free-text search so a burst of keystrokes doesn't fire a
  // 500-row refetch (and a selection reset) per character.
  const debouncedQ = useDebouncedValue(q, 300)
  const params = useMemo(
    () => ({
      state: state || undefined,
      letter,
      zone: (zone || undefined) as PermitZone | undefined,
      q: debouncedQ || undefined,
      // Soonest to end first: that is what the office works down.
      sort: 'expiry' as const,
    }),
    [state, letter, zone, debouncedQ],
  )
  const filtersActive = Boolean(state || letter || zone || q)
  const detailId = detailOverlay.value === null ? null : Number(detailOverlay.value)
  const previewId = previewOverlay.value === null ? null : Number(previewOverlay.value)
  const formOpen = actionOverlay.value === 'new' || editing !== null

  // One replace-navigation, so no stale param survives (three setters would race on the same search string).
  const clearFilters = (): void => {
    const next = new URLSearchParams(location.search)
    for (const key of ['state', 'letter', 'zone', 'q']) next.delete(key)
    const search = next.toString()
    navigate({ search: search ? `?${search}` : '' }, { replace: true, state: location.state })
  }

  // The chips are one choice over two params: a date state, or what the letter needs.
  const chip = letter ?? (state || 'all')
  const setChip = (key: string | null): void => {
    const next = new URLSearchParams(location.search)
    next.delete('state')
    next.delete('letter')
    if (key && key !== 'all') next.set(LETTER_FILTERS.some((name) => name === key) ? 'letter' : 'state', key)
    const search = next.toString()
    navigate({ search: search ? `?${search}` : '' }, { replace: true, state: location.state })
  }

  const openRenewal = (id: number): void => {
    setRenewingId(id)
    detailOverlay.open(String(id))
  }

  useEffect(() => {
    if (capabilitiesLoading || actionOverlay.value !== 'new' || canCreate) return
    actionOverlay.close()
  }, [actionOverlay, actionOverlay.value, canCreate, capabilitiesLoading])

  const summaryQuery = useQuery({
    queryKey: ['permits-summary'],
    queryFn: () => api.permitsSummary(),
  })
  const listQuery = useQuery({
    queryKey: ['permits-list', params],
    queryFn: () => api.listPermits({ ...params, limit: 500 }),
  })

  const rows = listQuery.data?.items ?? []
  const summary = summaryQuery.data
  // Right after create the list may not have refetched yet: preview the record the form returned.
  const previewRow =
    previewId === null
      ? undefined
      : (rows.find((r) => r.id === previewId) ??
        (lastCreated?.id === previewId ? toListItem(lastCreated) : undefined))

  useEffect(() => {
    // `debouncedQ !== q`: right after a landing that cleared the search, the list still reflects the old query.
    if (previewId === null || !Number.isFinite(previewId) || previewRow || !listQuery.isSuccess || listQuery.isFetching || debouncedQ !== q) return
    if (fallbackRef.current === previewId) return
    fallbackRef.current = previewId
    const next = new URLSearchParams(location.search)
    next.delete('preview')
    next.set('open', String(previewId))
    navigate({ search: `?${next}` }, { replace: true, state: location.state })
  }, [previewId, previewRow, listQuery.isSuccess, listQuery.isFetching, debouncedQ, q, location.search, location.state, navigate])

  // Scroll the just-issued permit into view once its preview is closed, then fade the highlight.
  useEffect(() => {
    if (highlightedId === null || previewId !== null || listQuery.isFetching) return
    document
      .querySelector<HTMLElement>(`[data-permit-id="${highlightedId}"]`)
      ?.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' })
    const handle = window.setTimeout(() => setHighlightedId(null), 1800)
    return () => window.clearTimeout(handle)
  }, [highlightedId, previewId, listQuery.isFetching, reducedMotion])

  const letterPrefetch = usePrefetchLetter()

  // Selection drives Print. When the filter changes the visible set changes,
  // so clear the selection to avoid acting on now-hidden rows.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSelected(new Set())
  }, [params])

  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id))
  const toggleOne = (id: number): void =>
    setSelected((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const toggleAll = (): void =>
    setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))

  // Print fetches FULL records (people + vehicles) for the ticked rows — or the
  // whole filtered set when nothing is ticked — in one request.
  const printParams = useMemo(
    () => (selected.size ? { ...params, ids: [...selected].join(',') } : params),
    [selected, params],
  )
  const printQuery = useQuery({
    queryKey: ['permits-detailed', printParams],
    queryFn: () => api.listPermitsDetailed(printParams),
    enabled: printing,
    // Every print needs current approvals and rosters, including a repeat of the same selection.
    staleTime: 0,
  })
  // A retry can still carry the last print's data or error until the new read settles.
  const printSettled = printing && printQuery.fetchStatus === 'idle'

  // Once the detailed data has loaded (and the print view has committed to the
  // DOM), hand it to the browser to print.
  useEffect(() => {
    if (!printSettled) return
    if (printQuery.isError) {
      const overLimit = printQuery.error instanceof ApiError && printQuery.error.code === 'PERMIT_PRINT_LIMIT'
      toast.error(overLimit ? t('permits.printLimit') : t('permits.loadError'))
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPrinting(false)
      return
    }
    if (!printQuery.isSuccess) return
    window.print()
    setPrinting(false)
  }, [printSettled, printQuery.isSuccess, printQuery.isError, printQuery.error, t])

  const openNew = (): void => {
    setEditing(null)
    actionOverlay.open('new')
  }

  const total = summary && summary.active + summary.upcoming + summary.expiring + summary.expired + summary.revoked
  const statusTiles: FilterTile[] = [
    { key: 'all', label: t('permits.filters.all'), count: total ?? null, tone: 'neutral' },
    { key: 'attention', label: t('permits.summary.attention'), count: summary?.attention ?? null, tone: 'warning' },
    { key: 'active', label: t('permits.summary.overWeekLeft'), count: summary?.active ?? null, tone: 'success' },
    { key: 'expiring', label: t('permits.summary.expiring'), count: summary?.expiring ?? null, tone: 'warning' },
    { key: 'pending', label: t('permits.summary.pending'), count: summary?.pending ?? null, tone: 'info' },
    { key: 'upcoming', label: t('permits.summary.upcoming'), count: summary?.upcoming ?? null, tone: 'neutral' },
    { key: 'expired', label: t('permits.summary.expired'), count: summary?.expired ?? null, tone: 'destructive' },
    { key: 'revoked', label: t('permits.summary.revoked'), count: summary?.revoked ?? null, tone: 'neutral' },
  ]
  const zoneTiles: FilterTile[] = [
    { key: 'green', label: t('permits.summary.peopleGreen'), count: summary?.people_green ?? null, tone: 'success' },
    { key: 'red', label: t('permits.summary.peopleRed'), count: summary?.people_red ?? null, tone: 'destructive' },
    {
      key: 'work_residence',
      label: t('permits.summary.peopleWork'),
      count: summary?.people_work_residence ?? null,
      tone: 'info',
    },
  ]

  const quickFacts = (row: PermitListItem): { label: string; value: React.ReactNode }[] => {
    const w = permitWindow(t, i18n.language, row)
    const missing = missingScans(t, row)
    return [
      {
        label: t('permits.columns.zone'),
        value: <PermitAccessBadge accessAreas={row.access_areas} zones={row.zones} square />,
      },
      { label: t('permits.columns.window'), value: `${w.validity}${w.remaining ? ` · ${w.remaining}` : ''}` },
      { label: t('permits.columns.ends'), value: fmtLongDate(row.end_date, i18n.language) },
      ...(row.approval_state
        ? [{ label: t('permits.columns.approval'), value: <ApprovalBadge state={row.approval_state} /> }]
        : []),
      ...(missing ? [{ label: t('permits.missing.title'), value: <span className="text-warning">{missing}</span> }] : []),
      { label: t('permits.columns.people'), value: row.people_count },
      { label: t('permits.columns.vehicles'), value: row.vehicle_count },
      ...(row.has_document ? [{ label: t('permits.paper.title'), value: t('permits.paper.attached') }] : []),
    ]
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v === 'items' ? v : null)}
        className="flex min-h-0 flex-1 flex-col"
        // Even empty, a box ahead of the named-@page register costs a blank first sheet.
        data-print-hide
      >
        {/* Header + tabs: one band on the raised surface */}
        <header className="border-b border-border bg-surface px-4 pb-3 pt-3 md:px-6 md:pb-4 md:pt-5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[0.75em] font-medium uppercase tracking-[0.18em] text-muted-foreground">
                {t('permits.eyebrow')}
              </div>
              <h1 className="mt-1 text-xl font-bold tracking-tight text-foreground md:text-[1.7em]">
                {t(tab === 'items' ? 'permits.items.title' : 'permits.title')}
              </h1>
              <div className="mt-1 hidden text-[0.86em] text-muted-foreground md:block">
                {t(tab === 'items' ? 'permits.items.subtitle' : 'permits.subtitle')}
              </div>
            </div>
            <RefreshButton />
          </div>
          <TabsList className="mt-3 flex w-full items-stretch gap-1 rounded-lg border border-border bg-surface-tinted p-1 md:mt-4 md:inline-flex md:w-auto [[data-theme=dark]_&]:bg-background">
            <TabsTrigger value="security" className={tabCls}>
              {t('permits.tabs.security')}
            </TabsTrigger>
            <TabsTrigger value="items" className={tabCls}>
              {t('permits.tabs.items')}
            </TabsTrigger>
          </TabsList>
        </header>

        <div className="flex-1 overflow-y-auto px-4 pb-24 pt-3 md:px-6 md:pt-5" data-print-hide>
          <TabsContent value="security" className="mt-0">
            {isMobile ? (
              <>
                <input
                  className={`${fieldCls} mb-2.5 w-full min-w-0`}
                  placeholder={t('permits.filters.search')}
                  aria-label={t('permits.filters.search')}
                  value={q}
                  dir="auto"
                  onChange={(e) => setQ(e.target.value || null)}
                />
                <PermitFilterBar
                  label={t('permits.statusFilters')}
                  tiles={statusTiles}
                  value={chip}
                  onSelect={setChip}
                  layout="strip"
                  className="mb-2.5"
                />
                <div className="mb-2.5 flex flex-wrap items-center gap-2">
                  <FilterSheet
                    title={t('leaves.filters.title')}
                    triggerLabel={t('leaves.filters.button')}
                    activeCount={zone ? 1 : 0}
                    footer={
                      filtersActive ? (
                        <Button
                          type="button"
                          variant="ghost"
                          className="h-11 w-full"
                          onClick={clearFilters}
                        >
                          <X className="me-1.5 h-4 w-4" aria-hidden />
                          {t('permits.filters.clear')}
                        </Button>
                      ) : undefined
                    }
                  >
                    <div className="flex flex-col gap-4">
                      <label className="flex flex-col gap-1.5">
                        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground rtl:normal-case rtl:tracking-normal">
                          {t('permits.filters.zone')}
                        </span>
                        <select
                          className={`${fieldCls} w-full min-w-0`}
                          value={zone}
                          onChange={(e) => setZone(e.target.value || null)}
                          aria-label={t('permits.filters.zone')}
                        >
                          {ZONE_OPTIONS.map((z) => (
                            <option key={z || 'all'} value={z}>
                              {z === '' ? t('permits.filters.all') : t(`permits.zone.${z}`)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <div className="flex flex-col gap-1.5">
                        <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground rtl:normal-case rtl:tracking-normal">
                          {t('permits.zoneFilters')}
                        </span>
                        <PermitFilterBar
                          label={t('permits.zoneFilters')}
                          tiles={zoneTiles}
                          value={zone}
                          onSelect={setZone}
                          className="grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))]"
                        />
                      </div>
                    </div>
                  </FilterSheet>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-11 shrink-0 px-3"
                    aria-label={selected.size ? t('permits.printSelected', { count: selected.size }) : t('permits.print')}
                    onClick={() => setPrinting(true)}
                  >
                    <Printer className="h-4 w-4" aria-hidden />
                  </Button>
                </div>
                {canCreate && (
                  <Button
                    type="button"
                    size="sm"
                    className="mb-2.5 h-auto min-h-11 max-w-full whitespace-normal py-2 leading-snug"
                    onClick={openNew}
                  >
                    <Plus className="h-4 w-4 shrink-0" aria-hidden />
                    {t('permits.new')}
                  </Button>
                )}
              </>
            ) : (
              <>
                <input
                  className={`${fieldCls} mb-3 w-full md:h-11`}
                  placeholder={t('permits.filters.search')}
                  aria-label={t('permits.filters.search')}
                  value={q}
                  dir="auto"
                  onChange={(e) => setQ(e.target.value || null)}
                />
                <PermitFilterBar
                  label={t('permits.statusFilters')}
                  tiles={statusTiles}
                  value={chip}
                  onSelect={setChip}
                  layout="strip"
                  className="mb-3 md:flex-wrap"
                />

                {/* Toolbar */}
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <select
                    className={fieldCls}
                    value={zone}
                    onChange={(e) => setZone(e.target.value || null)}
                    aria-label={t('permits.zoneFilters')}
                  >
                    <option value="">{t('permits.filters.allZones')}</option>
                    {zoneTiles.map((tile) => (
                      <option key={tile.key} value={tile.key}>
                        {tile.count === null ? tile.label : t('permits.filters.zoneCount', { label: tile.label, count: tile.count })}
                      </option>
                    ))}
                  </select>
                  {filtersActive && (
                    <Button type="button" variant="ghost" size="sm" className={actionCls} onClick={clearFilters}>
                      <X className="me-1.5 h-4 w-4" aria-hidden />
                      {t('permits.filters.clear')}
                    </Button>
                  )}

                  <div className="flex items-center gap-2 ms-auto">
                    {selected.size > 0 && (
                      <span className="text-xs text-muted-foreground">
                        {t('permits.selectedCount', { count: selected.size })}
                        <button
                          type="button"
                          className="ms-1.5 font-medium text-primary hover:underline"
                          onClick={() => setSelected(new Set())}
                        >
                          {t('permits.clearSelection')}
                        </button>
                      </span>
                    )}
                    <Button type="button" variant="outline" size="sm" className={actionCls} onClick={() => setPrinting(true)}>
                      <Printer className="me-1.5 h-4 w-4" aria-hidden />
                      {selected.size ? t('permits.printSelected', { count: selected.size }) : t('permits.print')}
                    </Button>
                    {canCreate && (
                      <Button type="button" size="sm" className={actionCls} onClick={openNew}>
                        <Plus className="me-1.5 h-4 w-4" aria-hidden />
                        {t('permits.new')}
                      </Button>
                    )}
                  </div>
                </div>
              </>
            )}

            <p aria-live="polite" className="mb-2 min-h-4 text-xs text-muted-foreground">
              {listQuery.isSuccess && (
                <>
                  {t('permits.resultCount', { count: rows.length })}
                  {listQuery.data.total > rows.length &&
                    ` · ${t('permits.resultCapped', { shown: rows.length, total: listQuery.data.total })}`}
                </>
              )}
            </p>

            {/* Table / cards / states */}
            {listQuery.isError ? (
              <div className="rounded-xl border border-border bg-surface">
                <EmptyState
                  message={t('permits.loadError')}
                  actionLabel={t('common.retry')}
                  onAction={() => void listQuery.refetch()}
                />
              </div>
            ) : listQuery.isLoading ? (
              <div className="overflow-hidden rounded-xl border border-border">
                {Array.from({ length: 6 }).map((_, i) => (
                  <SkeletonRow key={i} cols={9} />
                ))}
              </div>
            ) : rows.length === 0 ? (
              <EmptyState
                icon={ShieldCheck}
                message={filtersActive ? t('permits.empty') : t('permits.emptyRegister')}
                {...(filtersActive
                  ? { actionLabel: t('permits.filters.clear'), onAction: clearFilters }
                  : canCreate
                    ? { actionLabel: t('permits.new'), onAction: openNew }
                    : {})}
              />
            ) : isMobile ? (
              <div className="flex flex-col gap-2.5">
                {rows.map((row) => (
                  <PermitCard
                    key={row.id}
                    row={row}
                    highlighted={highlightedId === row.id}
                    canRenew={canRenew}
                    onRenew={() => openRenewal(row.id)}
                    onOpen={() => previewOverlay.open(String(row.id))}
                    prefetch={letterPrefetch(row.book_id)}
                  />
                ))}
              </div>
            ) : (
              <Table className="text-start [&_th]:tracking-normal">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <input
                        type="checkbox"
                        aria-label={t('permits.selectAll')}
                        checked={allSelected}
                        onChange={toggleAll}
                        className="h-4 w-4 cursor-pointer accent-primary"
                      />
                    </TableHead>
                    <TableHead>{t('permits.columns.company')}</TableHead>
                    <TableHead>{t('permits.columns.people')}</TableHead>
                    <TableHead>{t('permits.columns.vehicles')}</TableHead>
                    <TableHead>{t('permits.columns.zone')}</TableHead>
                    <TableHead>{t('permits.columns.ends')}</TableHead>
                    <TableHead>{t('permits.columns.approval')}</TableHead>
                    <TableHead>{t('permits.columns.status')}</TableHead>
                    <TableHead className="text-end">{t('permits.columns.actions')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((row) => (
                    <PermitRowView
                      key={row.id}
                      row={row}
                      selected={selected.has(row.id)}
                      canRenew={canRenew}
                      onRenew={() => openRenewal(row.id)}
                      highlighted={highlightedId === row.id}
                      onToggle={() => toggleOne(row.id)}
                      onOpen={() => previewOverlay.open(String(row.id))}
                      prefetch={letterPrefetch(row.book_id)}
                    />
                  ))}
                </TableBody>
              </Table>
            )}
          </TabsContent>
          <TabsContent value="items" className="mt-0">
            <ItemPermitsTab />
          </TabsContent>
        </div>
      </Tabs>

      {/* Print-only view — mounted once the detailed records load, hidden on
          screen. The selected rows, or the whole filtered set when none ticked. */}
      {printSettled && printQuery.isSuccess && (
        <PermitPrintView permits={printQuery.data} scope={selected.size ? 'selected' : 'all'} />
      )}

      {/* Dialogs */}
      <PermitFormDialog
        open={formOpen}
        permit={editing}
        onOpenChange={(open) => {
          if (open) return
          setEditing(null)
          const created = createdRef.current
          if (created) {
            // Land on the new permit: ONE replace (not close + open, which would race
            // navigate(-1)). Dropping the overlay marker makes closing the preview stay
            // on the cleared register with the new row highlighted.
            createdRef.current = null
            const next = new URLSearchParams(location.search)
            for (const key of ['action', 'state', 'letter', 'zone', 'q']) next.delete(key)
            next.set('preview', String(created.id))
            navigate({ search: `?${next}` }, { replace: true, state: { ...(location.state as object | null), overlay: false } })
            return
          }
          if (actionOverlay.value === 'new') actionOverlay.close()
        }}
        onSaved={(p) => {
          if (!editing) {
            createdRef.current = p
            setLastCreated(p)
            setHighlightedId(p.id)
            toast.success(t('permits.createdToast'), { reference: p.permit_no ?? `#${p.id}` })
            return
          }
          // After editing from the detail dialog, keep the detail open on it.
          if (String(p.id) !== detailOverlay.value) detailOverlay.open(String(p.id))
        }}
      />
      {previewRow && (
        <PermitQuickView
          open
          onClose={previewOverlay.close}
          reference={previewRow.permit_no ?? `#${previewRow.id}`}
          title={previewRow.company}
          status={<StatusBadge row={previewRow} />}
          facts={quickFacts(previewRow)}
          bookId={previewRow.book_id ?? null}
          onOpenFull={() => {
            // Back can leave a Renew press behind; this opens the permit itself.
            setRenewingId(null)
            detailOverlay.open(String(previewRow.id), { preview: null })
          }}
        />
      )}
      {detailId !== null && Number.isFinite(detailId) && (
        <PermitDetailDialog
          // Remount per permit: a renewal opens in the same place and starts clean.
          key={detailId}
          permitId={detailId}
          open
          startRenewing={renewingId === detailId}
          onOpenPermit={(id) => {
            setRenewingId(null)
            setHighlightedId(id)
            const next = new URLSearchParams(location.search)
            next.set('open', String(id))
            navigate({ search: `?${next}` }, { replace: true, state: location.state })
          }}
          onOpenChange={(open) => {
            if (open) return
            setRenewingId(null)
            detailOverlay.close()
          }}
          onNotFound={() => {
            // Deleted elsewhere: a form open on top of it has nothing left to save to.
            setEditing(null)
            detailOverlay.close()
          }}
          onEdit={(p) => setEditing(p)}
        />
      )}
    </div>
  )
}

/** A just-created permit as a register row, until the list refetch includes it. */
function toListItem(p: PermitRead): PermitListItem {
  return {
    ...p,
    has_document: Boolean(p.document_name),
    first_person: p.people[0]?.name ?? null,
    first_plate: p.vehicles.find((vehicle) => vehicle.plate_no)?.plate_no ?? null,
    missing_ids: p.people.filter((person) => !person.id_doc_name).length,
    missing_licences: p.vehicles.filter((vehicle) => !vehicle.license_doc_name).length,
  }
}

function StatusBadge({ row }: { row: PermitListItem }): React.JSX.Element {
  const { t } = useTranslation()
  const { tone, label } = rowStatus(t, row)
  return <Badge tone={tone}>{label}</Badge>
}

function ApprovalBadge({ state }: { state: string }): React.JSX.Element {
  const { t } = useTranslation()
  return <Badge tone={approvalTone(state as PermitApprovalState)}>{t(`permits.approval.${state}`)}</Badge>
}

/** The first name or plate, and how many more there are. */
function FirstOf({ first, count, more }: { first: string | null | undefined; count: number; more: string }): React.JSX.Element {
  if (count === 0) return <span className="text-muted-foreground">—</span>
  return (
    <>
      {first ? <bdi className="block truncate">{first}</bdi> : null}
      {(count > 1 || !first) && <span className="block text-xs text-muted-foreground">{more}</span>}
    </>
  )
}

function PermitRowView({
  row,
  selected,
  highlighted,
  canRenew,
  onToggle,
  onOpen,
  onRenew,
  prefetch,
}: {
  row: PermitListItem
  selected: boolean
  highlighted: boolean
  canRenew: boolean
  onToggle: () => void
  onOpen: () => void
  onRenew: () => void
  prefetch: PrefetchHandlers
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { remaining } = permitWindow(t, i18n.language, row)
  const missing = missingScans(t, row)

  return (
    <TableRow
      data-permit-id={row.id}
      tabIndex={-1}
      className={cn('cursor-pointer', selected && 'bg-primary-soft/40', highlighted && 'bg-accent-soft')}
      onClick={onOpen}
      onPointerEnter={prefetch.onPointerEnter}
      onPointerLeave={prefetch.onPointerLeave}
    >
      <TableCell className="w-10" onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          aria-label={t('permits.selectRow', { no: row.permit_no ?? row.id })}
          checked={selected}
          onChange={onToggle}
          className="h-4 w-4 cursor-pointer accent-primary"
        />
      </TableCell>
      <TableCell className="max-w-[15rem]">
        <span className="block truncate font-semibold" dir="auto">{row.company}</span>
        <span className="block whitespace-nowrap font-mono text-xs text-muted-foreground">
          <bdi dir="ltr">{row.permit_no ?? `#${row.id}`}</bdi>
          {row.has_document && (
            <Paperclip className="ms-1.5 inline h-3 w-3 align-middle" aria-label={t('permits.paper.attached')} />
          )}
        </span>
      </TableCell>
      <TableCell className="max-w-[12rem]">
        <FirstOf
          first={row.first_person}
          count={row.people_count}
          more={row.first_person
            ? t('permits.more.people', { count: row.people_count - 1 })
            : t('permits.detail.peopleCount', { count: row.people_count })}
        />
        {missing && <span className="block text-xs text-warning">{missing}</span>}
      </TableCell>
      <TableCell className="max-w-[9rem]">
        <FirstOf
          first={row.first_plate}
          count={row.vehicle_count}
          more={row.first_plate
            ? t('permits.more.vehicles', { count: row.vehicle_count - 1 })
            : t('permits.detail.vehicleCount', { count: row.vehicle_count })}
        />
      </TableCell>
      <TableCell>
        <PermitAccessBadge accessAreas={row.access_areas} zones={row.zones} square />
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <span className="block font-medium tabular-nums">{fmtLongDate(row.end_date, i18n.language)}</span>
        {remaining && (
          <span className={cn('block text-xs', needsRenewal(row) ? 'text-warning' : 'text-muted-foreground')}>{remaining}</span>
        )}
      </TableCell>
      <TableCell>
        {row.approval_state ? <ApprovalBadge state={row.approval_state} /> : <span className="text-muted-foreground">—</span>}
      </TableCell>
      <TableCell>
        <StatusBadge row={row} />
        {row.renewed_by_id != null && <span className="mt-1 block text-xs text-muted-foreground">{t('permits.renew.done')}</span>}
      </TableCell>
      {/* Keyboard-reachable open (the row's onClick is mouse-only). */}
      <TableCell className="whitespace-nowrap text-end" onClick={(e) => e.stopPropagation()}>
        {canRenew && needsRenewal(row) && (
          <Button type="button" variant="outline" size="sm" onClick={onRenew}>
            {t('permits.actions.renew')}
          </Button>
        )}
        <Button type="button" variant="ghost" size="sm" onClick={onOpen} onFocus={prefetch.onFocus}>
          {t('permits.actions.view')}
        </Button>
      </TableCell>
    </TableRow>
  )
}

/** Mobile register row: the card opens the quick view, with Renew beside it when due. */
function PermitCard({
  row,
  highlighted,
  canRenew,
  onOpen,
  onRenew,
  prefetch,
}: {
  row: PermitListItem
  highlighted: boolean
  canRenew: boolean
  onOpen: () => void
  onRenew: () => void
  prefetch: PrefetchHandlers
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { remaining } = permitWindow(t, i18n.language, row)
  const missing = missingScans(t, row)
  const others = row.people_count - 1

  return (
    <div
      data-permit-id={row.id}
      className={cn(
        'min-w-0 rounded-xl border border-border bg-surface transition-colors hover:border-border-strong motion-reduce:transition-none',
        highlighted && 'bg-accent-soft',
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        {...prefetch}
        className="flex min-h-11 w-full min-w-0 flex-col gap-2 rounded-xl p-3.5 text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="flex flex-wrap items-start justify-between gap-2">
          <span className="min-w-0 font-semibold [overflow-wrap:anywhere]"><bdi>{row.company}</bdi></span>
          <StatusBadge row={row} />
        </span>
        <span className="text-xs text-muted-foreground">
          {row.first_person && (
            <>
              <bdi>{row.first_person}</bdi>
              {others > 0 && ` ${t('permits.more.people', { count: others })}`}
              {' · '}
            </>
          )}
          {row.vehicle_count > 0 && (
            <>
              <span className="sr-only">{t('permits.columns.vehicles')}</span>
              <Car className="inline h-3.5 w-3.5 align-text-bottom" aria-hidden /> <bdi className="tabular-nums">{row.vehicle_count}</bdi>
              {' · '}
            </>
          )}
          <bdi dir="ltr" className="font-mono">{row.permit_no ?? `#${row.id}`}</bdi>
          {row.has_document && (
            <Paperclip className="ms-1.5 inline h-3 w-3 align-middle" aria-label={t('permits.paper.attached')} />
          )}
        </span>
        <PermitAccessBadge accessAreas={row.access_areas} zones={row.zones} square />
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {t('permits.detail.ends', { date: fmtLongDate(row.end_date, i18n.language) })}
            {remaining && (
              <span className={cn('block text-xs', needsRenewal(row) ? 'text-warning' : 'text-muted-foreground')}>{remaining}</span>
            )}
          </span>
          {row.approval_state && <ApprovalBadge state={row.approval_state} />}
        </span>
        {missing && <span className="text-xs text-warning">{missing}</span>}
        {row.renewed_by_id != null && <span className="text-xs text-muted-foreground">{t('permits.renew.done')}</span>}
      </button>
      {canRenew && needsRenewal(row) && (
        <div className="px-3.5 pb-3.5">
          <Button type="button" variant="outline" className="h-11 w-full" onClick={onRenew}>
            {t('permits.actions.renew')}
          </Button>
        </div>
      )}
    </div>
  )
}

/**
 * Detailed, multi-page print. Hidden on screen (`hidden`), revealed by the
 * print stylesheet (`print:block`). Global @media print rules hide the app
 * chrome + `data-print-hide` content, so only this reaches the paper.
 *
 * One block per permit — header facts + full people & vehicle tables — so the
 * printout carries ALL of a permit's data, not just the register summary.
 * A permit that fits on one sheet never splits across two.
 */
function PermitPrintView({
  permits,
  scope,
}: {
  permits: PermitRead[]
  scope: 'selected' | 'all'
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    // print-register = the named @page that carries this printout's 12mm margin
    // (the default @page has none, so the record sheet prints full-bleed).
    <div className="print-register hidden bg-white p-0 text-black print:block">
      <div className="mb-5 flex break-after-avoid items-center justify-between gap-5">
        <div>
          <h1 className="text-xl font-bold">{t('permits.printout.title')}</h1>
          <p className="text-xs text-neutral-600">
            {t(scope === 'selected' ? 'permits.printout.subtitleSelected' : 'permits.printout.subtitleAll', {
              count: permits.length,
            })}
          </p>
        </div>
        {/* A company register, about no one employee: PROTECT paper. */}
        <img {...STATIONERY.protect.logo} alt={STATIONERY.protect.name} className="h-[19mm] w-auto shrink-0" />
      </div>
      <div className="space-y-5">
        {permits.map((p) => (
          <PermitPrintCard key={p.id} permit={p} />
        ))}
      </div>
    </div>
  )
}

function PermitPrintCard({ permit }: { permit: PermitRead }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const people = permit.people.filter((p) => p.removed_at === null)
  const vehicles = permit.vehicles.filter((v) => v.removed_at === null)
  // No longer asked for, so these columns show only where an earlier permit has them.
  const showType = vehicles.some((v) => v.vehicle_type)
  const showDriver = vehicles.some((v) => v.driver_name)
  return (
    <section className="break-inside-avoid border-t-2 text-[11px] leading-snug wrap-anywhere">
      <div className="flex break-after-avoid items-baseline gap-3 pt-2">
        <bdi dir="ltr" className="font-mono font-bold">{permit.permit_no ?? `#${permit.id}`}</bdi>
        <h2 className="min-w-0 flex-1 text-[14px] font-bold"><bdi>{permit.company}</bdi></h2>
        <span className="font-semibold">{rowStatus(t, permit).label}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
        <span>
          {t('permits.validityFrom', {
            period: t(`permits.validityPeriod.${permit.validity.unit}`, { count: permit.validity.value }),
            date: fmtLongDate(permit.start_date, i18n.language),
          })}
        </span>
        <PermitAccessBadge accessAreas={permit.access_areas} zones={permit.zones} square />
        {permit.purpose && <bdi className="text-neutral-600">{permit.purpose}</bdi>}
      </div>

      {/* People */}
      <table className="w-full table-fixed border-collapse">
        <thead>
          <tr>
            <PrintTh className="w-[5%]">#</PrintTh>
            <PrintTh className="w-[31%]">{t('permits.person.name')}</PrintTh>
            <PrintTh className="w-[25%]">{t('permits.person.uaeId')}</PrintTh>
            <PrintTh>{t('permits.person.nationality')}</PrintTh>
            <PrintTh>{t('permits.person.role')}</PrintTh>
          </tr>
        </thead>
        <tbody>
          {people.length === 0 ? (
            <tr>
              <PrintTd className="text-neutral-500" colSpan={5}>
                {t('permits.detail.noPeople')}
              </PrintTd>
            </tr>
          ) : (
            people.map((p, i) => (
              <tr key={p.id} className="break-inside-avoid border-t">
                <PrintTd>{i + 1}</PrintTd>
                <PrintTd dir="auto">{p.name}</PrintTd>
                <PrintTd dir="ltr" className="font-mono">{p.uae_id ?? ''}</PrintTd>
                <PrintTd dir="auto">{p.nationality ?? ''}</PrintTd>
                <PrintTd dir="auto">{p.role ?? ''}</PrintTd>
              </tr>
            ))
          )}
        </tbody>
      </table>

      {/* Vehicles */}
      {vehicles.length > 0 && (
        <table className="mt-2 w-full table-fixed border-collapse text-[10px]">
          <thead>
            <tr>
              <PrintTh>{t('permits.vehicle.plate')}</PrintTh>
              <PrintTh>{t('permits.vehicle.plateEmirate')}</PrintTh>
              <PrintTh>{t('permits.vehicle.plateCategory')}</PrintTh>
              <PrintTh>{t('permits.vehicle.trafficNo')}</PrintTh>
              <PrintTh className="w-[13%]">{t('permits.vehicle.makeModel')}</PrintTh>
              {showType && <PrintTh>{t('permits.vehicle.vehicleType')}</PrintTh>}
              <PrintTh>{t('permits.vehicle.colour')}</PrintTh>
              <PrintTh className="w-[13%]">{t('permits.vehicle.regExpiry')}</PrintTh>
              {showDriver && <PrintTh className="w-[16%]">{t('permits.vehicle.driver')}</PrintTh>}
            </tr>
          </thead>
          <tbody>
            {vehicles.map((v) => (
              <tr key={v.id} className="break-inside-avoid border-t">
                <PrintTd dir="ltr" className="font-mono">{v.plate_no ?? ''}</PrintTd>
                <PrintTd dir="auto">{v.plate_emirate ?? ''}</PrintTd>
                <PrintTd dir="auto">{v.plate_category ?? ''}</PrintTd>
                <PrintTd dir="ltr" className="font-mono">{v.traffic_no ?? ''}</PrintTd>
                <PrintTd dir="auto">{v.make_model ?? ''}</PrintTd>
                {showType && <PrintTd dir="auto">{v.vehicle_type ?? ''}</PrintTd>}
                <PrintTd dir="auto">{v.colour ?? ''}</PrintTd>
                <PrintTd dir="ltr" className="font-mono">{v.reg_expiry ? fmtDate(v.reg_expiry) : ''}</PrintTd>
                {showDriver && <PrintTd dir="auto">{v.driver_name ?? ''}</PrintTd>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}

function PrintTh({
  children,
  className = '',
}: {
  children: React.ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <th scope="col" className={`py-1 pe-2 text-start align-bottom font-semibold text-neutral-600 ${className}`}>
      {children}
    </th>
  )
}

function PrintTd({
  children,
  className = '',
  colSpan,
  dir,
}: {
  children: React.ReactNode
  className?: string
  colSpan?: number
  dir?: 'auto' | 'ltr' | 'rtl'
}): React.JSX.Element {
  return (
    <td colSpan={colSpan} className={`py-1.5 pe-2 text-start align-top ${className}`}>
      <bdi dir={dir}>{children}</bdi>
    </td>
  )
}
