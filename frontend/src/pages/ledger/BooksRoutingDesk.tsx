import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, ReactNode } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Archive, ArrowDownUp, ArrowLeft, BookText, Check, CheckCheck, ChevronDown, ChevronUp, Eye, FilePlus2, FileText, Flag,
  Folder, FolderPlus, Maximize2, MessageSquareText, Minimize2, PenLine, Search, Send, X,
} from 'lucide-react'
import { CheckboxItem, ItemIndicator } from '@radix-ui/react-dropdown-menu'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { RelatedSearch } from './RelatedSearch'
import { usePassiveRestore } from './usePassiveRestore'

import { ConfidentialityMark } from '@/components/books/ConfidentialityChip'
import { DocumentState } from '@/components/books/DocumentState'
import { PurposeMark } from '@/components/books/PurposeMark'
import { RecordRecipientsPanel } from '@/components/books/RecordRecipientsPanel'
import { RecordThreadSection } from '@/components/books/RecordThreadSection'
import { SendRecordDialog } from '@/components/books/SendRecordDialog'
import { useInboxActions } from '@/components/books/useInboxActions'
import { useBookFolderFiling } from '@/components/books/useBookFolderFiling'
import { useReplyActions } from '@/components/books/useReplyActions'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Kbd } from '@/components/ui/kbd'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { api, apiErrorMessage } from '@/lib/api'
import type { BookInboxRead, BookListResponse, BookRead, BookRecipientRead, BookSortKey, SendPurpose } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { formatDmy } from '@/lib/formatDmy'
import { serviceHref } from '@/lib/quickActions'
import { useCapabilities } from '@/lib/useCapabilities'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { useIsMobile } from '@/lib/useIsMobile'
import { useSearchParam, useUrlOverlay } from '@/lib/urlState'
import { cn } from '@/lib/utils'
import { inboxSummaryKey } from '@/pages/books/useInboxCount'
import { defaultPaperKey, paperCountOf, paperKey, papersOf } from '@/pages/books/recordPapers'
import type { PaperKey } from '@/pages/books/recordPapers'
import { toast } from '@/lib/toast'
import { BookFolderHeader } from './BookFolderHeader'
import { canStartLedgerBook, ledgerReturnState, LEDGER_BOOK_SERVICE } from './booksLedgerReturn'
import { BooksRail, ScopeIcon } from './BooksRail'
import type { Scope } from './BooksRail'
import { BOOK_DRAG_TYPE, useBookFolders } from './useBookFolders'
import { postApi } from './post/postApi'
import { LedgerChannels } from './LedgerChannels'
import { SelectMode, SelectRow, SelectionBar } from './DeskSelection'
import { useDeskSelection } from './useDeskSelection'


const RecordPaperViewer = lazy(() => import('@/pages/books/RecordPaperViewer'))

type ListScope = Scope | 'any' | 'folder'
const INBOX_BY_SCOPE: Record<Exclude<ListScope, 'folder'>, 'received' | 'done' | 'sent' | 'archived' | 'any'> = {
  incoming: 'received', done: 'done', outgoing: 'sent', archived: 'archived', any: 'any',
}
type SortColumn = 'date' | 'ref' | 'subject' | 'purpose' | 'confidentiality' | 'status'
const SORT_LABEL: Record<SortColumn, string> = {
  date: 'ledger.booksDesk.sent', ref: 'ledger.booksDesk.columns.ref', subject: 'ledger.booksDesk.columns.subject',
  purpose: 'books.send.purpose', confidentiality: 'ledger.booksDesk.confidentiality', status: 'ledger.booksDesk.columns.state',
}
const MOBILE_SORTS: readonly BookSortKey[] = ['-date', 'date', 'ref', 'subject', 'purpose', '-confidentiality', 'status']
const PAGE_SIZE = 50

function BookDate({ value }: { value: string }): React.JSX.Element {
  return <time dateTime={value} dir="ltr" className="font-mono tabular-nums">{formatDmy(value.slice(0, 10))}</time>
}

function Person({ label, name, title, className, tooltip, extra }: {
  label: string; name: string; title?: string | null; className?: string; tooltip?: string; extra?: ReactNode
}): React.JSX.Element {
  return (
    <span className={cn('inline-flex min-w-0 max-w-full items-baseline gap-1 xl:block', className)} title={tooltip ?? (title ? `${title} (${name})` : name)}>
      <span className="shrink-0 xl:sr-only">{label}: </span>
      <span className="min-w-0">
        <span className="text-foreground xl:line-clamp-2 xl:break-words"><bdi>{title || name}</bdi>{extra}</span>
        {title && <span className="text-xs text-muted-foreground xl:mt-0.5 xl:block"><span className="xl:hidden"> (</span><bdi>{name}</bdi><span className="xl:hidden">)</span></span>}
      </span>
    </span>
  )
}

/** Which desk place a search hit lives in, from the caller's own send row. */
function scopeOf(book: BookRead): Scope {
  const inbox = book.my_inbox
  if (!inbox) return 'outgoing'
  return inbox.archived_at ? 'archived' : inbox.done_at ? 'done' : 'incoming'
}


// One template for the header and every row so columns align from xl up; below xl rows stack.
// purpose | ref | subject (+ type, level) | from | to | signatory | status | date.
// Subject takes a double share of the spare width; the three people columns one share each.
const DESK_GRID = 'xl:grid-cols-[7rem_5rem_minmax(11rem,2fr)_minmax(7.5rem,1fr)_minmax(7.5rem,1fr)_minmax(7.5rem,1fr)_6.5rem_5rem]'

function DeskLoading(): React.JSX.Element {
  return <div className="space-y-4 p-5" aria-busy="true"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-5 w-full" /><Skeleton className="h-5 w-1/2" /></div>
}

