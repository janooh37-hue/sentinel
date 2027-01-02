import { useContext, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from '@/lib/toast'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { CalendarDays, CircleCheck, Pencil } from 'lucide-react'
import {
  api,
  apiErrorMessage,
  type DashboardLayout,
  type DashboardQuickActionConfig,
  type DashboardSummary,
} from '@/lib/api'
import { AppLockContext } from '@/lib/appLockContext'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { approvalQueueUrl } from '@/lib/approvals'
import { bidi } from '@/lib/bidi'
import { FRIDAY_DUTY_MANAGE_CAP } from '@/lib/fridayDutyAccess'
import { WidgetEditDialog } from '@/components/dashboard/WidgetEditDialog'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet'
import {
  AddWidgetsPanel,
  CustomizeBanner,
  WidgetControls,
} from '@/components/dashboard/CustomizeWidgets'
import {
  DEFAULT_LAYOUT,
  MAX_VISIBLE_QUICK_ACTIONS,
  QUICK_ACTION_IDS,
  WIDGET_IDS,
  isQuickActionAllowed,
  mergeQuickActionsPreservingDenied,
  packLayout,
  resolveLayout,
  rowsPerHeight,
  tierOf,
  widgetsForApi,
  type PackedWidget,
  type QuickActionId,
  type WidgetId,
  type WidgetSize,
  type WidgetSource,
  type ResolvedDashboardLayout,
} from '@/lib/dashboardLayout'
import { hijriToday } from '@/lib/hijri'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import { useAuth } from '@/lib/authContext'
import { useCapabilities } from '@/lib/useCapabilities'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useIsMobile } from '@/lib/useIsMobile'
import { canStartService } from '@/lib/paperAccess'
import { QUICK_ACTION_META } from '@/lib/quickActions'
import { useIdentity } from '@/lib/useIdentity'
import { useWorkforceGlance } from '@/lib/workforceGlance'
import { hasResult } from '@/lib/queryFailure'
import { PullToRefresh } from '@/components/refresh/PullToRefresh'
import { RefreshButton } from '@/components/refresh/RefreshButton'
import { DashboardHeroBadges } from './DashboardHeroBadges'
import { FridayRosterReminder } from './FridayRosterReminder'
import { approvedLeaveOn, approvedLeaveEnding, summaryEmployeeName } from './widgets/peopleWidgetData'
import { WorkforceCoverageSheet } from './widgets/WorkforceCoverageSheet'
import { DashboardRuntimeContext } from './widgets/dashboardWidgetContext'
import { widgetRegistry } from './widgetRegistry'
import { ScopedReporterDashboard } from './ScopedReporterDashboard'

export type DashboardPage = 'employees' | 'services' | 'books' | 'leaves' | 'ledger' | 'settings' | 'dashboard'
export interface DashboardPageProps { onNavigate: (page: DashboardPage) => void }

const HOME_GROUPS = ['services', 'work', 'people', 'operations'] as const
type HomeGroup = (typeof HOME_GROUPS)[number]
const HOME_GROUP: Record<WidgetSource, HomeGroup> = {
  services: 'services',
  today: 'work', approvals: 'work', records: 'work', ledger: 'work',
  employees: 'people', leaves: 'people', workforce: 'people',
  permits: 'operations', store: 'operations',
}
const homeGroupOf = (id: WidgetId): HomeGroup => HOME_GROUP[widgetRegistry[id].source]
function groupHome<T extends { id: WidgetId }>(widgets: readonly T[]) {
  const sections: { key: string; group: HomeGroup | 'more'; widgets: T[] }[] = []
  for (const widget of widgets) {
    const group = homeGroupOf(widget.id)
    const last = sections.at(-1)
    if (last?.group === group || last?.group === 'more') {
      last.widgets.push(widget)
      continue
    }
    // Older saved layouts interleave categories. Pack the mixed tail together
    // rather than repeating headings or stretching each small tile to a row.
    const repeated = sections.some(section => section.group === group)
    sections.push({ key: widget.id, group: repeated ? 'more' : group, widgets: [widget] })
  }
  return sections
}

