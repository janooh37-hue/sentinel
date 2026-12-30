/**
 * LedgerOutlookShell — the 3-pane Outlook shell for the Ledger (Phase 4, Task 9).
 *
 * Composes the panes built in Tasks 5–8:
 *   [FolderRail] · [MessageList] · [ReadingPaneSlot]
 * and owns the shell state machine + per-view data wiring.
 *
 * STATE MACHINE
 *   - activeView: MailboxView      — default Inbox (rail's onSelectView).
 *   - tab: 'all' | 'unread'        — All/Unread tab on the list.
 *   - selectedId: number | null    — `?mail=<id>`; set by MessageList.onSelect,
 *                                    drives the reading pane.
 *   - search: string               — FTS input; results bubble up to swap items.
 *
 * DATA WIRING (one list query off activeView):
 *   - personal folder → api.listLedger(mailboxToLedgerParams(view))  → ['ledger', params]
 * The resolved items + isLoading + tab + selectedId + view feed into MessageList.
 *
 * DIRECTION: the shell follows the app direction like the Books desk. English
 * reads rail · list · reading pane · context panel from the left; Arabic mirrors
 * it, so the rail sits on the right in both Ledger tabs. Email bodies still
 * render in their own source direction (EmailBody).
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft, FolderOpen, SquarePen, Users, X } from 'lucide-react'

import { api } from '@/lib/api'
import type { LedgerEntryRead, LedgerListItem, LedgerSearchResponse } from '@/lib/api'
import { ledgerUnreadCountKey } from '@/lib/useLedgerUnreadCount'
import { useCapabilities } from '@/lib/useCapabilities'
import { canSendEmail } from '@/lib/paperAccess'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { useLedgerTabs } from '../useLedgerTabs'
import { OutlookComposePage, type OutlookComposePrefill } from '../OutlookComposePage'
import { ContextPanel } from './ContextPanel'
import { useContextSource } from './useContextSource'
import { useSyncStatus } from './useSyncStatus'
import { FolderRail } from './FolderRail'
import { MessageList, type MessageListTab } from './MessageList'
import { ReadingPaneSlot } from './ReadingPaneSlot'
import { SuggestionBanner } from './SuggestionBanner'
import { ReviewSuggestionsSheet } from './ReviewSuggestionsSheet'
import { CreateSmartFolderDialog } from './CreateSmartFolderDialog'
import type { SmartFolder, SmartFolderSuggestion } from '@/lib/api'
import { toast } from '@/lib/toast'
import { useDeferredDelete, type PendingDelete } from '@/lib/useDeferredDelete'
import {
  DEFAULT_MAILBOX_VIEW,
  type MailboxView,
} from './mailboxTypes'
import {
  applyQuickFilters,
  mailboxToLedgerParams,
  EMPTY_QUICK_FILTERS,
  type QuickFilters,
} from './mailboxQuery'
import { useSearchParam, useUrlOverlay } from '@/lib/urlState'

type NavigatePage =
  | 'employees'
  | 'books'
  | 'settings'
  | 'services'
  | 'leaves'
  | 'dashboard'
  | 'email'

interface LedgerOutlookShellProps {
  /** Smart-link navigation, passed down for Phase 5's reading pane. */
  onNavigate?: (page: NavigatePage, id?: string) => void
}

/** The compose overlay state. `source` is optional for `new`-mode composes. */
interface ComposeState {
  mode: 'new' | 'reply' | 'replyall' | 'forward'
  source?: LedgerEntryRead
  /** Optional prefill for `new`-mode composes (e.g. from Leaves batch confirm,
   *  the email basket, or a record's "Email via Outlook" action). */
  prefill?: OutlookComposePrefill
}

/**
 * Deferred-delete window. The Undo toast MUST stay visible for exactly this long:
 * the destructive commit fires at `delayMs`, so a shorter toast (the default
 * may change) would hide Undo while the delete is still cancelable. One constant feeds
 * both the hook's `delayMs` and the toast `duration` so they can't drift.
 */
const UNDO_DELAY_MS = 6000

interface TrashBatch {
  toastId: string
  undos: (() => boolean)[]
}

interface TrashItem extends PendingDelete {
  batch: TrashBatch
}