/** Where the book stands in my inbox: shape + text, so colour is never the only cue. */
function InboxState({ inbox }: { inbox: BookInboxRead }): React.JSX.Element {
  const { t } = useTranslation()
  if (inbox.archived_at) return <span className="inline-flex items-center gap-1.5"><Archive className="h-3.5 w-3.5 shrink-0" aria-hidden />{t('ledger.booksDesk.state.archived')}</span>
  if (inbox.done_at) return <span className="inline-flex items-center gap-1.5 text-success"><CheckCheck className="h-3.5 w-3.5 shrink-0" aria-hidden />{t('books.inbox.doneState')}</span>
  if (inbox.read_at) return <span>{t('ledger.booksDesk.state.read')}</span>
  return <span className="inline-flex items-center gap-1.5 font-semibold text-foreground"><span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-primary" />{t('ledger.booksDesk.state.unread')}</span>
}

function PaperCount({ count }: { count: number }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <span className="inline-flex shrink-0 items-center gap-1 font-mono text-xs font-normal tabular-nums text-muted-foreground">
      <FileText className="h-3.5 w-3.5" aria-hidden />
      <bdi dir="ltr" aria-hidden>{count}</bdi>
      <span className="sr-only">{t('books.pane.papers', { count })}</span>
    </span>
  )
}

export function BooksRoutingDesk({ switcher }: { switcher?: ReactNode } = {}): React.JSX.Element {
  return <LedgerChannels switcher={switcher} records={<BookQueues />} />
}