// A new or reset Home leads with the service shortcuts, then one section per
// group. A saved layout, including a migrated layout, keeps its own order.
const homeDefaults = {
  ...DEFAULT_LAYOUT,
  widgets: widgetsForApi([...DEFAULT_LAYOUT.widgets].sort(
    (a, b) => HOME_GROUPS.indexOf(homeGroupOf(a.id)) - HOME_GROUPS.indexOf(homeGroupOf(b.id)),
  )),
}

export function DashboardPage(props: DashboardPageProps): React.JSX.Element {
  const { user } = useAuth()
  const role = scopedRoleOf(user)
  if (role !== null) return <ScopedReporterDashboard key={`${role}:${user?.id ?? 0}`} role={role} />
  return <GenericDashboardPage key={user?.id ?? 'anonymous'} {...props} />
}


function GenericDashboardPage({ onNavigate }: DashboardPageProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const { has, isLoading: capabilitiesLoading } = useCapabilities()
  const { identity } = useIdentity()
  const { user } = useAuth()
  const qc = useQueryClient()
  const isMobile = useIsMobile()
  const summaryQuery = useQuery({
    queryKey: ['dashboard'],
    queryFn: api.getDashboardSummary,
    staleTime: 60_000,
  })
  const approvals = useApprovalSummary()
  const approvalSummary = approvals.data
  const locked = useContext(AppLockContext)
  const workforce = useWorkforceGlance(capabilitiesLoading ? null : user, has, !locked)
  const layoutQuery = useQuery<DashboardLayout | null>({
    queryKey: ['dashboard-layout', user?.id],
    queryFn: api.getDashboardLayout,
    enabled: Boolean(user),
  })
  const layout = useMemo(() => layoutQuery.data ? resolveLayout(layoutQuery.data) : homeDefaults, [layoutQuery.data])
  const [draft, setDraft] = useState<ResolvedDashboardLayout | null>(null)
  const editing = draft !== null
  const activeLayout = draft ?? layout
  const [quickActionsDialogOpen, setQuickActionsDialogOpen] = useState(false)
  const [addWidgetsOpen, setAddWidgetsOpen] = useState(false)
  const [coverageOpen, setCoverageOpen] = useState(false)
  const boardRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const customizeRef = useRef<HTMLButtonElement>(null)
  const focusAfterMove = useRef<{ id: string; control: string } | null>(null)
  const focusCustomize = useRef(false)
  const focusAfterRemove = useRef<WidgetId | null>(null)

  useLayoutEffect(() => {
    if (focusCustomize.current && !draft) {
      customizeRef.current?.focus()
      focusCustomize.current = false
    }
    if (focusAfterRemove.current) {
      const canvas = canvasRef.current
      const phone = window.matchMedia('(max-width: 639px)').matches
      const add = phone
        ? document.querySelector<HTMLButtonElement>('[data-control="add"]:not(:disabled)')
        : canvas?.querySelector<HTMLButtonElement>(
          `[data-add-widget-id="${focusAfterRemove.current}"]:not(:disabled)`,
        )
      const target = add ?? canvas?.querySelector<HTMLButtonElement>('[data-control="save"]:not(:disabled)')
      target?.focus()
      focusAfterRemove.current = null
    }
    const target = focusAfterMove.current
    if (!target) return
    boardRef.current
      ?.querySelector<HTMLElement>(
        `[data-widget-id="${target.id}"] [data-control="${target.control}"]`,
      )
      ?.focus()
    focusAfterMove.current = null
  }, [draft])

  const updateLayout = useMutation({
    mutationFn: (next: DashboardLayout) => {
      if (!user) throw new Error('Cannot save a dashboard layout without an authenticated user')
      return api.updateDashboardLayout(next)
    },
    onSuccess: (saved) => {
      qc.setQueryData(['dashboard-layout', user?.id], saved)
      toast.success(t('dashboard.customize.saved'))
    },
    onError: (err: Error) => toast.error(apiErrorMessage(err)),
  })
  const availableIds = WIDGET_IDS.filter((id) =>
    widgetRegistry[id].available({
      has,
      approvalSummary,
      capabilitiesLoading,
      workforceAccess: workforce.access,
    }),
  )
  // Never mount or query default widgets before a private layout is known.
  const visibleWidgets = !editing && layoutQuery.data === undefined ? [] : activeLayout.widgets
    .filter((widget) => widget.visible && availableIds.includes(widget.id))
  const showReceived = visibleWidgets.some(({ id }) => id === 'waiting_approvals')
  const showSent = visibleWidgets.some(({ id }) => id === 'sent_approvals')
  const queues: { to: string; label: string; count: number }[] = []
  if (!editing && hasResult(approvals) && approvalSummary) {
    if (showReceived && approvalSummary.available_received_kinds?.includes('approver') && approvalSummary.signature.count > 0) {
      queues.push({ to: approvalQueueUrl({ tab: 'received', kind: 'sign', status: 'pending', sort: 'newest', page: 1 }), label: t('dashboard.hero.sign'), count: approvalSummary.signature.count })
    }
    if (showReceived && approvalSummary.available_received_kinds?.includes('reviewer') && approvalSummary.review.count > 0) {
      queues.push({ to: approvalQueueUrl({ tab: 'received', kind: 'review', status: 'pending', sort: 'newest', page: 1 }), label: t('dashboard.hero.review'), count: approvalSummary.review.count })
    }
    if (showSent && approvalSummary.can_view_sent && approvalSummary.returned_count > 0) {
      queues.push({ to: approvalQueueUrl({ tab: 'sent', status: 'returned', sort: 'newest', page: 1 }), label: t('dashboard.hero.revise'), count: approvalSummary.returned_count })
    }
  }
  const queuesClear = !editing && hasResult(approvals) && approvalSummary !== undefined && (showReceived || showSent) && queues.length === 0
  const assignmentsError = approvals.isError && !approvalSummary && !showSent && activeLayout.widgets.some(({ id, visible }) => visible && id === 'waiting_approvals')
  const leaveSummary = has('leaves.view') && hasResult(summaryQuery) && summaryQuery.data?.totals.on_leave_today != null ? summaryQuery.data : null
  const leaveError = has('leaves.view') && summaryQuery.isError
  const showNext = queues.length > 0 || queuesClear || assignmentsError || leaveSummary !== null || leaveError
  const cols = isMobile ? 2 : activeLayout.canvas_width === 'wide' ? 6 : 4
  // A two-row empty queue would otherwise inherit two full rows of its
  // neighbours. Pack it as a summary without changing the user's saved size.
  const boardWidgets = editing ? visibleWidgets : visibleWidgets.map((widget) => {
    if (widget.size === 'L' && (
      (widget.id === 'waiting_approvals' && approvalSummary?.actionable_count === 0) ||
      (widget.id === 'on_leave_today' && summaryQuery.data?.on_leave_today.length === 0)
    )) return { id: widget.id, size: 'M' as const }
    return widget
  })
  const editPlaced = editing ? packLayout(boardWidgets, cols).placed : []
  const sections = editing ? [] : groupHome(boardWidgets).map(({ key, group, widgets }) => ({
    key, group, placed: packLayout(widgets, cols).placed,
  }))
  const catalog = availableIds.map((id) => ({
    id,
    title: t(widgetRegistry[id].titleKey),
    source: widgetRegistry[id].source,
  }))
  const quickActionLabels = Object.fromEntries(
    QUICK_ACTION_IDS.map((id) => [
      id,
      t(`dashboard.quickActionLabels.${QUICK_ACTION_META[id].slug}`),
    ]),
  ) as Record<QuickActionId, string>
  const allowedQuickActions = activeLayout.quick_actions.filter((item) =>
    isQuickActionAllowed(item.id, has) && canStartService(item.id, has, user),
  )
  const allowedQuickActionDefaults = DEFAULT_LAYOUT.quick_actions.filter((item) =>
    isQuickActionAllowed(item.id, has) && canStartService(item.id, has, user),
  )
  const coverageOperationalDate = workforce.operationalDate ?? ''
  const welcomeName = !isMobile && identity?.linked && ((isAr && identity.name_ar) || identity.name_en)
  const today = siteToday()
  const date = new Date(`${today}T12:00:00`)
  const hijri = hijriToday()

  const changeSize = (id: WidgetId, size: WidgetSize) => {
    setDraft((current) =>
      current && {
        ...current,
        widgets: current.widgets.map((widget) =>
          widget.id === id ? { ...widget, size } : widget,
        ),
      },
    )
  }
  const moveWidget = (id: WidgetId, targetId: WidgetId, control: string) => {
    if (!draft || id === targetId) return
    const next = [...draft.widgets]
    const from = next.findIndex((widget) => widget.id === id)
    const target = next.findIndex((widget) => widget.id === targetId)
    if (from < 0 || target < 0) return
    next.splice(target, 0, next.splice(from, 1)[0]!)
    focusAfterMove.current = { id, control }
    setDraft({ ...draft, widgets: widgetsForApi(next) })
  }
  const moveRelative = (id: WidgetId, index: number, direction: -1 | 1) => {
    const target = visibleWidgets[index + direction]
    if (target) moveWidget(id, target.id, 'menu')
  }
  const allowDrop = (event: DragEvent<HTMLElement>) => {
    if (editing && !updateLayout.isPending && event.dataTransfer.types.includes('text/plain')) {
      event.preventDefault()
    }
  }
  const dropWidget = (event: DragEvent<HTMLElement>, id: WidgetId) => {
    if (!editing || updateLayout.isPending) return
    event.preventDefault()
    const from = event.dataTransfer.getData('text/plain') as WidgetId
    if (visibleWidgets.some((item) => item.id === from)) moveWidget(from, id, 'drag')
  }
  const removeWidget = (id: WidgetId) => {
    focusAfterRemove.current = id
    setDraft({
      ...activeLayout,
      widgets: activeLayout.widgets.map((item) =>
        item.id === id ? { ...item, visible: false } : item,
      ),
    })
  }
  const addWidget = (id: WidgetId) => {
    const item = activeLayout.widgets.find((widget) => widget.id === id)!
    setDraft({
      ...activeLayout,
      widgets: widgetsForApi([
        ...activeLayout.widgets.filter((widget) => widget.id !== id),
        { ...item, visible: true, size: 'S' },
      ]),
    })
  }
  const closeCustomize = () => {
    focusCustomize.current = true
    setAddWidgetsOpen(false)
    setDraft(null)
  }
  const saveLayout = () => {
    updateLayout.mutate(
      { ...activeLayout, widgets: widgetsForApi(activeLayout.widgets) },
      { onSuccess: closeCustomize },
    )
  }
  const saveQuickActions = (items: DashboardQuickActionConfig[]) => {
    setDraft({
      ...activeLayout,
      quick_actions: mergeQuickActionsPreservingDenied(activeLayout.quick_actions, items),
    })
    setQuickActionsDialogOpen(false)
  }

  const renderWidget = (box: PackedWidget, index: number) => {
    const id = box.id as WidgetId
    const { Component, titleKey } = widgetRegistry[id]
    const title = t(titleKey)
    const widget = visibleWidgets.find((item) => item.id === id)!
    return (
      <article
        key={id}
        data-widget-id={id}
        aria-label={title}
        className={`relative min-w-0 bg-surface ${
          editing ? 'flex min-h-0 flex-col overflow-hidden rounded-lg ring-1 ring-border-strong' : ''
        }`}
        style={{
          gridColumn: `${box.c + 1} / span ${box.w}`,
          gridRow: `${box.r + 1} / span ${box.h}`,
        }}
        onDragOver={allowDrop}
        onDrop={(event) => dropWidget(event, id)}
      >
        {editing && (
          <WidgetControls
            item={widget}
            title={title}
            atStart={index === 0}
            atEnd={index === visibleWidgets.length - 1}
            isSaving={updateLayout.isPending}
            onSize={(size) => changeSize(id, size)}
            onMove={(direction) => moveRelative(id, index, direction)}
            onRemove={() => removeWidget(id)}
            onEditTiles={
              id === 'quick_actions'
                ? () => setQuickActionsDialogOpen(true)
                : undefined
            }
          />
        )}
        <div
          className={editing ? 'pointer-events-none min-h-0 flex-1 overflow-hidden' : undefined}
          inert={editing}
        >
          <DashboardRuntimeContext.Provider
            value={{
              layout: activeLayout,
              editing,
              has,
              onNavigate,
              onOpenCoverage: () => setCoverageOpen(true),
              box: { w: box.w, h: box.h, cols },
            }}
          >
            <Component tier={tierOf(box.w, box.h)} rows={rowsPerHeight(box.h)} />
          </DashboardRuntimeContext.Provider>
        </div>
      </article>
    )
  }
  const gridStyle = { gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: editing ? '9.25rem' : 'max-content' }
  const hasQueueRow = queues.length > 0 || queuesClear || assignmentsError
  const leave = leaveError || leaveSummary ? (
    <>
      {leaveSummary && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 text-sm">
          <CalendarDays aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <LeaveEvents summary={leaveSummary} today={today} />
        </div>
      )}
      {leaveError && (
        <DashboardAlert
          className="my-1 flex-1"
          message={t(leaveSummary ? 'common.refreshFailed' : 'dashboard.hero.leaveError')}
          onRetry={summaryQuery.refetch}
        />
      )}
    </>
  ) : null

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <div className="min-h-0 flex-1">
        <PullToRefresh scrollerClassName={editing ? 'max-sm:scroll-pb-32' : ''}>
          <div
            ref={canvasRef}
            data-canvas-width={activeLayout.canvas_width}
            className={`w-full px-3 pb-10 pt-3.5 sm:px-4 md:px-7 md:pb-12 md:pt-6 ${editing ? 'max-sm:pb-24' : ''} ${
              activeLayout.canvas_width === 'wide' ? '' : 'mx-auto max-w-[1180px]'
            }`}
          >
            <header className="mb-5 space-y-3 md:mb-7 md:space-y-4">
              <div className="flex items-start justify-between gap-3 max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:items-center max-md:gap-y-1">
                <div className="min-w-0 space-y-1 max-md:contents">
                <h1 className="min-w-0 text-xl font-semibold leading-tight tracking-tight text-foreground md:text-[1.75rem] md:[overflow-wrap:anywhere]">
                  {welcomeName ? t('dashboard.welcomeBack', { name: bidi(welcomeName) }) : t('dashboard.welcomeBackGuest')}
                </h1>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm leading-relaxed text-muted-foreground max-md:col-span-full max-md:row-start-2">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <time dateTime={today} className="font-medium text-foreground">{date.toLocaleDateString(isAr ? 'ar-AE' : 'en-GB', {
                      weekday: 'long', day: 'numeric', month: 'long', numberingSystem: 'latn',
                    })}</time>
                    {hijri && <bdi dir="rtl" lang="ar">{hijri}</bdi>}
                  </div>
                  <DashboardHeroBadges
                    isAr={isAr}
                    accountId={user?.id}
                    dutyState={workforce.dutyState}
                    crews={workforce.snapshot?.current_shift.crews}
                  />
                </div>
                </div>
                <div className="flex shrink-0 items-center gap-1 max-md:[&>button]:min-h-11 max-md:[&>button]:min-w-11">
                  <RefreshButton />
                  <button
                    ref={customizeRef}
                    type="button"
                    aria-expanded={editing}
                    aria-label={t('dashboard.customize.action')}
                    disabled={editing || !user || layoutQuery.data === undefined}
                    onClick={() => setDraft(structuredClone(layout))}
                    className="inline-flex min-h-9 items-center justify-center gap-2 rounded-md px-2 text-sm font-medium text-primary-text hover:bg-surface-tinted disabled:opacity-50"
                  >
                    <Pencil className="size-4" aria-hidden />
                    <span className="hidden sm:inline">{t('dashboard.customize.action')}</span>
                  </button>
                </div>
              </div>
              {has(FRIDAY_DUTY_MANAGE_CAP) && <FridayRosterReminder today={today} />}
              {showNext && (
                <section
                  aria-labelledby="dashboard-next-title"
                  className="overflow-hidden rounded-lg border border-border-strong border-s-4 border-s-primary bg-surface shadow-sm"
                >
                  <div className="flex flex-col gap-2 px-3 py-3 sm:px-4 md:flex-row md:items-center md:gap-5">
                    <h2 id="dashboard-next-title" className="shrink-0 text-[0.9375rem] font-semibold text-foreground md:min-w-32">
                      {t('dashboard.hero.nextTitle')}
                    </h2>
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2">
                      {hasQueueRow ? <div className="contents">
                      {queues.map((queue) => <WorkLink key={queue.to} {...queue} />)}
                      {queuesClear && (
                        <p className="flex min-h-9 items-center gap-2 text-sm text-foreground">
                          <CircleCheck aria-hidden className="size-4 shrink-0 text-success" />
                          {t('dashboard.hero.clear')}
                        </p>
                      )}
                      {assignmentsError && (
                        <DashboardAlert message={t('dashboard.hero.assignmentsError')} onRetry={approvals.refetch} />
                      )}
                      </div> : leave}
                    </div>
                  </div>
                  {hasQueueRow && leave && (
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-hairline px-3 py-1.5 text-sm sm:px-4">
                      {leave}
                    </div>
                  )}
                </section>
              )}
              {layoutQuery.isError && (
                <DashboardAlert message={t(hasResult(layoutQuery) ? 'common.refreshFailed' : 'dashboard.customize.loadError')} onRetry={layoutQuery.refetch} />
              )}
            </header>
            {editing && (
              <Sheet open={addWidgetsOpen} onOpenChange={setAddWidgetsOpen}>
                <CustomizeBanner
                  width={activeLayout.canvas_width ?? 'compact'}
                  onWidth={(width) => setDraft({ ...activeLayout, canvas_width: width })}
                  onReset={() => setDraft(structuredClone(homeDefaults))}
                  onCancel={closeCustomize}
                  isSaving={updateLayout.isPending}
                  onSave={saveLayout}
                />
                <SheetContent
                  aria-describedby={undefined}
                  className="w-[min(100%,24rem)] overflow-y-auto pb-[var(--safe-bottom)] pt-[var(--safe-top)]"
                >
                  <div className="flex items-center justify-between gap-2 px-4 py-2">
                    <SheetTitle className="font-semibold">{t('dashboard.customize.addTitle')}</SheetTitle>
                    <SheetClose asChild>
                      <button
                        type="button"
                        aria-label={t('dashboard.customize.closeCatalog')}
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <span aria-hidden>×</span>
                      </button>
                    </SheetClose>
                  </div>
                  <AddWidgetsPanel entries={catalog} widgets={activeLayout.widgets} isSaving={updateLayout.isPending} onAdd={addWidget} />
                </SheetContent>
              </Sheet>
            )}
            <div className="flex flex-col items-start gap-4 lg:flex-row">
              <div
                ref={boardRef}
                data-testid="widget-grid"
                data-columns={cols}
                aria-busy={layoutQuery.isPending}
                className={editing ? 'grid w-full min-w-0 flex-1 gap-3' : 'flex w-full min-w-0 flex-1 flex-col gap-6 empty:hidden md:gap-8'}
                style={editing ? gridStyle : undefined}
              >
                {editing ? editPlaced.map(renderWidget) : sections.map(({ key, group, placed }) => {
                  const grid = (
                    <div className="grid gap-px overflow-clip rounded-lg border border-border-strong bg-border shadow-sm" style={gridStyle}>
                      {placed.map(renderWidget)}
                    </div>
                  )
                  // A lone widget is already named by its own header.
                  if (placed.length < 2) return <div key={key} data-home-group={group}>{grid}</div>
                  return (
                    <section key={key} data-home-group={group} aria-labelledby={`dashboard-group-${key}`}>
                      <h2 id={`dashboard-group-${key}`} className="mb-2.5 flex items-center gap-2 text-[0.9375rem] font-semibold text-foreground">
                        <span aria-hidden className="h-4 w-1 shrink-0 rounded-full bg-primary" />
                        {t(`dashboard.groups.${group}`)}
                      </h2>
                      {grid}
                    </section>
                  )
                })}
              </div>
              {editing && (
                <div className="hidden w-full sm:block lg:sticky lg:top-4 lg:w-64 lg:shrink-0">
                  <AddWidgetsPanel
                    entries={catalog}
                    widgets={activeLayout.widgets}
                    isSaving={updateLayout.isPending}
                    onAdd={addWidget}
                  />
                </div>
              )}
            </div>
          </div>
        </PullToRefresh>
      </div>
      <WidgetEditDialog<QuickActionId>
        open={quickActionsDialogOpen}
        onOpenChange={setQuickActionsDialogOpen}
        title={t('dashboard.editWidgets.quickActionsTitle')}
        description={t('dashboard.editWidgets.quickActionsDescription')}
        items={allowedQuickActions}
        labels={quickActionLabels}
        defaults={allowedQuickActionDefaults}
        maxVisible={MAX_VISIBLE_QUICK_ACTIONS}
        maxVisibleHint={t('dashboard.editWidgets.quickActionsMaxVisibleHint', {
          count: MAX_VISIBLE_QUICK_ACTIONS,
        })}
        onSave={saveQuickActions}
      />
      <WorkforceCoverageSheet
        open={coverageOpen}
        onOpenChange={setCoverageOpen}
        operationalDate={coverageOperationalDate}
      />
    </div>
  )
}