export function LedgerOutlookShell({ onNavigate }: LedgerOutlookShellProps = {}): React.JSX.Element {
  const { t } = useTranslation()
  const { has, isLoading: loadingCapabilities } = useCapabilities()
  const canSend = canSendEmail(has)
  const switcher = useLedgerTabs()
  // The expanded rails and message list alone take 860px. Use the same
  // list → reader navigation and sheets on tablets as on phones.
  const [compactQuery] = useState(() => window.matchMedia('(max-width: 1199px)'))
  const [isMobile, setIsMobile] = useState(compactQuery.matches)
  useEffect(() => {
    const update = (): void => setIsMobile(compactQuery.matches)
    compactQuery.addEventListener('change', update)
    return () => compactQuery.removeEventListener('change', update)
  }, [compactQuery])
  const queryClient = useQueryClient()

  const location = useLocation()
  const navigate = useNavigate()

  const [activeView, setActiveView] = useState<MailboxView>(DEFAULT_MAILBOX_VIEW)
  const [tab, setTab] = useState<MessageListTab>('all')
  // Phase 2 (D1) — quick-filter chips (reset when the folder/view changes).
  const [filters, setFilters] = useState<QuickFilters>(EMPTY_QUICK_FILTERS)
  // The open mail is `?mail=<id>`: a list selection (replace) on desktop, a
  // full-screen page on mobile (push, so Back returns to the list).
  const [mailParam, setMailParam] = useSearchParam('mail')
  const mailPage = useUrlOverlay('mail')
  const selectedId = /^\d+$/.test(mailParam) && Number(mailParam) > 0 ? Number(mailParam) : null
  const setSelectedId = useCallback(
    (id: number | null) => {
      if (!isMobile) setMailParam(id === null ? null : String(id))
      else if (id === null) mailPage.close()
      else mailPage.open(String(id))
    },
    [isMobile, mailPage.close, mailPage.open, setMailParam],
  )
  // Compose is `?action=compose` (push, so Back closes it). Its payload
  // (source mail, prefill) stays in state; a bare URL opens a blank compose.
  const [compose, setCompose] = useState<ComposeState | null>(null)
  const composePage = useUrlOverlay('action')
  const activeCompose: ComposeState | null =
    canSend && composePage.value === 'compose' ? compose ?? { mode: 'new' } : null
  const [search, setSearch] = useState('')
  const [searchResponse, setSearchResponse] = useState<LedgerSearchResponse | null>(null)
  const [searchPending, setSearchPending] = useState(false)
  // Phase 6: admin-only All-mail toggle. When true the list + search see the
  // whole-office mailbox (scope=all); non-admins always see their own mail.
  const [allMail, setAllMail] = useState(false)
  // Derive the scope string once; threaded into every email-read query and
  // search so FTS respects the same gate as the list.
  const scope: 'mine' | 'all' | undefined = allMail ? 'all' : undefined
  // Mobile: the folder rail lives behind a Sheet drawer (the 3-pane grid can't
  // fit a phone). Controlled so picking a folder/category closes the drawer.
  const [folderDrawerOpen, setFolderDrawerOpen] = useState(false)
  // Mobile: the context panel ("People in this email") is a Sheet behind a
  // per-mail "People (N)" header button — never a squeezed 4th column.
  const [peopleSheetOpen, setPeopleSheetOpen] = useState(false)
  // Phase 3 — smart-folder suggestion review sheet + create dialog state.
  const [reviewOpen, setReviewOpen] = useState(false)
  const [createSuggestion, setCreateSuggestion] = useState<SmartFolderSuggestion | null>(null)

  const isSearching = search.trim().length > 0
  // Hydrates the open mail even when it is outside the current list window.
  const requestedOpenId = selectedId
  // Suggestions only need surfacing on a normal folder view (not inside a smart
  // folder, not mid-search). Fetched once; drives the rail pill + list banner.
  const smartSuggestions = useQuery({
    queryKey: ['ledger-smart-suggestions'],
    queryFn: () => api.getSmartFolderSuggestions(),
  })
  const suggestions = smartSuggestions.data ?? []
  const topSuggestion = suggestions[0] ?? null
  const showBanner =
    !isSearching && activeView.kind === 'folder' && topSuggestion != null

  // Resolve the open mail's people for the MOBILE "People (N)" button (the
  // desktop column owns its own copy of this hook — TanStack de-dupes the
  // underlying entry query). The button hides when no people resolve. We also
  // read the open entry's linked employee G-number to gate the "This employee"
  // quick filter (D1).
  const { peopleCount, bookRefs, attachments, entry: openEntry } = useContextSource(
    selectedId,
    selectedId == null ? null : 'mail',
    scope,
  )
  const contextEmployeeId = openEntry?.related_employee_id ?? null

  // Personal-folder query → ['ledger', params, scope]. Disabled while an FTS
  // search is active (the search results replace the list). `scope` is threaded
  // so the admin All-mail toggle re-fetches from a fresh key. Quick filters (D1)
  // are layered on the view's base params so the open folder re-fetches scoped.
  const ledgerParams = applyQuickFilters(
    mailboxToLedgerParams(activeView),
    filters,
    contextEmployeeId,
  )
  const requestedEntryQuery = useQuery({
    queryKey: ['ledger-entry', requestedOpenId, scope],
    queryFn: () => api.getLedgerEntry(requestedOpenId!, scope),
    enabled: requestedOpenId != null && !isSearching,
  })
  const ledgerQuery = useQuery({
    queryKey: ['ledger', ledgerParams, scope],
    queryFn: () => api.listLedger({ ...ledgerParams, limit: 500, scope }),
    enabled: !isSearching,
  })

  // Sync status — polls /email/sync/status and auto-invalidates the ledger
  // queries when a sync (manual or scheduler) lands new mail. Mounted ONCE
  // here (the hook tracks last_synced_at per instance); the rail only gets
  // the status payload as a prop.
  const { status: syncStatus } = useSyncStatus()

  // FTS results take over the list when a search is active. The hit's `entry`
  // is a `LedgerEntryRead` plus a separate `snippet` — project it onto the
  // `LedgerListItem` shape the flat list renders.
  const searchItems: LedgerListItem[] = isSearching
    ? (searchResponse?.hits.map((h): LedgerListItem => {
        const e = h.entry
        return {
          id: e.id,
          entry_date: e.entry_date,
          direction: e.direction,
          channel: e.channel,
          counterparty: e.counterparty,
          subject: e.subject,
          tags: e.tags,
          attachment_count: e.attachment_paths?.length ?? 0,
          related_book_id: e.related_book_id,
          related_employee_id: e.related_employee_id,
          created_at: e.created_at,
          updated_at: e.updated_at,
          deleted_at: null,
          read_at: null,
          flagged: e.flagged,
          followup_due: e.followup_due,
          snippet: h.snippet,
        }
      }) ?? [])
    : []

  const mailItems: LedgerListItem[] = isSearching
    ? searchItems
    : (ledgerQuery.data?.items ?? [])

  const isLoading = isSearching ? searchPending : ledgerQuery.isPending

  const handleSelectView = useCallback((view: MailboxView) => {
    setActiveView(view)
    setSearch('')
    setSearchResponse(null)
    setSelectedId(null)
    // Quick filters are folder-scoped — reset them when the view changes so a
    // chip from Inbox doesn't silently narrow the next folder. The Follow-ups
    // view IS the flagged filter, so don't pre-set the chip there.
    setFilters(EMPTY_QUICK_FILTERS)
    // Picking a folder/category from the mobile drawer dismisses it so the
    // list comes back full-bleed. No-op on desktop (drawer stays closed).
    setFolderDrawerOpen(false)
  }, [setSelectedId])

  // Phase 3 — review → create flow. Opening the create dialog closes the sheet
  // so the modal isn't stacked under it.
  const handleCreateFromSuggestion = useCallback((s: SmartFolderSuggestion) => {
    setReviewOpen(false)
    setCreateSuggestion(s)
  }, [])
  // On create: jump straight into the new folder so the operator sees it work.
  const handleSmartFolderCreated = useCallback((folder: SmartFolder) => {
    setActiveView({ kind: 'smart', folderId: folder.id })
    setSelectedId(null)
    setFilters(EMPTY_QUICK_FILTERS)
  }, [setSelectedId])

  const handleSearchResults = useCallback(
    (response: LedgerSearchResponse | null, pending: boolean) => {
      setSearchResponse(response)
      setSearchPending(pending)
    },
    [],
  )

  // Selection kind drives the reading pane. Every row (folders + search hits,
  // which project LedgerEntryRead) is an email. (The open entry + peopleCount
  // are resolved above via useContextSource, near the list query.)
  const selectedKind: 'mail' | null = selectedId == null ? null : 'mail'

  // Compose replaces the mailbox while open, so the entry points that call this
  // are only reachable when no compose is in progress.
  const openCompose = useCallback(
    (next: ComposeState) => {
      if (!canSend) return
      setCompose(next)
      composePage.open('compose')
      setFolderDrawerOpen(false)
      setPeopleSheetOpen(false)
    },
    [canSend, composePage.open],
  )

  // Reply / Reply All / Forward open the full-page compose.
  const handleReply = useCallback(
    (entry: LedgerEntryRead) => openCompose({ mode: 'reply', source: entry }),
    [openCompose],
  )
  // Reply All — pre-fills To from source.to_recipients and Cc from source.cc_recipients.
  const handleReplyAll = useCallback(
    (entry: LedgerEntryRead) => openCompose({ mode: 'replyall', source: entry }),
    [openCompose],
  )
  const handleForward = useCallback(
    (entry: LedgerEntryRead) => openCompose({ mode: 'forward', source: entry }),
    [openCompose],
  )
  // New email — opens a blank compose (no source entry). On mobile this is
  // triggered from the folder drawer; openCompose already closes the drawer.
  const handleNewEmail = useCallback(() => openCompose({ mode: 'new' }), [openCompose])

  // Consume a compose prefill from `location.state.composePrefill` once on
  // mount (or when the shell re-renders after a navigate-with-state from
  // another page, e.g. the Absences email dialog). The ref guard
  // makes repeated renders harmless; `navigate` clears the state so Back/F5
  // don't re-open the compose page.
  const consumedPrefill = useRef(false)
  useEffect(() => {
    if (loadingCapabilities || consumedPrefill.current) return
    const prefill = (
      location.state as { composePrefill?: ComposeState['prefill'] } | null
    )?.composePrefill
    if (!prefill) return
    consumedPrefill.current = true
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot navigation-state hydration (the BooksPage pattern)
    if (canSend) setCompose({ mode: 'new', prefill })
    // Swap the state for the URL in place: refresh keeps the compose open
    // (blank — the prefill is not shareable) and Close stays on the ledger.
    const params = new URLSearchParams(location.search)
    if (canSend) params.set('action', 'compose')
    else params.delete('action')
    navigate({ search: params.toString() }, { replace: true, state: null })
  }, [canSend, loadingCapabilities, location, navigate])

  // A URL may open compose, nothing else.
  useEffect(() => {
    if (loadingCapabilities || composePage.value === null || (canSend && composePage.value === 'compose')) return
    // Replace, never pop: a denied action may be on a valid mail deep link.
    const params = new URLSearchParams(location.search)
    params.delete('action')
    navigate({ search: params.toString() }, { replace: true, state: null })
  }, [canSend, loadingCapabilities, composePage.value, location.search, navigate])

  // Deep-link the Follow-ups view from `location.state.ledgerView` (the bell's
  // Follow-ups row). One-shot, then clear the state so Back/F5 don't re-trigger.
  const consumedView = useRef(false)
  useEffect(() => {
    if (consumedView.current) return
    const view = (location.state as { ledgerView?: 'followups' } | null)?.ledgerView
    if (view !== 'followups') return
    consumedView.current = true
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-shot navigation-state hydration
    handleSelectView({ kind: 'followups' })
    navigate({ search: location.search }, { replace: true, state: null })
  }, [location, navigate, handleSelectView])

  // Row click opens the entry read-only in the reading pane. Plain fn —
  // `messageList` is rebuilt every render anyway, so a stable identity buys
  // nothing and a useCallback dep on the per-render `mailItems` array would
  // only churn.
  const handleSelectRow = (id: number): void => {
    setSelectedId(id)
  }

  // EmailBody gives us ('employees', G-number) or ('books', book-ref). Employees
  // route directly; books resolve ref→id first (coarse fallback on 404).
  const handleNavigate = useCallback(
    async (page: 'employees' | 'books', value?: string) => {
      if (page === 'books' && value) {
        try {
          const book = await api.getBookByRef(value)
          onNavigate?.('books', String(book.id))
        } catch {
          onNavigate?.('books')
        }
        return
      }
      onNavigate?.(page, value) // employees: value IS the employee id
    },
    [onNavigate],
  )

  // Context-panel "Open record" → the specific employee; "Generate" stays coarse.
  const handleContextNavigate = useCallback(
    (page: 'employees' | 'services', id?: string) => onNavigate?.(page, id),
    [onNavigate],
  )
  const handleContextEmail = useCallback(
    (employeeId: string) => {
      // Pre-seed the employee as a 👤 reference on a fresh compose via the
      // existing `prefill.references` channel (employee refs are id-in-all-slots).
      openCompose({
        mode: 'new',
        prefill: {
          references: [{ kind: 'employee', id: employeeId, label: employeeId, token: employeeId }],
        },
      })
    },
    [openCompose],
  )

  const handleComposeSent = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['ledger'] })
    setCompose(null)
    composePage.close()
  }, [composePage.close, queryClient])

  // Closing may follow a handoff that already wrote a pending row — refresh so
  // the list shows it without waiting for the next poll.
  const handleComposeClose = useCallback((proceed?: () => void) => {
    void queryClient.invalidateQueries({ queryKey: ['ledger'] })
    setCompose(null)
    if (proceed) proceed()
    else composePage.close()
  }, [composePage.close, queryClient])

  const { pendingIds, scheduleDelete } = useDeferredDelete<TrashItem>({
    delayMs: UNDO_DELAY_MS,
    onCommit: async (p) => {
      try {
        await api.deleteLedgerEntry(p.id)
      } finally {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['ledger'] }),
          queryClient.invalidateQueries({ queryKey: ledgerUnreadCountKey }),
        ])
      }
    },
    notify: ({ pending, onUndo }) => {
      pending.batch.undos.push(onUndo)
      return () => toast.dismiss(pending.batch.toastId)
    },
  })

  const scheduleTrash = useCallback((ids: number[]) => {
    const fresh = [...new Set(ids)].filter((id) => !pendingIds.has(id))
    if (fresh.length === 0) return
    const batch: TrashBatch = { toastId: '', undos: [] }
    fresh.forEach((id) => scheduleDelete({ id, batch }))
    let handled = false
    batch.toastId = toast(
      fresh.length === 1
        ? t('ledger.outlook.movedToTrash')
        : t('ledger.outlook.movedToTrashMany', { count: fresh.length }),
      {
        duration: UNDO_DELAY_MS,
        action: {
          label: t('common.undo'),
          onClick: () => {
            if (handled) return
            handled = true
            const results = batch.undos.map((undo) => undo())
            if (results.some((undone) => !undone)) toast.error(t('ledger.outlook.undoTooLate'))
          },
        },
      },
    )
  }, [pendingIds, scheduleDelete, t])

  const handleDelete = useCallback(
    (entry: { id: number }) => {
      scheduleTrash([entry.id])
      // If the deleted entry is the one open in the pane, clear the selection.
      if (selectedId === entry.id) setSelectedId(null)
    },
    [scheduleTrash, selectedId, setSelectedId],
  )

  // Bulk Trash shares one commit window and one Undo action for all selected rows.
  const handleBulkTrash = useCallback(
    (ids: number[]) => {
      scheduleTrash(ids)
      if (selectedId != null && ids.includes(selectedId)) setSelectedId(null)
    },
    [scheduleTrash, selectedId, setSelectedId],
  )

  // Hide optimistically-deleted rows from the list until the timer commits.
  const visibleMailItems = mailItems.filter((it) => !pendingIds.has(it.id))

  const messageList = (
    <MessageList
      view={activeView}
      items={visibleMailItems}
      isLoading={isLoading}
      tab={tab}
      onTabChange={setTab}
      selectedId={selectedId}
      onSelect={handleSelectRow}
      onDelete={handleDelete}
      search={search}
      onSearchChange={setSearch}
      onSearchResults={handleSearchResults}
      syncStatus={syncStatus}
      scope={scope}
      filters={filters}
      onFiltersChange={setFilters}
      employeeInContext={contextEmployeeId != null}
      onBulkTrash={handleBulkTrash}
      banner={
        showBanner && topSuggestion ? (
          <SuggestionBanner
            suggestion={topSuggestion}
            total={suggestions.length}
            onReview={() => setReviewOpen(true)}
          />
        ) : undefined
      }
    />
  )

  const readingPaneSlot = (
    <ReadingPaneSlot
      selectedId={selectedId}
      scope={scope}
      selectedKind={selectedKind}
      onReply={canSend ? handleReply : undefined}
      onReplyAll={canSend ? handleReplyAll : undefined}
      onForward={canSend ? handleForward : undefined}
      onDelete={handleDelete}
      onNavigate={handleNavigate}
      onOpenEntry={setSelectedId}
    />
  )

  // Phase 3 — the review sheet + create dialog portal to body, so one instance
  // serves both desktop and mobile branches.
  const smartOverlays = (
    <>
      <ReviewSuggestionsSheet
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        onCreate={handleCreateFromSuggestion}
      />
      <CreateSmartFolderDialog
        suggestion={createSuggestion}
        open={createSuggestion != null}
        onOpenChange={(o) => {
          if (!o) setCreateSuggestion(null)
        }}
        onCreated={handleSmartFolderCreated}
      />
    </>
  )

  // Compose is a full page: while `?action=compose` is open it takes the whole
  // ledger area in place of the mailbox (desktop and mobile alike). The shell's
  // own state (folder, search, open mail) lives above this branch, so closing
  // compose returns to the mailbox exactly as it was left.
  if (activeCompose) {
    return (
      <div className="relative flex flex-1 flex-col overflow-hidden bg-background">
        <OutlookComposePage
          mode={activeCompose.mode}
          source={activeCompose.source}
          prefill={activeCompose.prefill}
          onClose={handleComposeClose}
          onHandedOff={handleComposeSent}
        />
        {smartOverlays}
      </div>
    )
  }

  if (requestedEntryQuery.isError) {
    return (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-4 bg-background p-6"
      >
        {switcher && <div className="w-full max-w-[236px]">{switcher}</div>}
        <div
          dir="auto"
          role="alert"
          className="flex max-w-md flex-col items-center gap-4 rounded-2xl border border-destructive/30 bg-surface p-6 text-center"
        >
          <p className="text-sm font-medium text-foreground">{t('common.loadError')}</p>
          <button
            type="button"
            onClick={() => void requestedEntryQuery.refetch()}
            className="rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
          >
            {t('common.retry')}
          </button>
        </div>
      </div>
    )
  }

  if (isMobile) {
    // ── Mobile full-screen pane: selecting a row covers the list with the
    // reading-pane / record view; a Back button clears the selection and
    // restores the list. (Phase 4 hid the slot on mobile; Phase 5 fills it.) ──
    if (selectedId != null) {
      return (
        <div className="relative flex flex-1 flex-col overflow-hidden bg-background">
          {switcher && (
            <div className="flex-none border-b border-border bg-surface px-3 py-2">
              <div className="max-w-[236px]">{switcher}</div>
            </div>
          )}
          <div className="flex flex-none items-center gap-2 border-b border-border bg-surface px-3 py-2">
            <button
              type="button"
              onClick={() => {
                setSelectedId(null)
                setPeopleSheetOpen(false)
              }}
              className="inline-flex items-center gap-1.5 rounded-full bg-surface-tinted px-3 py-1.5 text-[0.8em] font-medium text-foreground transition-colors hover:bg-border pointer-coarse:min-h-[44px] pointer-coarse:px-3.5"
            >
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" strokeWidth={1.8} aria-hidden />
              {t('ledger.outlook.back')}
            </button>

            {(peopleCount > 0 || bookRefs.length > 0 || openEntry?.related_book_id || attachments.length > 0) && (
              <Sheet open={peopleSheetOpen} onOpenChange={setPeopleSheetOpen}>
                <SheetTrigger
                  type="button"
                  className="ms-auto inline-flex items-center gap-1.5 rounded-full bg-surface-tinted px-3 py-1.5 text-[0.8em] font-medium text-foreground transition-colors hover:bg-border pointer-coarse:min-h-[44px] pointer-coarse:px-3.5"
                >
                  <Users className="h-4 w-4" strokeWidth={1.8} aria-hidden />
                  {peopleCount ? t('ledger.outlook.peopleSheet', { count: peopleCount }) : t('ledger.outlook.details')}
                </SheetTrigger>
                <SheetContent className="w-[340px] max-w-[92vw] bg-surface-raised p-0" aria-describedby={undefined}>
                  <SheetTitle className="sr-only">
                    {peopleCount ? t('ledger.outlook.peopleIn', { count: peopleCount }) : t('ledger.outlook.details')}
                  </SheetTitle>
                  <Button className="absolute end-1 top-1" variant="ghost" size="icon" aria-label={t('common.close')} onClick={() => setPeopleSheetOpen(false)}>
                    <X className="h-4 w-4" aria-hidden />
                  </Button>
                  <div className="flex h-full min-h-0">
                    <ContextPanel
                      selectedId={selectedId}
                      scope={scope}
                      selectedKind={selectedKind}
                      onNavigate={handleContextNavigate}
                      onEmail={canSend ? handleContextEmail : undefined}
                      variant="sheet"
                    />
                  </div>
                </SheetContent>
              </Sheet>
            )}
          </div>
          <div className="flex min-h-0 flex-1">{readingPaneSlot}</div>
          {smartOverlays}
        </div>
      )
    }

    return (
      <div className="relative flex flex-1 flex-col overflow-hidden bg-background">
        <div className="flex flex-none flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2">
          {switcher && <div className="min-w-0 basis-full sm:max-w-[236px] sm:flex-1">{switcher}</div>}
          <Sheet open={folderDrawerOpen} onOpenChange={setFolderDrawerOpen}>
            <SheetTrigger
              type="button"
              aria-label={t('ledger.outlook.foldersTrigger')}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-surface-tinted px-3 py-1.5 text-[0.8em] font-medium text-foreground transition-colors hover:bg-border pointer-coarse:min-h-[44px] pointer-coarse:px-3.5"
            >
              <FolderOpen className="h-4 w-4" strokeWidth={1.8} aria-hidden />
              {t('ledger.outlook.foldersTrigger')}
            </SheetTrigger>
            <SheetContent className="w-[236px] bg-rail p-0" aria-describedby={undefined}>
              <SheetTitle className="sr-only">{t('ledger.outlook.foldersTrigger')}</SheetTitle>
              <div className="flex h-full min-h-0">
                <FolderRail activeView={activeView} onSelectView={handleSelectView} allMail={allMail} onToggleAllMail={setAllMail} onReviewSuggestions={() => setReviewOpen(true)} suggestionCount={suggestions.length} />
              </div>
            </SheetContent>
          </Sheet>
          {canSend && (
            <Button type="button" size="sm" className="ms-auto" onClick={handleNewEmail}>
              <SquarePen className="h-4 w-4" aria-hidden />{t('ledger.outlook.newEmail')}
            </Button>
          )}
        </div>
        {messageList}
        {smartOverlays}
      </div>
    )
  }

  return (
    <div className="relative grid min-w-0 flex-1 grid-cols-[auto_312px_minmax(0,1fr)_auto] overflow-hidden bg-background">
      {/* Folder rail at the inline start; the list, reading pane, and context panel follow. */}
      <div className="flex min-h-0">
        <FolderRail header={switcher} activeView={activeView} onSelectView={handleSelectView} onNewEmail={canSend ? handleNewEmail : undefined} allMail={allMail} onToggleAllMail={setAllMail} onReviewSuggestions={() => setReviewOpen(true)} suggestionCount={suggestions.length} />
      </div>

      {/* Message list — the middle pane. */}
      {messageList}

      {/* Reading-pane slot — empty state or reading pane. */}
      <div className="flex min-h-0 min-w-0">{readingPaneSlot}</div>

      {/* Context panel: the `auto` track lets the panel own its width
          (312px expanded / 42px collapsed) at the inline end. */}
      <ContextPanel
        selectedId={selectedId}
        scope={scope}
        selectedKind={selectedKind}
        onNavigate={handleContextNavigate}
        onEmail={canSend ? handleContextEmail : undefined}
      />

      {/* Smart-folder review sheet + create dialog (portal to body). */}
      {smartOverlays}
    </div>
  )
}