function BookQueues() {
  const { t, i18n } = useTranslation()
  const isMobile = useIsMobile()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const { user } = useAuth()
  const [params, setParams] = useSearchParams()
  const rawScope = params.get('scope')
  const scope: Scope = rawScope === 'done' || rawScope === 'outgoing' || rawScope === 'archived' ? rawScope : 'incoming'
  const rawFolder = params.get('folder') ?? ''
  const folderId = /^\d+$/.test(rawFolder) && Number(rawFolder) > 0 ? Number(rawFolder) : null
  const initial = (useLocation().state as { ledgerFind?: string } | null)?.ledgerFind ?? ''
  const [broader, setBroader] = useState(!!initial)
  const [folderDrawerOpen, setFolderDrawerOpen] = useState(false)
  const [rawSort, setSort] = useSearchParam('sort', { fallback: '-date' })
  const sort: BookSortKey = /^-?(date|ref|subject|purpose|confidentiality|status)$/.test(rawSort) ? rawSort as BookSortKey : '-date'
  const [bookParam] = useSearchParam('book')
  // Opening pushes, so the toolbar Back and the browser Back both return to the list.
  const bookPage = useUrlOverlay('book', ['view'])
  const [view, setView] = useSearchParam('view')
  const selectedId = /^\d+$/.test(bookParam) && Number(bookParam) > 0 ? Number(bookParam) : null
  const [lastOpenedId, setLastOpenedId] = useState(selectedId)
  if (selectedId !== null && selectedId !== lastOpenedId) setLastOpenedId(selectedId)
  const deskRef = useRef<HTMLElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [search, setSearch] = useState(initial)
  const [query, setQuery] = useState(initial)
  const [offset, setOffset] = useState(0)
  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(search.trim()); setOffset(0) }, 300)
    return () => window.clearTimeout(timer)
  }, [search])
  const listScope: ListScope = query && broader ? 'any' : folderId ? 'folder' : scope
  const open = selectedId !== null
  const folders = useBookFolders(!open)
  const selection = useDeskSelection(JSON.stringify([folderId, listScope, query, sort, offset]))
  useShortcutAction('focusSearch', useCallback(() => {
    if (open || !searchRef.current) return false
    searchRef.current.focus()
    searchRef.current.select()
  }, [open]))
  useEffect(() => {
    // Back restores the row, or the current rail place when that row left the list.
    if (selectedId !== null || lastOpenedId === null) return
    const desk = deskRef.current
    ;(desk?.querySelector<HTMLElement>(`[data-book-id="${lastOpenedId}"]`)
      ?? desk?.querySelector<HTMLElement>('nav [aria-current="page"]')
      ?? searchRef.current)?.focus()
  }, [selectedId, lastOpenedId])
  const list = useQuery({
    queryKey: ['books', 'routing', listScope, query, sort, offset, listScope === 'folder' ? folderId : null],
    queryFn: () => api.listBooks({ ...(listScope === 'folder' ? { folder_id: folderId! } : { inbox: INBOX_BY_SCOPE[listScope] }), q: query || undefined, sort, limit: PAGE_SIZE, offset }),
    enabled: !open,
    staleTime: 30_000,
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[2] === listScope && previousQuery.queryKey[6] === (listScope === 'folder' ? folderId : null) ? keepPreviousData(previous) : undefined,
  })
  const detail = useQuery({
    queryKey: ['books', 'detail', selectedId, null],
    queryFn: async () => {
      // The dossier posts intentional opens separately; a detail fetch is passive.
      const book = await api.getBook(selectedId!, undefined, { markRead: false })
      if (book.my_inbox?.read_at) {
        // A read receipt must not make a mutation-invalidated scope fresh again.
        qc.setQueriesData<BookListResponse>({ queryKey: ['books', 'routing'], predicate: (query) => !query.state.isInvalidated }, (previous) => previous && ({
          ...previous,
          items: previous.items.map((row) => row.id === book.id ? { ...row, my_inbox: book.my_inbox } : row),
        }))
        void qc.invalidateQueries({ queryKey: inboxSummaryKey })
        void qc.invalidateQueries({ queryKey: ['notifications', 'counts'] })
      }
      return book
    },
    enabled: selectedId !== null,
    placeholderData: () => list.data?.items.find((book) => book.id === selectedId),
  })

  function selectPlace(value: Scope | number): void {
    setOffset(0)
    setSearch('')
    setQuery('')
    setFolderDrawerOpen(false)
    setBroader(false)
    setParams((previous) => {
      const next = new URLSearchParams(previous)
      next.delete(typeof value === 'number' ? 'scope' : 'folder')
      next.set(typeof value === 'number' ? 'folder' : 'scope', String(value))
      next.delete('book')
      next.delete('view')
      return next
    }, { replace: true })
  }
  function changeSort(value: BookSortKey): void {
    setOffset(0)
    setSort(value)
  }
  function sortHeader(column: SortColumn): ReactNode {
    const active = sort.replace('-', '') === column
    const next: BookSortKey = active ? (sort.startsWith('-') ? column : `-${column}`) : column === 'date' || column === 'confidentiality' ? `-${column}` : column
    const descending = sort.startsWith('-')
    return (
      <button type="button" className={cn('inline-flex items-center gap-1 text-start hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring', column === 'date' && 'justify-end')} aria-pressed={active} aria-label={t('ledger.booksDesk.sortBy', { column: t(SORT_LABEL[column]), direction: t(`ledger.booksDesk.${next.startsWith('-') ? 'descending' : 'ascending'}`) })} onClick={() => changeSort(next)}>
        {t(SORT_LABEL[column])}
        {active && (descending ? <ChevronDown className="h-3 w-3 shrink-0" aria-hidden /> : <ChevronUp className="h-3 w-3 shrink-0" aria-hidden />)}
      </button>
    )
  }
  function updateInbox(id: number, inbox: BookInboxRead): void {
    const staysInScope = (value: unknown): boolean => value === 'outgoing' || value === 'any' || value === 'folder'
      || (value === 'archived' ? !!inbox.archived_at : !inbox.archived_at && (value === 'done' ? !!inbox.done_at : !inbox.done_at))
    // Never open the next employee's correspondence as a side effect of completion.
    if (selectedId === id && !staysInScope(listScope)) bookPage.close()
    void qc.invalidateQueries({ queryKey: ['book-post', 'list'] })
    qc.setQueryData<BookRead>(['books', 'detail', id, null], (previous) => previous && ({ ...previous, my_inbox: inbox }))
    for (const [key] of qc.getQueriesData<BookListResponse>({ queryKey: ['books', 'routing'] })) {
      qc.setQueryData<BookListResponse>(key, (previous) => {
        if (!previous) return previous
        const included = previous.items.some((row) => row.id === id)
        return {
          ...previous,
          items: staysInScope(key[2]) ? previous.items.map((row) => row.id === id ? { ...row, my_inbox: inbox } : row) : previous.items.filter((row) => row.id !== id),
          total: included && !staysInScope(key[2]) ? previous.total - 1 : previous.total,
        }
      })
    }
  }
  const scopeLabel = (value: Scope): string => t(`ledger.booksDesk.${value}`)
  const rows = list.data?.items ?? []
  const reader = !isMobile && view === 'reader' && open
  const searching = listScope === 'any'
  const asSent = !searching && !folderId && scope === 'outgoing'
  const activeFolder = !searching && folderId ? folders.data?.find((folder) => folder.id === folderId) : undefined
  const placeLabel = folderId ? folders.data?.find((folder) => folder.id === folderId)?.name ?? t('ledger.booksDesk.folders.folder') : scopeLabel(scope)
  const rail = !open && <BooksRail scope={searching || folderId ? null : scope} folderId={searching ? null : folderId}
    switcher={<Link to="?tab=books" className="flex min-h-11 items-center gap-2 rounded-md px-2 text-sm font-medium hover:bg-rail-2">
      <ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t('ledger.desk.backToInbox')}
    </Link>} onSelectScope={selectPlace} onSelectFolder={selectPlace} />

  return (
    <section ref={deskRef} dir={i18n.dir()} className="flex min-h-0 flex-1 flex-col bg-surface" aria-label={t('ledger.tabs.books')}>
      {/* Keep the list mounted while a book is open so Back restores search and scroll. */}
      <div
        hidden={open}
        className={cn('min-h-0 min-w-0 flex-1', open ? 'hidden' : 'flex', isMobile && 'flex-col')}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDropCapture={(event) => {
          // Don't let the browser open an external file over the desk.
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          event.stopPropagation()
          toast.error(t('ledger.booksDesk.folders.existingOnly'))
        }}
      >
        {isMobile ? (
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
            <Sheet open={folderDrawerOpen} onOpenChange={setFolderDrawerOpen}>
              <SheetTrigger asChild>
                <Button variant="outline" size="sm" className="min-h-11 min-w-0 max-w-full">
                  <Folder className="h-4 w-4 shrink-0" aria-hidden />
                  {t('ledger.booksDesk.folders.navigation')}
                  <span className="truncate border-s ps-2 text-muted-foreground"><bdi>{placeLabel}</bdi></span>
                </Button>
              </SheetTrigger>
              <SheetContent dir={i18n.dir()} className="w-[260px] bg-rail p-0 pt-10" aria-describedby={undefined}>
                <SheetTitle className="sr-only">{t('ledger.booksDesk.folders.navigation')}</SheetTitle>
                {rail}
              </SheetContent>
            </Sheet>
          </div>
        ) : rail}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border px-4 py-3 lg:px-6">
          <div className="flex w-full flex-wrap items-center gap-2">
            {!isMobile && !folderId && !searching && (
              <h2 className="me-2 flex items-center gap-2 text-base font-semibold">
                <ScopeIcon scope={scope} />{placeLabel}
              </h2>
            )}
            <div className="relative min-w-0 max-w-2xl flex-[1_1_14rem]">
              <label htmlFor="routing-search" className="sr-only">{t('ledger.booksDesk.searchLabel')}</label>
              <Search className="pointer-events-none absolute inset-y-0 start-2.5 my-auto h-4 w-4 text-muted-foreground" aria-hidden />
              <Input
                ref={searchRef}
                id="routing-search"
                type="search"
                value={search}
                onChange={(event) => { setSearch(event.target.value); if (!event.target.value.trim()) setBroader(false) }}
                onKeyDown={(event) => {
                  if (event.key !== 'Escape') return
                  // Esc clears first, then leaves the box; it never reaches page-level Esc handlers.
                  event.preventDefault()
                  event.stopPropagation()
                  if (search) { setSearch(''); setBroader(false) }
                  else event.currentTarget.blur()
                }}
                placeholder={t('ledger.booksDesk.search')}
                aria-keyshortcuts="Control+K"
                className="pe-16 ps-8 [&::-webkit-search-cancel-button]:appearance-none"
              />
              {search ? (
                <button
                  type="button"
                  onClick={() => { setSearch(''); setBroader(false); searchRef.current?.focus() }}
                  className="absolute inset-y-0 end-1 my-auto inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-label={t('ledger.booksDesk.clearSearch')}
                >
                  <X className="h-4 w-4" aria-hidden />
                </button>
              ) : (
                <span className="pointer-events-none absolute inset-y-0 end-2 my-auto hidden h-fit text-xs text-muted-foreground sm:inline-flex" aria-hidden><Kbd>Ctrl K</Kbd></span>
              )}
            </div>
            {/* Below xl the column header is hidden, so sorting lives here. */}
            <Select dir={i18n.dir()} value={sort} onValueChange={(value) => changeSort(value as BookSortKey)}>
              <SelectTrigger className="min-h-11 w-auto shrink-0 gap-2 max-md:flex-1 xl:hidden" aria-label={t('ledger.booksDesk.sortLabel')}>
                <ArrowDownUp className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.8} aria-hidden />
                <SelectValue>{t(sort === '-date' ? 'ledger.booksDesk.sortNewest' : sort === 'date' ? 'ledger.booksDesk.sortOldest' : SORT_LABEL[sort.replace('-', '') as SortColumn])}</SelectValue>
              </SelectTrigger>
              <SelectContent align="end">
                {MOBILE_SORTS.filter((value) => !asSent || value !== 'status').map((value) => <SelectItem key={value} value={value}>{t(value === '-date' ? 'ledger.booksDesk.sortNewest' : value === 'date' ? 'ledger.booksDesk.sortOldest' : SORT_LABEL[value.replace('-', '') as SortColumn])}</SelectItem>)}
              </SelectContent>
            </Select>
            <SelectMode selection={selection} />
            {!!search.trim() && <label className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={broader} onChange={e => { setBroader(e.target.checked); setOffset(0) }} />
              {t('ledger.desk.broader')}
            </label>}
            {/* The place rides router state, so finishing or discarding the book returns here. */}
            {canStartLedgerBook(has, user) && (
                <Link to={serviceHref(LEDGER_BOOK_SERVICE)} state={ledgerReturnState({ scope, folder: folderId, sort })} className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 shrink-0 max-md:flex-1')}>
                <FilePlus2 className="h-4 w-4" aria-hidden />{t('ledger.booksDesk.newBook')}
              </Link>
            )}
          </div>
        </div>
        {searching && !open && <RelatedSearch target="department" query={query} />}
        <SelectionBar kind="record" selection={selection} onChange={() => {
          void qc.invalidateQueries({ queryKey: ['books'] })
          void qc.invalidateQueries({ queryKey: ['notifications', 'counts'] })
        }} />
        <div className="min-h-0 flex-1 overflow-y-auto" aria-busy={list.isFetching}>
          {activeFolder && (
            <BookFolderHeader key={activeFolder.id} folder={activeFolder} onFind={() => searchRef.current?.focus()} />
          )}
          {searching && list.data && (
            <p role="status" className="border-b border-hairline px-4 py-2 text-xs text-muted-foreground lg:px-6">{t('ledger.booksDesk.results', { count: list.data.total })}</p>
          )}
          {list.isPending ? <DeskLoading /> : list.isError ? (
            <div role="alert" className="px-4 py-8 text-sm text-destructive lg:px-6"><p>{apiErrorMessage(list.error)}</p><Button variant="outline" className="mt-3" onClick={() => void list.refetch()}>{t('ledger.booksDesk.retry')}</Button></div>
          ) : rows.length === 0 ? (
            <div className="max-w-prose px-4 py-10 text-sm lg:px-6">
              <h2 className="text-base font-semibold">{t(query ? 'ledger.booksDesk.noMatches' : folderId ? 'ledger.booksDesk.emptyFolder' : `ledger.booksDesk.empty.${scope}`)}</h2>
              <p className="mt-2 text-muted-foreground">{t(query ? 'ledger.booksDesk.searchHint' : folderId ? 'ledger.booksDesk.emptyFolderHint' : `ledger.booksDesk.emptyHint.${scope}`)}</p>
              {query && <Button variant="outline" className="mt-4" onClick={() => setSearch('')}>{t('ledger.booksDesk.clearSearch')}</Button>}
            </div>
          ) : (
            <>
              <div className={cn('sticky top-0 z-10 hidden gap-x-3 border-b border-hairline bg-surface-tinted px-6 py-2 text-xs font-medium text-muted-foreground xl:grid', DESK_GRID)}>
                {sortHeader('purpose')}
                {sortHeader('ref')}
                <span className="flex flex-wrap items-center gap-x-3">{sortHeader('subject')}{sortHeader('confidentiality')}</span>
                <span>{t(asSent ? 'ledger.booksDesk.columns.createdBy' : 'ledger.booksDesk.from')}</span>
                <span>{t('ledger.booksDesk.to')}</span>
                <span>{t('ledger.booksDesk.signer')}</span>
                {asSent ? <span>{t('ledger.booksDesk.columns.state')}</span> : sortHeader('status')}
                {sortHeader('date')}
              </div>
              <ul className="divide-y divide-hairline" aria-label={searching ? t('ledger.booksDesk.searchLabel') : placeLabel}>
                {rows.map((book) => (
                  <li key={book.id} className={selection.active ? 'grid grid-cols-[auto_minmax(0,1fr)]' : undefined}>
                    <SelectRow selection={selection} id={book.id} label={book.ref_number} />
                    <BookRow book={book} asSent={asSent} showScope={searching} inFolder={listScope === 'folder'} current={book.id === lastOpenedId} draggable={!isMobile && !selection.active} onOpen={() => selection.active ? selection.toggle(book.id) : bookPage.open(String(book.id))} />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
        {(offset > 0 || (list.data?.total ?? 0) > PAGE_SIZE) && (
          <div className="flex shrink-0 justify-between gap-2 border-t border-hairline px-4 py-3 lg:px-6">
            <Button variant="outline" size="sm" disabled={offset === 0 || list.isFetching} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>{t('ledger.booksDesk.previous')}</Button>
            <Button variant="outline" size="sm" disabled={offset + PAGE_SIZE >= (list.data?.total ?? 0) || list.isFetching} onClick={() => setOffset(offset + PAGE_SIZE)}>{t('ledger.booksDesk.next')}</Button>
          </div>
        )}
        </div>
      </div>
      {open && (
        detail.data ? (
          <BookDossier
            key={detail.data.id}
            book={detail.data}
            loading={detail.isPlaceholderData}
            reader={reader}
            isMobile={isMobile}
            onBack={bookPage.close}
            onToggleReader={() => setView(reader ? null : 'reader')}
            onInboxUpdated={updateInbox}
          />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex shrink-0 items-center border-b border-border bg-surface-raised px-3 py-2 lg:px-4">
              <Button variant="ghost" size="sm" onClick={bookPage.close}><ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />{t('ledger.booksDesk.backToList')}</Button>
            </div>
            {detail.isError
              ? <div role="alert" className="px-4 py-8 text-destructive lg:px-6"><p>{apiErrorMessage(detail.error)}</p><Button variant="outline" className="mt-3" onClick={() => void detail.refetch()}>{t('ledger.booksDesk.retry')}</Button></div>
              : <DeskLoading />}
          </div>
        )
      )}
    </section>
  )
}

/**
 * One book on the desk: enough to decide before opening it. From lg it is a
 * table row under the column header; below lg it stacks: purpose, then
 * subject + note, then a labelled meta line, with date and status at the end.
 */
function BookRow({ book, asSent, showScope, inFolder, current, draggable, onOpen }: {
  book: BookRead
  /** Outgoing tab: show my send even when I also received this book. */
  asSent: boolean
  showScope: boolean
  inFolder: boolean
  current: boolean
  /** Desktop: drag the row onto a rail folder to file it. */
  draggable: boolean
  onOpen: () => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const me = useAuth().user?.id
  const name = (en: string | null | undefined, ar: string | null | undefined): string => pickEmployeeName({ name_en: en ?? '', name_ar: ar }, i18n.language)
  const title = (en?: string | null, ar?: string | null): string | null => (i18n.language.startsWith('ar') ? ar || en : en || ar) || null
  const inbox = asSent ? null : book.my_inbox
  const place = scopeOf(book)
  const recipients = book.recipients ?? []
  // Received: everyone it went to. Sent: the rows I sent (other forwards are not my send).
  const mine = inbox ? [] : recipients.filter((row) => row.sent_by_user_id === me)
  const toRows: BookRecipientRead[] = inbox ? recipients : mine
  const purpose: SendPurpose | undefined = inbox?.purpose ?? mine[0]?.purpose
  const note = inbox ? inbox.note : mine.find((row) => row.note)?.note
  const sentAt = inbox?.sent_at ?? mine.at(-1)?.created_at ?? book.created_at
  const toNames = toRows.map((row) => name(row.user_name, row.user_name_ar))
  const toTitles = toRows.map((row) => title(row.user_title, row.user_title_ar))
  const listSep = i18n.language.startsWith('ar') ? '، ' : ', '
  const papers = paperCountOf(book, { isScopedRole: false })
  const category = book.category ? (i18n.language.startsWith('ar') ? book.category.name_ar : book.category.name_en) || book.category.name_en : null
  const signer = book.signer_name || book.signer_name_ar ? name(book.signer_name, book.signer_name_ar) : null
  const opened = mine.filter((row) => row.read_at).length
  const done = mine.filter((row) => row.done_at).length
  // xl: every cell pins to its header column on row 1 (the meta wrapper dissolves via xl:contents).
  const cell = 'xl:row-start-1 xl:text-sm'
  return (
    <button
      type="button"
      data-book-id={book.id}
      aria-current={current ? 'true' : undefined}
      draggable={draggable}
      onDragStart={draggable ? (event) => startBookDrag(event, book.id, book.ref_number, book.subject || t('ledger.booksDesk.untitled'), i18n.dir()) : undefined}
      onClick={onOpen}
      className={cn(
        'grid w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 py-3 text-start text-sm transition-colors hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring lg:px-6',
        DESK_GRID,
        current && 'bg-primary-soft hover:bg-primary-soft',
      )}
    >
      <span className="col-start-1 row-start-1 flex flex-col items-start gap-1 empty:hidden xl:col-start-1 xl:empty:block">
        {purpose && <PurposeMark purpose={purpose} />}
        {showScope && <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><ScopeIcon scope={place} className="h-3.5 w-3.5" />{t(`ledger.booksDesk.${place}`)}</span>}
      </span>
      <span className="col-start-1 row-start-2 min-w-0 xl:col-start-3 xl:row-start-1">
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span dir="auto" className={cn('min-w-0 break-words', inbox && !inbox.read_at ? 'font-semibold' : 'font-medium')}>{book.subject || t('ledger.booksDesk.untitled')}</span>
          {papers > 1 && <PaperCount count={papers} />}
          {book.priority === 'High' && (
            <span className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-warning">
              <Flag className="h-3.5 w-3.5 rtl:-scale-x-100" strokeWidth={1.8} aria-hidden />{t('ledger.booksDesk.urgent')}
            </span>
          )}
        </span>
        <span className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          {category && <bdi className="min-w-0 truncate">{category}</bdi>}
          <ConfidentialityMark level={book.confidentiality} />
        </span>
        {inFolder && (book.filed_by_name || book.filed_by_name_ar || book.filed_at) && (
          <span className="mt-1 block text-xs text-muted-foreground">
            {t('ledger.booksDesk.folders.filedBy', { name: bidi(name(book.filed_by_name, book.filed_by_name_ar) || t('ledger.booksDesk.folders.unknownPerson')) })}
            {book.filed_at && <> · <BookDate value={book.filed_at} /></>}
          </span>
        )}
        {note && (
          <span className="mt-1 flex min-w-0 items-start gap-1.5 text-muted-foreground">
            <MessageSquareText className="mt-0.5 h-3.5 w-3.5 shrink-0 rtl:-scale-x-100" strokeWidth={1.8} aria-hidden />
            <span className="sr-only">{t('ledger.booksDesk.noteShort')}: </span>
            <bdi className="line-clamp-2 min-w-0 break-words">{note}</bdi>
          </span>
        )}
      </span>
      <span className="col-start-1 row-start-3 mt-0.5 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground xl:contents">
        <span title={book.ref_number} className="min-w-0 truncate xl:col-start-2 xl:row-start-1 xl:text-xs">
          <span className="sr-only">{t('ledger.booksDesk.columns.ref')}: </span><bdi dir="ltr" className="font-mono tabular-nums">{book.ref_number}</bdi>
        </span>
        {inbox
          ? <Person label={t('ledger.booksDesk.from')} name={name(inbox.sent_by_name, inbox.sent_by_name_ar)} title={title(inbox.sent_by_title, inbox.sent_by_title_ar)} className={cn(cell, 'xl:col-start-4')} />
          : <Person label={t('ledger.booksDesk.columns.createdBy')} name={name(book.created_by_name, book.created_by_name_ar)} title={title(book.created_by_title, book.created_by_title_ar)} className={cn(cell, 'xl:col-start-4')} />}
        {toNames.length > 0 && (
          <Person label={t('ledger.booksDesk.to')} name={toNames[0]} title={toTitles[0]} tooltip={toNames.map((value, index) => toTitles[index] ? `${toTitles[index]} (${value})` : value).join(listSep)} className={cn(cell, 'xl:col-start-5')}
            extra={toNames.length > 1 && <>{' '}<bdi dir="ltr" className="text-xs text-muted-foreground">{t('ledger.booksDesk.moreNames', { count: toNames.length - 1 })}</bdi></>} />
        )}
        {signer && <Person label={t('ledger.booksDesk.signer')} name={signer} title={title(book.signer_title, book.signer_title_ar)} className={cn(cell, 'xl:col-start-6')} />}
      </span>
      <span className={cn('col-start-2 row-start-2 flex justify-end text-xs text-muted-foreground xl:col-start-7 xl:justify-start', cell)}>
        {inbox ? <InboxState inbox={inbox} /> : mine.length > 0 && (
          <span className="inline-flex items-center gap-3 font-mono tabular-nums">
            <span className="inline-flex items-center gap-1" title={t('ledger.booksDesk.openedOf', { count: opened, total: mine.length })}>
              <Eye className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden /><bdi dir="ltr" aria-hidden>{opened}/{mine.length}</bdi>
              <span className="sr-only">{t('ledger.booksDesk.openedOf', { count: opened, total: mine.length })}</span>
            </span>
            <span className={cn('inline-flex items-center gap-1', done === mine.length && 'text-success')} title={t('ledger.booksDesk.doneOf', { count: done, total: mine.length })}>
              <CheckCheck className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden /><bdi dir="ltr" aria-hidden>{done}/{mine.length}</bdi>
              <span className="sr-only">{t('ledger.booksDesk.doneOf', { count: done, total: mine.length })}</span>
            </span>
          </span>
        )}
      </span>
      <span className="col-start-2 row-start-1 text-end text-xs text-muted-foreground xl:col-start-8 xl:row-start-1">
        <span className="sr-only">{t(inbox || mine.length ? 'ledger.booksDesk.sent' : 'ledger.booksDesk.created')}: </span><BookDate value={sentAt} />
      </span>
    </button>
  )
}

/** Carry the book id and show a compact chip under the pointer, not the whole wide row. */
function startBookDrag(event: DragEvent<HTMLElement>, id: number, ref: string, subject: string, dir: 'ltr' | 'rtl'): void {
  event.dataTransfer.setData(BOOK_DRAG_TYPE, String(id))
  event.dataTransfer.effectAllowed = 'copy'
  const chip = document.createElement('div')
  chip.dir = dir
  chip.className = 'fixed -top-96 start-0 flex max-w-72 items-center gap-2 rounded-md border border-border bg-surface-raised px-3 py-2 text-sm text-foreground shadow-lg'
  const refLabel = document.createElement('bdi')
  refLabel.dir = 'ltr'
  refLabel.className = 'shrink-0 font-mono text-xs text-muted-foreground'
  refLabel.textContent = ref
  const subjectLabel = document.createElement('span')
  subjectLabel.dir = 'auto'
  subjectLabel.className = 'min-w-0 truncate'
  subjectLabel.textContent = subject
  chip.append(refLabel, subjectLabel)
  document.body.append(chip)
  // Hold the chip by its start edge, so in Arabic the pointer sits on its right.
  event.dataTransfer.setDragImage(chip, dir === 'rtl' ? chip.offsetWidth - 14 : 14, 14)
  requestAnimationFrame(() => chip.remove())
}

function BookFolderMenu({ bookId, disabled }: { bookId: number; disabled: boolean }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const { folders, filing } = useBookFolderFiling(bookId, open && !disabled)
  return (
    <DropdownMenu open={open} onOpenChange={setOpen} dir={i18n.dir()}>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm" disabled={disabled}><FolderPlus className="h-4 w-4" aria-hidden />{t('ledger.booksDesk.folders.file')}</Button></DropdownMenuTrigger>
      <DropdownMenuContent className="max-h-80 max-w-xs overflow-y-auto" align="start">
        <p className="border-b border-hairline px-2.5 py-2 text-xs leading-relaxed text-muted-foreground">
          {t('ledger.booksDesk.folders.filingHint')}
        </p>
        {folders.isPending ? <DropdownMenuItem disabled>{t('common.loading')}</DropdownMenuItem> : folders.isError ? (
          <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void folders.refetch() }}>{t('ledger.booksDesk.folders.loadError')} {t('ledger.booksDesk.retry')}</DropdownMenuItem>
        ) : !folders.data?.length ? <DropdownMenuItem disabled>{t('ledger.booksDesk.folders.createFirst')}</DropdownMenuItem> : (
          [false, true].map((team) => {
            const group = folders.data.filter((folder) => folder.team === team)
            return group.length > 0 && <div key={String(team)}>
              <p className="px-2.5 py-2 text-xs font-medium text-muted-foreground">{t(team ? 'ledger.booksDesk.folders.team' : 'ledger.booksDesk.folders.personal')}</p>
              {group.map((folder) => (
                <CheckboxItem key={folder.id} checked={!!folder.has_book} disabled={filing.isPending} onSelect={(event) => event.preventDefault()} onCheckedChange={() => filing.mutate({ id: folder.id, hasBook: !!folder.has_book })}
                  className="relative flex cursor-pointer items-center gap-2 rounded-lg py-2 pe-3 ps-8 text-sm outline-none focus:bg-surface-tinted data-[disabled]:pointer-events-none data-[disabled]:opacity-50">
                  <ItemIndicator className="absolute start-2"><Check className="h-4 w-4" aria-hidden /></ItemIndicator>
                  <bdi className="break-words">{folder.name}</bdi>
                </CheckboxItem>
              ))}
            </div>
          })
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function BookDossier({ book, loading, reader, isMobile, onBack, onToggleReader, onInboxUpdated }: {
  book: BookRead
  loading: boolean
  reader: boolean
  isMobile: boolean
  onBack: () => void
  onToggleReader: () => void
  onInboxUpdated: (id: number, inbox: BookInboxRead) => void
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [sendOpen, setSendOpen] = useState(false)
  const messages = useUrlOverlay('post')
  const qc = useQueryClient()
  const restored = usePassiveRestore()
  // One automatic attempt per keyed dossier, even in StrictMode. A failed
  // receipt is retried explicitly, never by passive refetches or tab restores.
  const attempted = useRef(restored)
  const { mutate: recordOpen, isError: openFailed } = useMutation({
    mutationFn: () => postApi.source(book.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['book-post', 'list'] })
      void qc.invalidateQueries({ queryKey: ['books', 'routing'] })
      void qc.invalidateQueries({ queryKey: inboxSummaryKey })
      void qc.invalidateQueries({ queryKey: ['notifications', 'counts'] })
      if (!book.my_inbox?.read_at) {
        void qc.invalidateQueries({ queryKey: ['books', 'detail', book.id, null] })
      }
    },
  })
  useEffect(() => {
    if (loading || !book.my_inbox || attempted.current) return
    attempted.current = true
    recordOpen()
  }, [book.my_inbox, loading, recordOpen])
  const [pickedPaper, setPickedPaper] = useState<PaperKey | null>(null)
  const papers = useMemo(() => papersOf(book, { isScopedRole: false }), [book])
  const selectedPaper = pickedPaper && papers.some((paper) => paperKey(paper) === pickedPaper)
    ? pickedPaper : defaultPaperKey(book, papers)
  const inboxActions = useInboxActions(loading ? null : book, onInboxUpdated)
  const reply = useReplyActions(loading ? null : book)
  const inbox = book.my_inbox
  const facts: { label: string; value: ReactNode }[] = inbox ? [
    { label: t('ledger.booksDesk.from'), value: <bdi>{pickEmployeeName({ name_en: inbox.sent_by_name ?? '', name_ar: inbox.sent_by_name_ar }, i18n.language)}</bdi> },
    { label: t('ledger.booksDesk.sent'), value: <BookDate value={inbox.sent_at} /> },
    { label: t('ledger.booksDesk.opened'), value: inbox.read_at ? <BookDate value={inbox.read_at} /> : t('books.send.notOpened') },
    { label: t('ledger.booksDesk.doneOn'), value: inbox.done_at ? <BookDate value={inbox.done_at} /> : t('ledger.booksDesk.notDone') },
  ] : [
    { label: t('ledger.booksDesk.columns.createdBy'), value: <bdi>{pickEmployeeName({ name_en: book.created_by_name ?? '', name_ar: book.created_by_name_ar }, i18n.language)}</bdi> },
    { label: t('ledger.booksDesk.created'), value: <BookDate value={book.created_at} /> },
  ]
  facts.push({ label: t('ledger.booksDesk.columns.papers'), value: <bdi dir="ltr" className="font-mono tabular-nums">{papers.length}</bdi> })
  const titleId = `book-title-${book.id}`
  return (
    <article aria-labelledby={titleId} className={cn('flex min-h-0 min-w-0 flex-1 flex-col', isMobile && 'overflow-y-auto')}>
      <div className={cn('flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface-raised px-3 py-2 lg:px-4', isMobile && 'sticky top-0 z-10')}>
        <Button variant="ghost" size="sm" className="shrink-0" onClick={onBack}><ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />{t('ledger.booksDesk.backToList')}</Button>
        <span aria-hidden className="mx-1 hidden h-5 w-px shrink-0 bg-border sm:block" />
        {inboxActions.map((action) => <Button key={action.key} className="shrink-0" variant={action.key === 'done' ? 'default' : 'outline'} size="sm" disabled={action.pending} aria-busy={action.pending} onClick={action.onSelect}>{action.icon}{action.label}</Button>)}
        {book.can_send && <Button className="shrink-0" variant="outline" size="sm" disabled={loading} onClick={() => setSendOpen(true)}><Send className="h-4 w-4 rtl:-scale-x-100" aria-hidden />{t('ledger.booksDesk.forward')}</Button>}
        {reply.actions.map((action) => <Button key={action.key} className="shrink-0" variant="outline" size="sm" onClick={action.onSelect}>{action.icon}{action.label}</Button>)}
        {book.access_scope === 'full' && <Button variant="outline" size="sm" disabled={loading} onClick={() => messages.open(`book:${book.id}`, { box: 'inbox', book: null, view: null })}><PenLine className="size-4" aria-hidden />{t('ledger.post.writeWithBook')}</Button>}
        <BookFolderMenu bookId={book.id} disabled={loading} />
        <div className="ms-auto flex shrink-0 items-center gap-1 ps-2">
          {!isMobile && <Button variant="ghost" size="sm" onClick={onToggleReader}>{reader ? <Minimize2 className="h-4 w-4" aria-hidden /> : <Maximize2 className="h-4 w-4" aria-hidden />}{t(reader ? 'ledger.booksDesk.collapse' : 'ledger.booksDesk.expand')}</Button>}
          <Link to={`/books/${book.id}`} className={buttonVariants({ variant: 'ghost', size: 'sm' })}><BookText className="h-4 w-4" aria-hidden />{t('ledger.booksDesk.openInRecords')}</Link>
        </div>
      </div>
      {openFailed && inbox && <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-2 text-sm lg:px-6">
        <span>{t('ledger.booksDesk.openFailed')}</span>
        <Button variant="outline" size="sm" onClick={() => recordOpen()}>{t('ledger.booksDesk.retry')}</Button>
      </div>}
      <header className="shrink-0 border-b border-hairline px-4 py-4 lg:px-6">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">
          {inbox && <PurposeMark purpose={inbox.purpose} />}
          <bdi dir="ltr" className="font-mono text-xs tabular-nums text-muted-foreground">{book.ref_number}</bdi>
          <ConfidentialityMark level={book.confidentiality} />
        </div>
        <h2 id={titleId} className="mt-2 max-w-[75ch] break-words text-xl font-semibold leading-snug tracking-tight"><bdi>{book.subject || t('ledger.booksDesk.untitled')}</bdi></h2>
      </header>
      <div className={cn('flex min-w-0', isMobile ? 'shrink-0 flex-col' : 'min-h-0 flex-1')}>
        <div className={cn('flex min-w-0 flex-col', isMobile ? 'h-[65dvh] min-h-[24rem] shrink-0' : 'min-h-0 flex-1')}>
          {loading ? <DeskLoading /> : papers.length === 0 ? (
            <DocumentState kind="empty" title={t('ledger.booksDesk.noDocument')} body={t('ledger.booksDesk.noDocumentHint')} />
          ) : <Suspense fallback={<DeskLoading />}><RecordPaperViewer papers={papers} selectedKey={selectedPaper} onSelectKey={setPickedPaper} mode="pane" initialFit="width" compact /></Suspense>}
        </div>
        {!reader && (
          <aside className={cn('shrink-0 border-hairline px-4 py-5 lg:px-6', isMobile ? 'border-t' : 'min-h-0 w-80 overflow-y-auto border-s xl:w-96')} aria-label={t('ledger.booksDesk.details')}>
            {inbox?.note && (
              <section className="mb-6">
                <h3 className="text-xs font-medium text-muted-foreground">{t('ledger.booksDesk.note')}</h3>
                <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed"><bdi>{inbox.note}</bdi></p>
              </section>
            )}
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3 text-sm">
              {facts.map(({ label, value }) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 break-words font-medium">{value}</dd></div>)}
            </dl>
            {!loading && <div className="mt-6 space-y-6"><RecordRecipientsPanel bookId={book.id} bookRef={book.ref_number} /><RecordThreadSection book={book} /></div>}
          </aside>
        )}
      </div>
      {book.can_send && <SendRecordDialog book={book} open={sendOpen} onOpenChange={setSendOpen} />}
      {reply.dialog}
    </article>
  )
}