function WorkLink({ to, label, count }: { to: string; label: string; count: number }) {
  return (
    <Link to={to} className="inline-flex min-h-11 items-center gap-2 rounded-md bg-primary px-3 text-sm font-semibold text-primary-foreground shadow-sm hover:bg-primary-hover md:min-h-9">
      {label}{' '}
      <bdi dir="ltr" className="min-w-6 rounded-full bg-primary-foreground px-1.5 text-center text-primary tabular-nums">{count}</bdi>
    </Link>
  )
}

function LeaveEvents({ summary, today }: { summary: DashboardSummary; today: string }) {
  const { t, i18n } = useTranslation()
  const upcoming = summary.upcoming_leave_ends
  const ending = upcoming.filter((item) => item.days_remaining === 0)
  const link = 'inline-flex min-h-11 min-w-0 flex-wrap items-center gap-x-1.5 rounded-sm text-primary-text hover:underline md:min-h-9'
  return (
    <>
      <Link to={approvedLeaveOn(today)} className={link}>
        {t('dashboard.hero.approvedToday')}{' '}
        <bdi dir="ltr" className="font-semibold tabular-nums">{summary.on_leave_today.length}</bdi>
      </Link>
      {ending.length > 0 ? (
        <Link to={approvedLeaveEnding(today, today)} className={link}>
          {t('dashboard.hero.endingToday')}{' '}
          <bdi dir="ltr" className="font-semibold tabular-nums">{ending.length}</bdi>{' '}
          {ending.length <= 3 && (
            <span className="text-foreground [overflow-wrap:anywhere]">
              {ending.map((item, index) => (
                <span key={item.leave_id}>
                  {index > 0 && (i18n.language.startsWith('ar') ? '، ' : ', ')}
                  <bdi>{summaryEmployeeName(item, i18n.language)}</bdi>
                </span>
              ))}
            </span>
          )}
        </Link>
      ) : upcoming.length > 0 && (
        <Link to={approvedLeaveEnding(today)} className={link}>
          {t('dashboard.hero.endingSoon')}{' '}
          <bdi dir="ltr" className="font-semibold tabular-nums">{upcoming.length}</bdi>
        </Link>
      )}
    </>
  )
}

