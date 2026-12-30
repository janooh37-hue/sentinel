/**
 * Records page (Book Reference).
 *
 * Desktop (≥ 768) — spine + register. The wrapper is a CSS container
 * (`@container/page`) and `useListTier` reads the same width for behaviour:
 *   drawer  < 64rem    full-width list; rail → Service chip; pane = end drawer
 *                      (× / Esc), nothing auto-selected
 *   icons   64–80rem   `w-14` icon rail + inline pane
 *   full    ≥ 80rem    15rem rail + inline pane
 * The inmate-reporter variant has no rail in any tier (the drawer still applies
 * below 64rem). Header · StatusSpine (All + approval states, counts from
 * /books/facets) · FormRail | day-grouped RecordsList | RecordPane.
 *
 * Mobile — BooksFilterBar + BooksMobileList.
 *
 * Both layouts scope the list fetch SERVER-side to the selected service
 * (`railScope`, see below) — desktop from the rail, mobile from the filter bar's
 * Service popover. Filtering a service client-side would silently truncate it to
 * whatever fell inside the 500-row window.
 *
 * Every open of a record from here (row, ref link, pane, Enter) goes through
 * `openRecord` with `{ from, queue, scrollY }`, so the record page can step
 * J/K through this list and Back returns here with the row selected.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { keepPreviousData, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, ChevronRight, Stamp, Trash2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api, ApiError } from '@/lib/api'
import type { BookListResponse, BookRead } from '@/lib/api'
import { copyToClipboard } from '@/lib/clipboard'
import { addToBasket } from '@/lib/emailBasket'
import { buildRecordBasketItem } from './recordsBasket'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { SkeletonRow } from '@/components/ui/skeleton'
import { BooksFilterBar } from './BooksFilterBar'
import { BooksSearchField } from './BooksSearchField'
import { SubmitForApprovalDialog } from '@/components/books/SubmitForApprovalDialog'
import { BookPreview } from '@/components/books/BookPreview'
import { BookStatusChips } from '@/components/books/BookStatusChips'
import { WordSessionActions } from '@/components/books/BookWordActions'
import { useIsMobile } from '@/lib/useIsMobile'
import { useCapabilities } from '@/lib/useCapabilities'
import { canSendEmail } from '@/lib/paperAccess'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useLocalStorage } from '@/lib/useLocalStorage'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { useFocusTrap } from '@/lib/useFocusTrap'
import { cn } from '@/lib/utils'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { RefreshButton } from '@/components/refresh/RefreshButton'
import {
  DEFAULT_BOOKS_FILTERS,
  hasActiveFilters,
  matchesLocalSearch,
  type BooksFilters,
} from './booksFiltersUtils'
import { booksFacetsKey, useMyRecordsCount } from './useMyRecordsCount'
import { StatusSpine, type SpineState } from './StatusSpine'
import { FormRail, MineChip, type RailItem } from './FormRail'
import { bookHeaderText, railItemsFrom, spineCountsFrom, useServiceLabel } from './serviceLabels'
import { BooksMobileList } from './BooksMobileList'
import { RecordsList } from './RecordsList'
import { FiltersPopover, ServicePopover } from './RecordsFilterPopovers'
import { RecordPane, type PaneSize } from './RecordPane'
import { useRecordRowMenu } from './useRecordRowMenu'
import { deleteBlockReason } from './recordDelete'
import { useRecordDelete } from './RecordDeleteProvider'
import { openRecord, useListReturnFocus, type RecordNavState } from './useRecordNavContext'
import { useListTier } from './useListTier'
import { ScanBackEntry } from '@/pages/scanBack/ScanBackEntry'
import { useScopedReporterSubmit } from '@/components/books/useScopedReporterSubmit'
import { serviceHref } from '@/lib/quickActions'
import { newRecordHref } from './newRecordHref'
import { useSearchParam } from '@/lib/urlState'

const PANE_SIZE_STORAGE_KEY = 'gssg.books.pane.size'
const BOOKS_PAGE_SIZE = 500

/** Concatenate loaded pages, dropping rows duplicated across an offset page boundary. */
function mergeBookPages(pages: BookListResponse[] | undefined): BookRead[] {
  const seen = new Set<number>()
  const rows: BookRead[] = []
  for (const page of pages ?? []) {
    for (const row of page.items) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      rows.push(row)
    }
  }
  return rows
}

function nextPageOffset(
  lastPage: BookListResponse,
  _allPages: BookListResponse[],
  lastOffset: number,
): number | undefined {
  const offset = lastPage.offset ?? lastOffset
  const loaded = offset + lastPage.items.length
  return lastPage.total != null && lastPage.items.length > 0 && loaded < lastPage.total
    ? loaded
    : undefined
}

/** Pane column widths per size (the grid's third track; collapsed is a strip). */
const PANE_WIDTH: Record<PaneSize, string> = {
  collapsed: '52px',
  normal: 'clamp(22rem,34%,32rem)',
  wide: 'clamp(30rem,52%,56rem)',
}

/**
 * The end-anchored drawer shell: a modal dialog that traps and restores focus.
 * `data-shortcuts-through` keeps the page's list keys (J/K/Enter/C/Esc) live
 * inside it; Radix overlays stacked above still stand the shortcut layer down.
 */
function RecordDrawer({
  label,
  closeLabel,
  children,
}: {
  label: string
  closeLabel: string
  children: React.ReactNode
}): React.JSX.Element {
  const ref = useFocusTrap<HTMLDivElement>(true, `[aria-label="${closeLabel}"]`)
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      tabIndex={-1}
      data-shortcuts-through
      data-state="open"
      className="drawer-end fixed inset-y-0 end-0 z-40 w-full max-w-[26rem] shadow-2xl focus-visible:outline-none"
    >
      {children}
    </div>
  )
}

export function BooksPage(): React.JSX.Element {
  const [params] = useSearchParams()
  const location = useLocation()
  if (params.has('inbox')) {
    const inbox = params.get('inbox')
    const scope =
      inbox === 'received' ? 'incoming' : inbox === 'sent' ? 'outgoing' : inbox === 'archived' ? 'archived' : null
    if (scope) return <Navigate to={`/ledger?tab=books&scope=${scope}`} replace />
    const next = new URLSearchParams(params)
    next.delete('inbox')
    return <Navigate to={{ pathname: '/books', search: next.toString(), hash: location.hash }} replace />
  }
  return <BooksRegister />
}

function BooksRegister(): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isAr = i18n.language.startsWith('ar')
  const { has } = useCapabilities()
  const { user } = useAuth()
  const isScopedRole = scopedRoleOf(user) !== null
  const isInmateReporter = scopedRoleOf(user) === 'inmate_reporter'
  const canDelete = has('books.delete')
  const canSubmit = has('books.submit')
  const canSendMail = !isScopedRole && canSendEmail(has)
  const navigate = useNavigate()
  const location = useLocation()
  const isMobile = useIsMobile()
  const isDesktop = !isMobile
  const { scheduleDelete, pendingIds } = useRecordDelete()

  // Every filter is URL-backed (replace), so they survive a remount, a reload
  // and a Back from a record.
  const [searchParams, setSearchParams] = useSearchParams()
  const [statusParam, setStatusParam] = useSearchParam('status', { fallback: 'all' })
  const [serviceParam, setServiceParam] = useSearchParam('service', { fallback: 'all' })
  const [searchParam, setSearchParam] = useSearchParam('q')
  const [draftsParam, setDraftsParam] = useSearchParam('drafts')
  const [categoriesParam] = useSearchParam('categories')
  const [directionParam] = useSearchParam('direction', { fallback: 'all' })
  const [fromParam] = useSearchParam('from')
  const [toParam] = useSearchParam('to')
  const [mineParam] = useSearchParam('mine')
  const [openParam, setOpenParam] = useSearchParam('open')
  const status = (statusParam === 'draft' ? 'none' : statusParam) as BooksFilters['status']
  // "Created by me" is hidden for inmate reporters, so its param is ignored.
  const mine = mineParam === '1' && !isInmateReporter
  const filters = useMemo<BooksFilters>(
    () => ({
      categoryIds: categoriesParam ? categoriesParam.split(',').filter(Boolean) : [],
      direction:
        directionParam === 'incoming' || directionParam === 'outgoing' ? directionParam : 'all',
      fromDate: fromParam,
      toDate: toParam,
      status,
      serviceId: serviceParam,
      q: searchParam,
      drafts: draftsParam === '1',
      mine,
    }),
    [categoriesParam, directionParam, fromParam, toParam, status, serviceParam, searchParam, draftsParam, mine],
  )
  const setFilters = (next: BooksFilters | ((prev: BooksFilters) => BooksFilters)): void => {
    const value = typeof next === 'function' ? next(filters) : next
    const params = new URLSearchParams(searchParams)
    const update = (key: string, value: string, fallback: string): void => {
      if (value === fallback) params.delete(key)
      else params.set(key, value)
    }
    update('status', value.status, 'all')
    update('service', value.serviceId, 'all')
    update('q', value.q, '')
    update('drafts', value.drafts ? '1' : '', '')
    update('categories', value.categoryIds.join(','), '')
    update('direction', value.direction, 'all')
    update('from', value.fromDate, '')
    update('to', value.toDate, '')
    update('mine', value.mine ? '1' : '', '')
    setSearchParams(params, { replace: true })
  }
  const clearAllFilters = (): void => setFilters({ ...DEFAULT_BOOKS_FILTERS })
  const [submitBookId, setSubmitBookId] = useState<number | null>(null)
  const [previewBookId, setPreviewBookId] = useState<number | null>(null)
  const reporterSubmitMutation = useScopedReporterSubmit({
    onSuccess: () => toast.success(t('books.approval.submitted')),
    onRevise: (bookId) => navigate(scopedRoleOf(user) === 'inmate_reporter'
      ? `${serviceHref('Inmate Conduct Violations')}?revise=${bookId}`
      : `/books/${bookId}`),
  })
  const submitBook = (bookId: number): void => {
    if (isScopedRole) reporterSubmitMutation.mutate(bookId)
    else setSubmitBookId(bookId)
  }

  // ── Layout tier + pane state ────────────────────────────────────────────────
  const [wrapEl, setWrapEl] = useState<HTMLDivElement | null>(null)
  const tier = useListTier(wrapEl)
  const inlinePane = isDesktop && (tier === 'icons' || tier === 'full')
  const drawerTier = isDesktop && tier === 'drawer'
  // The width (normal / wide) is remembered; the preview itself starts collapsed on
  // every visit and only a row click (or the strip / pane controls) opens it.
  const [storedPaneWidth, setPaneWidth] = useLocalStorage<PaneSize>(PANE_SIZE_STORAGE_KEY, 'normal')
  const [paneOpen, setPaneOpen] = useState(false)
  const pendingPreviewRef = useRef<number | null>(null)
  const cancelPendingPreview = useCallback((): void => {
    if (pendingPreviewRef.current === null) return
    window.clearTimeout(pendingPreviewRef.current)
    pendingPreviewRef.current = null
  }, [])
  useEffect(() => cancelPendingPreview, [cancelPendingPreview])
  const paneSize: PaneSize = !paneOpen ? 'collapsed' : storedPaneWidth === 'wide' ? 'wide' : 'normal'
  const onPaneSizeChange = (size: PaneSize): void => {
    cancelPendingPreview()
    if (size === 'collapsed') setPaneOpen(false)
    // Expanding from the strip reopens at the remembered width.
    else if (!paneOpen) setPaneOpen(true)
    else setPaneWidth(size)
  }
  const scrollerRef = useRef<HTMLDivElement | null>(null)

  // ── Desktop pane state (filters and master-detail selection live in URL) ───
  const spineState = status
  const setSpineState = (value: SpineState): void => setStatusParam(value)
  const railService = serviceParam
  const setRailService = (value: string): void => setServiceParam(value)
  const search = searchParam
  const showDrafts = draftsParam === '1'
  const setShowDrafts = (value: boolean | ((prev: boolean) => boolean)): void => {
    const next = typeof value === 'function' ? value(showDrafts) : value
    setDraftsParam(next ? '1' : null)
  }
  const selectedId = Number.parseInt(openParam, 10) || null
  // The row the page itself (not the user) put in `open`; see the drawer-tier effect.
  const autoSelectedRef = useRef<number | null>(null)
  const setSelectedId = (value: number): void => {
    autoSelectedRef.current = null
    setOpenParam(String(value))
  }
  const selectRow = (id: number): void => {
    cancelPendingPreview()
    setSelectedId(id)
    if (drawerTier) {
      // Let a native second click reach the row before the modal covers it.
      pendingPreviewRef.current = window.setTimeout(() => {
        pendingPreviewRef.current = null
        setPaneOpen(true)
      }, 500)
    } else setPaneOpen(true)
  }
  // Multi-select for the bulk actions (Add to email / Delete), book ids.
  const [selectedForBasket, setSelectedForBasket] = useState<Set<number>>(new Set())
  const [highlightedId, setHighlightedId] = useState<number | null>(null)
  const queryClient = useQueryClient()
  const serverScope = {
    ...(mine ? { created_by_me: true } : {}),
  }
  // Rail + spine numbers over EVERY record — the 500-row page window is why
  // these used to disagree with the page's own total.
  // Page facets follow "Created by me"; the badge count below shares this
  // query while that toggle is on.
  const facetsQuery = useQuery({
    queryKey: booksFacetsKey(mine),
    queryFn: () => api.getBookFacets(serverScope),
  })
  const { count: myRecordsCount, query: myRecordsQuery } = useMyRecordsCount({ enabled: !isInmateReporter })

  // Every list and search request carries the full filter set: filtering here
  // would only ever see the rows already loaded.
  const serverFilterParams = useMemo<Parameters<typeof api.listBooks>[0]>(() => {
    const params: Parameters<typeof api.listBooks>[0] = {}
    if (mine) params.created_by_me = true
    if (filters.serviceId !== 'all') params.service_id = filters.serviceId
    if (filters.direction !== 'all') params.direction = filters.direction
    if (filters.categoryIds.length > 0) params.category_id = filters.categoryIds
    if (filters.fromDate) params.from_date = filters.fromDate
    if (filters.toDate) params.to_date = filters.toDate
    if (filters.drafts) params.drafts = true
    else if (filters.status !== 'all') params.approval_state = filters.status
    return params
  }, [mine, filters.serviceId, filters.direction, filters.categoryIds, filters.fromDate, filters.toDate, filters.drafts, filters.status])

  // Dashboard links must filter before the server's 500-row page window.
  // Keep mine's load-all-pages behaviour on the dashboard-shaped filters.
  const dashboardFiltered = mine && (status !== 'all' || !!fromParam || !!toParam || showDrafts)
  const fetchPage = async (
    params: Parameters<typeof api.listBooks>[0],
    offset: number,
  ): Promise<BookListResponse> => {
    const first = await api.listBooks(
      offset > 0
        ? { ...params, limit: BOOKS_PAGE_SIZE, offset }
        : { ...params, limit: BOOKS_PAGE_SIZE },
    )
    if (!dashboardFiltered || offset > 0) {
      return { ...first, offset: first.offset ?? offset }
    }
    const items = [...first.items]
    let total = first.total
    while (items.length < total) {
      const next = await api.listBooks({ ...params, limit: BOOKS_PAGE_SIZE, offset: items.length })
      if (next.items.length === 0) break
      items.push(...next.items)
      total = next.total
    }
    return { ...first, items, total, offset }
  }

  // `serviceParam` (`?service=`) is the single source for the service scope: the
  // desktop rail, the desktop Service popover and the mobile Service popover all
  // write it, so both layouts fetch the same server-side-scoped list.
  const listQuery = useInfiniteQuery({
    queryKey: ['books', 'all', serverFilterParams],
    queryFn: ({ pageParam }) => fetchPage(serverFilterParams, pageParam),
    initialPageParam: 0,
    getNextPageParam: nextPageOffset,
    placeholderData: keepPreviousData,
  })
  const listRaw = useMemo(
    () => mergeBookPages(listQuery.data?.pages),
    [listQuery.data],
  )
  // Rows whose delete is pending (6 s Undo window) are gone everywhere here —
  // desktop list, search results, pane pool and the rows handed to the phone list.
  const allRows: BookRead[] = useMemo(
    () => listRaw.filter((row) => !pendingIds.has(row.id)),
    [listRaw, pendingIds],
  )

  // ── Debounced server search (both layouts) ─────────────────────────────────
  const [debouncedSearch, setDebouncedSearch] = useState(search)
  const handleSearchChange = useCallback((val: string) => {
    setSearchParam(val || null)
  }, [setSearchParam])
  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedSearch(search), 300)
    return () => window.clearTimeout(handle)
  }, [search])
  const serverSearch = debouncedSearch
  const searching = search.trim() !== ''
  const serverSearchActive = searching && serverSearch.trim() !== ''
  const searchFilterParams = useMemo<Parameters<typeof api.listBooks>[0]>(
    () => ({ ...serverFilterParams, q: serverSearch }),
    [serverFilterParams, serverSearch],
  )
  const searchQuery = useInfiniteQuery({
    queryKey: ['books', 'search', serverSearch, serverFilterParams],
    queryFn: ({ pageParam }) => fetchPage(searchFilterParams, pageParam),
    initialPageParam: 0,
    getNextPageParam: nextPageOffset,
    enabled: serverSearchActive,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
  })
  const searchItems: BookRead[] = useMemo(
    () =>
      mergeBookPages(searchQuery.data?.pages).filter(
        (row) => !pendingIds.has(row.id),
      ),
    [searchQuery.data, pendingIds],
  )

  // Drafts card (desktop): its own request, so that no filter, and no failure of
  // the list, changes which drafts it knows.
  const draftsParams = useMemo<Parameters<typeof api.listBooks>[0]>(
    () => ({
      ...(mine ? { created_by_me: true } : {}),
      ...(filters.serviceId !== 'all' ? { service_id: filters.serviceId } : {}),
      drafts: true,
    }),
    [mine, filters.serviceId],
  )
  const draftsQuery = useQuery({
    queryKey: ['books', 'drafts', draftsParams],
    queryFn: () => api.listBooks({ ...draftsParams, limit: BOOKS_PAGE_SIZE }),
    enabled: isDesktop,
    placeholderData: keepPreviousData,
  })

  const categoriesQuery = useQuery({
    queryKey: ['book-categories'],
    queryFn: () => api.listBookCategories(),
    staleTime: Infinity,
  })
  const categories = categoriesQuery.data ?? []

  // A `?open=<id>` the page was loaded with (deep link, refresh): on desktop
  // flash + scroll to the row once; on mobile, or when the row is outside the
  // fetched window, open the full record page in place of this entry. Later
  // in-page selections only update `open`, so they never re-trigger this.
  const deepLinkOpenRef = useRef<number | null>(Number.parseInt(openParam, 10) || null)
  const deepLinkBouncedRef = useRef(false)
  useEffect(() => {
    const target = deepLinkOpenRef.current
    if (target === null) return
    if (isDesktop && !listQuery.isSuccess) return
    deepLinkOpenRef.current = null
    if (!isDesktop || !allRows.some((row) => row.id === target)) {
      deepLinkBouncedRef.current = true
      navigate(`/books/${target}`, { replace: true })
      return
    }
    setHighlightedId(target)
    window.setTimeout(() => {
      document.querySelector(`[data-book-id="${target}"]`)?.scrollIntoView({ block: 'center' })
    }, 100)
  }, [isDesktop, listQuery.isSuccess, allRows, navigate])
  // Auto-clear the highlight after a brief flash so re-navigating to the same
  // row again still produces a visible cue.
  useEffect(() => {
    if (highlightedId === null) return
    const handle = window.setTimeout(() => setHighlightedId(null), 1800)
    return () => window.clearTimeout(handle)
  }, [highlightedId])

  // Access ended while the page was open: nothing read before may stay, here or
  // in the cache. Asking for the capabilities again lets the route close itself.
  const pageQueries = [listQuery, searchQuery, draftsQuery, facetsQuery, myRecordsQuery]
  const refused = pageQueries.some(
    ({ error }) => error instanceof ApiError && (error.status === 401 || error.status === 403),
  )
  useEffect(() => {
    if (!refused) return
    const records = { queryKey: ['books'] }
    // Requests under way first: their answers must not put anything back.
    void queryClient.cancelQueries(records).then(() => {
      queryClient.removeQueries({ ...records, type: 'inactive' })
      for (const query of queryClient.getQueryCache().findAll(records)) {
        // A refused query keeps its error, which keeps the page closed. Any other
        // goes back to "not loaded": "loaded, without data" breaks its readers.
        if (query.state.status === 'error') query.setState({ ...query.state, data: undefined, dataUpdatedAt: 0 })
        else query.reset()
      }
      // The shell reads some of them too (approval counts) and may still do so.
      void queryClient.refetchQueries({
        ...records,
        type: 'active',
        predicate: ({ queryKey }) => !['all', 'search', 'drafts', 'facets'].includes(String(queryKey[1])),
      })
    })
    void queryClient.invalidateQueries({ queryKey: ['my-capabilities'] })
  }, [refused, queryClient])

  // Until the first answer of a search, it narrows the rows already loaded.
  const searchReady = serverSearchActive && searchQuery.data !== undefined
  const searchFailed = serverSearchActive && !searchReady && searchQuery.isError
  // Answered for exactly what is typed, not for the search before it.
  const searchSettled = searchReady && search === debouncedSearch && !searchQuery.isPlaceholderData
  const searchPending = searching && !searchSettled && !searchFailed
  const localQuery = searchReady ? '' : search.trim()
  const displayedRows: BookRead[] = useMemo(() => {
    if (refused) return []
    const source = searchReady ? searchItems : allRows
    const rows = localQuery
      ? source.filter((row) => matchesLocalSearch(row, localQuery))
      : source
    // Newest first, always: RecordsList groups *adjacent* dates.
    return [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at))
  }, [allRows, searchItems, searchReady, localQuery, refused])
  const mobileRows = displayedRows

  const hasFilters = hasActiveFilters(filters)

  // Header-line counts. Sourced from facets (global), not listQuery (now
  // service-scoped) — this must agree with the rail's "All" count.
  const total = facetsQuery.data?.total ?? 0
  // One status object both the desktop and mobile headers pass through
  // bookHeaderText — a single decision they can't diverge on (that's how the
  // mobile header missed the facets-error case: two hand-copied ternaries).
  const headerStatus = {
    listPending: listQuery.isPending,
    facetsPending: facetsQuery.isPending,
    facetsError: facetsQuery.isError,
    total,
  }

  // ── Desktop facets ──────────────────────────────────────────────────────────
  const serviceLabel = useServiceLabel()

  const spineCounts = useMemo<Record<SpineState, number>>(
    () => spineCountsFrom(facetsQuery.data, railService),
    [facetsQuery.data, railService],
  )

  const railItems = useMemo<RailItem[]>(
    () => railItemsFrom(facetsQuery.data, t('books.formKind.all'), serviceLabel, serviceParam),
    [facetsQuery.data, serviceLabel, t, serviceParam],
  )

  // Draft books (is_draft && !voided_at) — shown in the group card above the list
  const draftBooks: BookRead[] = useMemo(() => {
    if (refused) return []
    const source = draftsQuery.data?.items ?? []
    return source.filter((r) => r.is_draft && !r.voided_at && !pendingIds.has(r.id))
  }, [draftsQuery.data, pendingIds, refused])

  const desktopRows = displayedRows
  const desktopRowIds = useMemo(() => desktopRows.map((row) => row.id), [desktopRows])

  const selectedBook = useMemo(() => {
    if (refused) return null
    return (
      displayedRows.find((r) => r.id === selectedId) ??
      allRows.find((r) => r.id === selectedId) ??
      null
    )
  }, [allRows, displayedRows, refused, selectedId])

  const activeQuery = searchReady ? searchQuery : listQuery
  const isRefreshing = activeQuery.isPlaceholderData || searchPending
  // "No match" is only said once the server has answered.
  const listPending =
    !refused &&
    ((!searching && listQuery.isPending) || (isRefreshing && displayedRows.length === 0))
  const listFailed =
    refused || (searching ? searchFailed : listQuery.isError && listQuery.data === undefined)
  // The rows stay when only refreshing them failed; a further page that would
  // not load is reported in the footer instead.
  const refreshFailed =
    !listFailed && !isRefreshing && activeQuery.isError && !activeQuery.isFetchNextPageError
  const retryList = (): void => {
    if (!refused) {
      void (searchFailed ? searchQuery : activeQuery).refetch()
      return
    }
    // Any of them may be the one refused, and all were emptied; the page opens
    // once none is refused. A query not in use now matters only if it failed.
    for (const query of pageQueries) {
      if (query.isError || query.isEnabled) void query.refetch()
    }
  }
  // Selection alone (auto-select, deep link, Back) never opens the preview.
  const drawerOpen = drawerTier && paneOpen && selectedBook !== null

  // ── Navigation: every open carries the list context ─────────────────────────
  const listUrl = `${location.pathname}${location.search}`
  const buildNav = useCallback(
    (scrollY?: number): RecordNavState => ({
      from: listUrl,
      queue: desktopRowIds,
      scrollY: scrollY ?? scrollerRef.current?.scrollTop ?? 0,
    }),
    [listUrl, desktopRowIds],
  )
  const openFromList = useCallback(
    (id: number): void => {
      cancelPendingPreview()
      openRecord(navigate, id, buildNav())
    },
    [navigate, buildNav, cancelPendingPreview],
  )
  // After rows are scheduled for deletion the selection moves to the nearest
  // surviving row (inline tiers) or the drawer closes.
  const moveSelectionAfterDelete = (removed: ReadonlySet<number>): void => {
    if (selectedId === null || !removed.has(selectedId)) return
    if (drawerTier) {
      cancelPendingPreview()
      setPaneOpen(false)
      setOpenParam(null)
      return
    }
    const at = desktopRows.findIndex((row) => row.id === selectedId)
    const remaining = desktopRows.filter((row) => !removed.has(row.id))
    const next = remaining[Math.min(Math.max(at, 0), remaining.length - 1)]
    setOpenParam(next ? String(next.id) : null)
  }

  const rowMenu = useRecordRowMenu({
    open: openFromList,
    isScopedRole,
    onSubmit: submitBook,
    onDeleted: (id) => moveSelectionAfterDelete(new Set([id])),
  })

  // Back from a record: restore the scroll and select (inline) or flash (drawer)
  // the row, without expanding the preview in either tier.
  useListReturnFocus(scrollerRef, {
    isDesktop: inlinePane,
    ready: isDesktop && tier !== null && listQuery.isSuccess,
    onSelect: setSelectedId,
    onFlash: setHighlightedId,
  })
  const returnPending = typeof (location.state as { focusBookId?: unknown } | null)?.focusBookId === 'number'

  const closeDrawer = (): void => {
    const id = selectedId
    cancelPendingPreview()
    setPaneOpen(false)
    setOpenParam(null)
    // Focus returns to the row that opened the drawer.
    window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-book-id="${id}"] button`)?.focus()
    })
  }

  const handleToggleSelect = useCallback((id: number) => {
    setSelectedForBasket((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // ── Bulk actions ─────────────────────────────────────────────────────────────
  // Only rows currently shown count: a row hidden by a filter / search change is
  // neither counted nor acted on (it stays ticked and returns with its row).
  const selectedRows = useMemo(() => {
    const byId = new Map(desktopRows.map((row) => [row.id, row]))
    return [...selectedForBasket].flatMap((id) => {
      const row = byId.get(id)
      return row ? [row] : []
    })
  }, [selectedForBasket, desktopRows])
  // Signed / in-flight / Word-session rows are skipped, never deleted.
  const deletableRows = useMemo(
    () => selectedRows.filter((row) => deleteBlockReason(row, { has, isScopedRole }) === null),
    [selectedRows, has, isScopedRole],
  )
  const skippedCount = selectedRows.length - deletableRows.length
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false)

  const handleBulkDelete = (): void => {
    const removed = new Set(deletableRows.map((row) => row.id))
    scheduleDelete(deletableRows.map((row) => ({ id: row.id, ref: row.ref_number })))
    setSelectedForBasket(new Set())
    moveSelectionAfterDelete(removed)
  }

  const handleAddToEmail = useCallback(async () => {
    if (!canSendMail) return
    const results = await Promise.allSettled(selectedRows.map((row) => buildRecordBasketItem(row)))
    let added = 0
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        if (addToBasket(r.value).added) added += 1
      }
    }
    setSelectedForBasket(new Set())
    if (added > 0) {
      toast.success(t('basket.tray.added', { kind: t('basket.add') }))
    } else {
      toast(t('basket.tray.alreadyIn', { kind: t('basket.add') }))
    }
  }, [selectedRows, t, canSendMail])

  // Single-record "Add to email" from the record pane (same enrichment as the
  // bulk multi-select; toasts added / already-in / not-found).
  const handleAddOneToEmail = useCallback(
    async (book: BookRead) => {
      if (!canSendMail) return
      const item = await buildRecordBasketItem(book)
      if (!item) {
        toast.error(t('basket.addError'))
        return
      }
      if (addToBasket(item).added) {
        toast.success(t('basket.tray.added', { kind: t('basket.add') }))
      } else {
        toast(t('basket.tray.alreadyIn', { kind: t('basket.add') }))
      }
    },
    [t, canSendMail],
  )

  // ── Keyboard: J/K move the selection, Enter opens, Ctrl+Enter opens in a new
  //    tab, C copies the ref, Esc closes the drawer ──────────────────────────────
  // Active only on the desktop list and, in the drawer tier, only while the
  // drawer is open (nothing is "selected" in the user's mind otherwise).
  const keysActive = isDesktop && tier !== null && desktopRows.length > 0 && (!drawerTier || drawerOpen)
  const stepSelection = (delta: 1 | -1): boolean => {
    if (!keysActive) return false
    const at = desktopRows.findIndex((row) => row.id === selectedId)
    const nextIndex = at === -1 ? (delta > 0 ? 0 : desktopRows.length - 1) : at + delta
    const next = desktopRows[Math.min(Math.max(nextIndex, 0), desktopRows.length - 1)]
    if (next.id !== selectedId) {
      // Focus follows the selection when it was on a row, so Enter / Ctrl+Enter
      // act on the row just stepped to rather than the one last clicked.
      const focusInRow = document.activeElement?.closest('[data-book-id]') != null
      setSelectedId(next.id)
      const row = scrollerRef.current?.querySelector<HTMLElement>(`[data-book-id="${next.id}"]`)
      row?.scrollIntoView({ block: 'nearest' })
      if (focusInRow) row?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    }
    return true
  }
  useShortcutAction('recordNext', () => stepSelection(1))
  useShortcutAction('recordPrev', () => stepSelection(-1))
  useShortcutAction('recordOpen', () => {
    if (!keysActive || selectedBook === null) return false
    openFromList(selectedBook.id)
  })
  useShortcutAction('recordOpenNewTab', () => {
    // A focused row wins over the selection (Ctrl+Enter works from a Tab-focused
    // row, even in the drawer tier with the drawer closed).
    if (!isDesktop || tier === null) return false
    const focusedRow = document.activeElement?.closest<HTMLElement>('[data-book-id]')
    const id = Number(focusedRow?.dataset.bookId) || (keysActive ? selectedBook?.id : undefined)
    if (!id) return false
    window.open(`/books/${id}`, '_blank', 'noopener')
  })
  useShortcutAction('copyRef', () => {
    if (!keysActive || selectedBook === null) return false
    const { ref_number: ref } = selectedBook
    void copyToClipboard(ref).then((ok) => {
      if (ok) toast.success(t('books.record.copiedRef'), { reference: ref })
      else toast.error(t('common.copyFailed'))
    })
  })
  useShortcutAction('escape', () => {
    if (!drawerOpen && pendingPreviewRef.current === null) return false
    closeDrawer()
  })

  // Auto-select the first visible row when nothing is selected or the selected
  // row fell out of the current filter. An effect, not a render-time call: the
  // selection is a URL param, and navigating while rendering updates the router
  // mid-render (React's "Cannot update a component while rendering" error).
  // Inline tiers only: the drawer tier keeps the list full-width until a row is
  // chosen, and mobile never uses selectedId. A pending Back-restore selects its
  // own row, so it must not be pre-empted by the first row.
  const firstRowId = desktopRows[0]?.id ?? null
  // No `open` at all, or an `open` whose record is gone (Created-by-me / service
  // change dropped it) → pick the first row.
  const selectionGone = openParam ? listQuery.isSuccess && selectedBook === null : true
  // Local matches may fill the list before the first desktop search completes
  // (including on rotation). Pick the first settled result, not a fallback row.
  const needsAutoSelect =
    inlinePane &&
    !returnPending &&
    selectionGone &&
    firstRowId !== null &&
    (!searching || (searchSettled && !searchQuery.isFetching)) &&
    (selectedId === null || !desktopRows.some((r) => r.id === selectedId))
  useEffect(() => {
    // A deep link that is bouncing to the record page (declared above, so it has
    // already run this commit) must not race a re-selection.
    if (!needsAutoSelect || firstRowId === null || deepLinkBouncedRef.current) return
    autoSelectedRef.current = firstRowId
    setOpenParam(String(firstRowId))
  }, [needsAutoSelect, firstRowId, setOpenParam])
  // Drop a collapsed auto-selection when entering the drawer tier. An explicitly
  // opened preview (including the strip) and user-chosen/deep-linked rows stay.
  useEffect(() => {
    if (!drawerTier || paneOpen || autoSelectedRef.current === null) return
    if (autoSelectedRef.current === selectedId) setOpenParam(null)
    autoSelectedRef.current = null
  }, [drawerTier, paneOpen, selectedId, setOpenParam])

  const mineToggle = isInmateReporter
    ? undefined
    : {
        pressed: mine,
        count: myRecordsCount,
        onToggle: () => setFilters({ ...filters, mine: !filters.mine }),
      }

  const listEmpty = hasFilters ? (
    <EmptyState
      icon={BookOpen}
      message={t('books.list.noMatch')}
      actionLabel={t('books.filters.clear')}
      onAction={clearAllFilters}
    />
  ) : (
    <EmptyState
      icon={BookOpen}
      message={t('books.emptyUnfiltered')}
      actionLabel={t('books.newRecord')}
      onAction={() =>
        navigate(newRecordHref(scopedRoleOf(user) === 'inmate_reporter'))
      }
    />
  )

  const refreshNotice = refreshFailed && (
    <DashboardAlert className="m-2 shrink-0" message={t('books.list.refreshFailed')} onRetry={retryList} />
  )
  // Rows waiting out their Undo are already gone from the list and its numbers.
  const loadedRows = mergeBookPages(activeQuery.data?.pages)
  const hiddenRows = loadedRows.filter((row) => pendingIds.has(row.id)).length
  const listFooter =
    localQuery === '' && activeQuery.hasNextPage && !activeQuery.isPlaceholderData ? (
      <div
        data-testid="books-list-footer"
        className="flex flex-wrap items-center justify-center gap-2 border-t border-hairline px-3.5 py-2.5 text-[0.75em] text-muted-foreground"
      >
        {activeQuery.isFetchNextPageError ? (
          <span role="alert">{t('common.loadError')}</span>
        ) : (
          <span>
            {t('books.list.showingNewest', {
              shown: loadedRows.length - hiddenRows,
              total: (activeQuery.data?.pages.at(-1)?.total ?? 0) - hiddenRows,
            })}
          </span>
        )}
        <button
          type="button"
          disabled={activeQuery.isFetchingNextPage}
          onClick={() => void activeQuery.fetchNextPage()}
          className="inline-flex min-h-8 items-center rounded-full border border-hairline bg-surface-tinted px-3 text-[0.95em] font-semibold text-foreground transition-colors hover:border-primary hover:text-primary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11"
        >
          {activeQuery.isFetchingNextPage
            ? t('common.loading')
            : t(activeQuery.isFetchNextPageError ? 'common.retry' : 'books.list.loadMore')}
        </button>
      </div>
    ) : null

  const paneProps = {
    nav: buildNav,
    onSizeChange: onPaneSizeChange,
    onContinueDraft: (id: number) => setPreviewBookId(id),
    onSubmit: submitBook,
    onSelectBook: (id: number) => setSelectedId(id),
    onAddToEmail: handleAddOneToEmail,
    onDeleted: (id: number) => moveSelectionAfterDelete(new Set([id])),
  }

  return (
    <div className={cn('flex h-full flex-1 flex-col bg-background', isDesktop ? 'overflow-hidden' : 'overflow-y-auto')}>
      {isDesktop ? (
        /* ───── Desktop: spine + register + pane ───── */
        <div
          ref={setWrapEl}
          data-records-page
          data-tier={tier ?? undefined}
          className="@container/page flex min-h-0 flex-1 flex-col px-6 pb-5 pt-4"
        >
          <header className="mb-3 flex shrink-0 items-end justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-[1.45em] font-bold tracking-tight text-foreground">{t('books.title')}</h1>
              <div className="mt-0.5 text-[0.8em] text-muted-foreground">
                {bookHeaderText(headerStatus, t)}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <RefreshButton />
              {!isScopedRole && (
                <button
                  type="button"
                  onClick={() => navigate('/books/approvals')}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-hairline bg-surface-tinted px-4 py-2 text-[0.85em] font-semibold text-foreground transition-colors hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 motion-reduce:transition-none"
                >
                  <Stamp className="h-3.5 w-3.5" strokeWidth={2} />
                  {t('books.approvals.title')}
                </button>
              )}
            </div>
          </header>
          {!isScopedRole && <ScanBackEntry />}
          {facetsQuery.isError ? (
            // A failed facets fetch must never render as an honest "0" — the spine's
            // whole reason to exist is to be a number the operator can trust. Show a
            // retry affordance in its place, matching the list pane's error pattern.
            <div className="mb-3 flex items-center justify-between gap-3 rounded-2xl border border-hairline bg-surface px-3.5 py-2.5">
              <span className="text-[0.8em] text-muted-foreground">{t('common.loadError')}</span>
              <button
                type="button"
                onClick={() => void facetsQuery.refetch()}
                className="rounded-full border border-hairline px-3 py-1 text-[0.75em] font-semibold text-muted-foreground transition-colors hover:border-primary hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
              >
                {t('common.retry')}
              </button>
            </div>
          ) : (
            <StatusSpine
              counts={spineCounts}
              active={spineState}
              onChange={setSpineState}
              showAwaitingScan={!isScopedRole}
            />
          )}
          <div
            style={{ '--pane-w': PANE_WIDTH[inlinePane ? paneSize : 'normal'] } as React.CSSProperties}
            className={cn(
              'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] gap-3',
              isScopedRole
                ? '@5xl/page:grid-cols-[minmax(0,1fr)_var(--pane-w)]'
                : '@5xl/page:grid-cols-[3.5rem_minmax(0,1fr)_var(--pane-w)] @7xl/page:grid-cols-[15rem_minmax(0,1fr)_var(--pane-w)]',
            )}
          >
            {!isScopedRole && (
              <div className="hidden min-h-0 @5xl/page:grid">
                {facetsQuery.isError ? (
                  <div className="rounded-2xl border border-hairline bg-surface py-8">
                    <EmptyState
                      icon={BookOpen}
                      message={t('common.loadError')}
                      actionLabel={t('common.retry')}
                      onAction={() => void facetsQuery.refetch()}
                    />
                  </div>
                ) : (
                  <FormRail
                    items={railItems}
                    active={railService}
                    onChange={setRailService}
                    tier={tier === 'icons' ? 'icons' : 'full'}
                    mine={mineToggle}
                  />
                )}
              </div>
            )}
            <section className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-hairline bg-surface">
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline p-2.5">
                <Input
                  value={search}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  placeholder={t('books.pane.searchPlaceholder')}
                  className="h-8 min-w-[10rem] flex-1 rounded-full border-hairline bg-surface-raised text-[0.82em] pointer-coarse:h-11"
                  data-testid="records-search"
                />
                {/* Below 64rem there is no rail: its two jobs move into the toolbar. */}
                {!isScopedRole && (
                  <span className="contents @5xl/page:hidden">
                    <ServicePopover items={railItems} active={railService} onChange={setRailService} />
                  </span>
                )}
                {!isScopedRole && (
                  <FiltersPopover filters={filters} categories={categories} onChange={setFilters} />
                )}
                {mineToggle && (
                  <span className={cn('contents', !isScopedRole && '@5xl/page:hidden')}>
                    <MineChip {...mineToggle} variant="chip" />
                  </span>
                )}
                {/* Drafts filter pill — shows only when there are drafts */}
                {draftBooks.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowDrafts((v) => !v)}
                    aria-pressed={showDrafts}
                    className={cn(
                      'inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[0.75em] font-semibold transition-colors motion-reduce:transition-none pointer-coarse:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      showDrafts
                        ? 'border-warning/40 bg-warning-soft text-warning'
                        : 'border-hairline bg-surface-tinted text-muted-foreground hover:bg-border hover:text-foreground',
                    )}
                  >
                    {t('books.filters.drafts')}
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-warning/20 px-1 text-[0.85em] font-bold text-warning">
                      <bdi dir="ltr">{draftBooks.length}</bdi>
                    </span>
                  </button>
                )}
              </div>
              {listPending ? (
                <div className="flex flex-col">
                  {Array.from({ length: 8 }).map((_, i) => (
                    <SkeletonRow key={i} cols={4} />
                  ))}
                </div>
              ) : listFailed ? (
                <div className="py-12">
                  <EmptyState
                    icon={BookOpen}
                    message={t('common.loadError')}
                    actionLabel={t('common.retry')}
                    onAction={retryList}
                  />
                </div>
              ) : (
                <>
                  {refreshNotice}
                  {isRefreshing && (
                    <div
                      role="status"
                      aria-busy="true"
                      data-testid="books-list-loading"
                      className="shrink-0 border-b border-hairline"
                    >
                      <span className="sr-only">{t('common.loading')}</span>
                      <SkeletonRow cols={4} />
                    </div>
                  )}
                  {draftsQuery.isError && !refused && (
                    <DashboardAlert
                      className="m-2 shrink-0"
                      message={t('books.list.draftsFailed')}
                      onRetry={draftsQuery.refetch}
                    />
                  )}
                  {/* Drafts group card — dashed border, raised bg, above the list */}
                  {draftBooks.length > 0 && !showDrafts && (
                    <div className="shrink-0 border-b border-hairline bg-surface-raised px-3 py-2.5">
                      <details className="group rounded-xl border border-dashed border-warning/50 bg-warning-soft/30 p-3">
                        <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:rounded-sm">
                          <span className="flex items-center gap-1.5 text-[0.75em] font-bold uppercase tracking-[0.07em] text-warning">
                            <ChevronRight
                              aria-hidden
                              className="h-3.5 w-3.5 transition-transform motion-reduce:transition-none group-open:rotate-90 rtl:-scale-x-100"
                            />
                            {t('books.filters.drafts')} (<bdi dir="ltr">{draftBooks.length}</bdi>)
                          </span>
                        </summary>
                        <div className="mt-2 flex flex-col gap-1.5">
                          <button
                            type="button"
                            onClick={() => setShowDrafts(true)}
                            className="self-end text-[0.72em] text-muted-foreground underline hover:text-foreground"
                          >
                            {t('books.filters.drafts')}
                          </button>
                          {draftBooks.slice(0, 3).map((draft) => (
                            <div
                              key={draft.id}
                              className="flex flex-wrap items-center gap-2 rounded-lg bg-surface px-2.5 py-1.5"
                            >
                              <span className="font-mono text-[0.72em] font-bold text-primary">
                                <bdi dir="ltr">{draft.ref_number}</bdi>
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[0.75em] text-foreground">
                                {draft.subject ?? '—'}
                              </span>
                              <BookStatusChips book={draft} noClassification />
                              {!isScopedRole && <WordSessionActions book={draft} isMobile={isMobile} />}
                            </div>
                          ))}
                          {draftBooks.length > 3 && (
                            <button
                              type="button"
                              onClick={() => setShowDrafts(true)}
                              className="text-start text-[0.72em] text-muted-foreground underline hover:text-foreground"
                            >
                              +<bdi dir="ltr">{draftBooks.length - 3}</bdi> {t('books.filters.drafts')}
                            </button>
                          )}
                        </div>
                      </details>
                    </div>
                  )}
                  {!isScopedRole && selectedRows.length > 0 && (
                    <div
                      role="region"
                      aria-label={t('books.list.selected', { count: selectedRows.length })}
                      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-hairline bg-surface-raised px-3.5 py-2"
                    >
                      <div className="flex flex-col">
                        <span className="text-xs text-foreground">
                          {t('books.list.selected', { count: selectedRows.length })}
                        </span>
                        {skippedCount > 0 && (
                          <small className="text-[0.7rem] text-muted-foreground">
                            {t('books.list.skippedMany', { count: skippedCount })}
                          </small>
                        )}
                      </div>
                      {canSendMail && (
                        <button
                          type="button"
                          onClick={() => void handleAddToEmail()}
                          className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 motion-reduce:transition-none pointer-coarse:min-h-11"
                        >
                          {t('basket.addN', { count: selectedRows.length })}
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          aria-disabled={deletableRows.length === 0 ? true : undefined}
                          onClick={() => {
                            if (deletableRows.length > 0) setConfirmDeleteOpen(true)
                          }}
                          className={cn(
                            'ms-auto inline-flex min-h-8 items-center gap-1.5 rounded-full border border-accent/40 px-3 py-1 text-xs font-semibold text-accent transition-colors hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 motion-reduce:transition-none pointer-coarse:min-h-11',
                            deletableRows.length === 0 && 'opacity-50',
                          )}
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                          {t('books.list.deleteMany', { count: deletableRows.length })}
                        </button>
                      )}
                    </div>
                  )}
                  <RecordsList
                    rows={desktopRows}
                    selectedId={selectedId}
                    highlightedId={highlightedId}
                    onSelect={selectRow}
                    selected={isScopedRole ? undefined : selectedForBasket}
                    onToggleSelect={isScopedRole ? undefined : handleToggleSelect}
                    nav={buildNav}
                    scrollerRef={scrollerRef}
                    empty={listEmpty}
                    isScopedRole={isScopedRole}
                    footer={listFooter}
                    // Beside the inline preview too; the modal drawer covers the list.
                    rowMenu={drawerOpen ? undefined : rowMenu.itemsFor}
                    onRowMenuOpen={(book) => {
                      cancelPendingPreview()
                      rowMenu.onMenuOpen(book)
                      // An open preview follows the menu's row, so both show one record.
                      if (inlinePane && paneOpen && book.id !== selectedId) setSelectedId(book.id)
                    }}
                  />
                </>
              )}
            </section>
            {inlinePane && (
              <RecordPane
                {...paneProps}
                book={selectedBook}
                mode="inline"
                size={paneSize}
              />
            )}
          </div>
          {drawerOpen && selectedBook !== null &&
            createPortal(
              <>
                <div
                  aria-hidden
                  className="fixed inset-0 z-40 bg-foreground/15"
                  onClick={closeDrawer}
                />
                <RecordDrawer label={selectedBook.ref_number} closeLabel={t('common.close')}>
                  <RecordPane
                    {...paneProps}
                    book={selectedBook}
                    mode="drawer"
                    size="normal"
                    onClose={closeDrawer}
                  />
                </RecordDrawer>
              </>,
              document.body,
            )}
          {rowMenu.dialogs}
        </div>
      ) : (
        /* ───── Mobile: header + filter bar + card list ───── */
        <>
          <header className="px-3 pb-2 pt-3 sm:px-6 sm:pb-3 sm:pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2.5 sm:items-end sm:gap-4">
              <div className="min-w-0 flex-[1_1_10em]">
                <div className="hidden text-[0.75em] font-medium uppercase tracking-[0.18em] text-muted-foreground sm:block">
                  {t('books.eyebrow', { defaultValue: t('employees.eyebrow') })}
                </div>
                <h1 className="text-[1.25em] font-bold leading-tight tracking-tight text-foreground sm:mt-1 sm:text-[1.6em]">
                  {t('books.title')}
                </h1>
                <div className="mt-0.5 text-[0.76em] text-muted-foreground sm:mt-1 sm:text-[0.84em]">
                  {bookHeaderText(headerStatus, t)}
                </div>
              </div>
              <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1.5 sm:gap-2">
                <RefreshButton />
                {!isScopedRole && (
                  <button
                    type="button"
                    onClick={() => navigate('/books/approvals')}
                    className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border border-hairline bg-surface-tinted px-3 py-1.5 text-[0.8em] font-semibold text-foreground transition-colors hover:border-primary hover:text-primary pointer-coarse:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 motion-reduce:transition-none sm:px-4 sm:py-2 sm:text-[0.85em]"
                  >
                    <Stamp className="h-3.5 w-3.5" strokeWidth={2} />
                    {t('books.approvals.title')}
                  </button>
                )}
              </div>
            </div>
          </header>

          {!isScopedRole && (
            <div className="px-3 sm:px-6">
              <ScanBackEntry />
            </div>
          )}

          <div className="px-3 pb-1.5 sm:px-6 sm:pb-2">
            {isScopedRole ? (
              <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-surface px-2.5 py-2 sm:px-3">
                <Input
                  value={filters.q}
                  onChange={(e) => setFilters({ ...filters, q: e.target.value })}
                  placeholder={t('books.pane.searchPlaceholder')}
                  className="h-9 min-w-[8rem] flex-1 rounded-full border-hairline bg-surface-raised text-[0.82em] pointer-coarse:min-h-[44px]"
                />
                <select
                  value={filters.status}
                  onChange={(e) =>
                    setFilters({ ...filters, status: e.target.value as BooksFilters['status'] })
                  }
                  aria-label={t('books.filters.status')}
                  className="h-9 rounded-full border border-hairline bg-surface-tinted px-3 text-[0.78em] text-foreground pointer-coarse:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <option value="all">{t('books.filters.statusAll')}</option>
                  <option value="none">{t('books.approval.stateDraft')}</option>
                  <option value="pending">{t('books.approval.statePending')}</option>
                  <option value="approved">{t('books.approval.stateApproved')}</option>
                  <option value="returned">{t('books.approval.stateReturned')}</option>
                  <option value="rejected">{t('books.approval.stateRejected')}</option>
                </select>
              </div>
            ) : (
              <BooksFilterBar
                filters={filters}
                categories={categories}
                services={facetsQuery.data?.services ?? []}
                onChange={setFilters}
              />
            )}
          </div>

          {refreshNotice}
          <BooksMobileList
            isPending={listPending}
            isError={listFailed}
            onRetry={retryList}
            rows={mobileRows}
            hasFilters={hasFilters}
            isAr={isAr}
            isScopedRole={isScopedRole}
            isRefreshing={isRefreshing}
            footer={listFooter}
            mine={isScopedRole ? mineToggle : undefined}
            newRecordPath={newRecordHref(scopedRoleOf(user) === 'inmate_reporter')}
            canSubmit={canSubmit}
            userId={user?.id}
            highlightedId={highlightedId}
            onSubmit={submitBook}
            onClearFilters={clearAllFilters}
            search={
              isScopedRole ? undefined : (
                <BooksSearchField filters={filters} onChange={setFilters} />
              )
            }
          />
        </>
      )}

      {!isScopedRole && submitBookId !== null && (
        <SubmitForApprovalDialog
          bookId={submitBookId}
          onClose={() => setSubmitBookId(null)}
        />
      )}

      <BookPreview
        bookId={previewBookId}
        onClose={() => setPreviewBookId(null)}
        onSubmitForApproval={(id) => {
          setPreviewBookId(null)
          submitBook(id)
        }}
      />

      {!isScopedRole && (
        <ConfirmDialog
          open={confirmDeleteOpen}
          onOpenChange={setConfirmDeleteOpen}
          title={t('books.list.deleteMany', { count: deletableRows.length })}
          description={
            skippedCount > 0 ? (
              <>
                <p>{t('books.record.deleteBody')}</p>
                <p>{t('books.list.skippedMany', { count: skippedCount })}</p>
              </>
            ) : (
              t('books.record.deleteBody')
            )
          }
          confirmLabel={t('books.bulk.delete')}
          onConfirm={handleBulkDelete}
          destructive
        />
      )}
    </div>
  )
}
