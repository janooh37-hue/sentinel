import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Archive, ArrowLeft, BookOpen, CalendarRange, CheckCheck, ChevronLeft, ChevronRight, ClipboardCheck, FilePenLine, FolderOpen, History, Inbox, MailOpen, Maximize2, MessagesSquare, Minimize2, Paperclip, PenLine, Search, Send, Users, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { inboxSummaryKey } from '@/pages/books/useInboxCount'
import { useCapabilities } from '@/lib/useCapabilities'
import { readCreatedRecord } from '../booksLedgerReturn'
import { RelatedSearch } from '../RelatedSearch'
import { usePassiveRestore } from '../usePassiveRestore'
import { useDirectUnread } from '../chat/useDirectUnread'
import { useLedgerTabs } from '../useLedgerTabs'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { api, ApiError, apiErrorMessage, request } from '@/lib/api'
import type { components } from '@/lib/api.types'
import { useAuth } from '@/lib/authContext'
import { pickEmployeeName } from '@/lib/employeeName'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { useUrlOverlay } from '@/lib/urlState'
import { cn } from '@/lib/utils'
import { SelectMode, SelectRow, SelectionBar } from '../DeskSelection'
import { useDeskSelection } from '../useDeskSelection'
import { FolderActions } from '../folders/FolderActions'
import { PostFolders } from '../folders/PostFolders'
import { POST_DRAG_TYPE } from '../folders/folderApi'
import { departmentLabel, useLedgerDirectory, type LedgerDirectory } from '../org/directory'
import { WorkActions } from '../tasks/WorkActions'
import { postApi, type PostDetail, type PostPerson, type PostRow } from './postApi'

const Compose = lazy(() => import('./PostCompose').then(m => ({ default: m.PostCompose })))
const Reader = lazy(() => import('./PostReader').then(m => ({ default: m.PostReader })))
const boxes = { inbox: Inbox, direct: MessagesSquare, review: ClipboardCheck, sent: Send, drafts: FilePenLine, done: CheckCheck, archived: Archive, team: Users, previous: History }
const DirectDesk = lazy(() => import('../chat/DirectDesk').then(m => ({ default: m.DirectDesk })))
type Place = keyof typeof boxes
type Box = Exclude<Place, 'direct'>
const places = Object.keys(boxes) as Place[]
const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', day: '2-digit', month: '2-digit', year: 'numeric' })
const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit' })
const prefix = 'ledger.post.'
const desk = 'ledger.desk.'
const pageSize = 40
const departmentOption = 'min-h-11 text-rail-text [overflow-wrap:anywhere] data-[state=checked]:font-semibold data-[state=checked]:text-white focus:bg-rail-3 focus:text-white [&_svg]:text-white'

function Loading() {
  return <div aria-busy="true" className="space-y-5 p-6"><Skeleton className="h-5 w-1/3" /><Skeleton className="h-5 w-3/4" /><Skeleton className="h-5 w-1/2" /></div>
}

function Envelope({ row, directory, own, selected, onOpen }: { row: PostRow; directory?: LedgerDirectory; own: boolean; selected: boolean; onOpen: () => void }) {
  const { t, i18n } = useTranslation()
  const name = (who: PostPerson) => pickEmployeeName({ name_en: who.name, name_ar: who.name_ar }, i18n.language)
  const unread = !own && !row.read_at && !row.revoked
  const addressed = own ? row.recipients.map(name).join(i18n.dir() === 'rtl' ? '، ' : ', ') : name(row.sender)
  const origin = row.department && departmentLabel(directory, row.department, i18n.language)
  const instant = new Date(row.updated_at)
  const flag = row.revoked ? 'recalled' : row.done_at ? 'done' : row.state
  return <button type="button" data-post={row.id} aria-current={selected ? 'true' : undefined} onClick={onOpen}
    draggable={!!row.ref && !row.revoked} onDragStart={e => { e.dataTransfer.setData(POST_DRAG_TYPE, String(row.id)); e.dataTransfer.effectAllowed = 'copy' }}
    className={cn('grid min-w-0 flex-1 cursor-pointer grid-cols-[0.5rem_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-s-[3px] px-3 py-3 text-start text-sm hover:bg-surface-tinted focus-visible:-outline-offset-2',
      selected ? 'border-primary bg-primary/[0.08]' : 'border-transparent', unread && 'font-semibold')}>
    <span>{unread && <span className="block size-1.5 rounded-full bg-primary"><span className="sr-only">{t(prefix + 'unread')}</span></span>}</span>
    <span className="truncate font-semibold">{own && <span className="font-normal text-muted-foreground">{t(prefix + 'to')} </span>}<bdi>{addressed || origin || t(prefix + 'noRecipient')}</bdi></span>
    <time dateTime={row.updated_at} dir="ltr" title={`${date.format(instant)} ${time.format(instant)}`} className="text-end text-xs font-normal tabular-nums text-muted-foreground">
      {date.format(instant) === date.format() ? time.format(instant) : date.format(instant)}
    </time>
    <bdi className="col-span-2 col-start-2 truncate">{row.subject || t(prefix + 'untitled')}</bdi>
    <span className="col-span-2 col-start-2 flex min-w-0 items-center gap-2 text-xs font-normal text-muted-foreground">
      {row.priority === 'high' && <span className="font-semibold text-destructive-text">{t(desk + 'high')}</span>}
      {flag && flag !== 'released' && <span className="truncate font-medium text-primary">{t(desk + 'state.' + flag)}</span>}
      {row.ref && <bdi dir="ltr" className="shrink-0 font-mono">{row.ref}</bdi>}
      {origin && <bdi className="truncate">{origin}</bdi>}
      {row.has_files && <Paperclip className="ms-auto size-3.5 shrink-0" aria-label={t(prefix + 'attached')} />}
    </span>
  </button>
}

function PostPage({ value, close, show, initial, expand, expanded, department, canFile }: {
  value: string; close: () => void; show: (value: string, sent?: PostDetail) => void; initial?: PostDetail
  expand: () => void; expanded: boolean; department: string | null; canFile: boolean
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { user } = useAuth()
  const [mode, rawId] = value.includes(':') ? value.split(':') : ['read', value]
  const id = Number(rawId)
  const { has } = useCapabilities()
  const created = readCreatedRecord(useLocation().state, has, user, id)
  const link = mode === 'book'
  const writing = mode === 'reply' || mode === 'reply_all' || mode === 'forward'
  const valid = Number.isSafeInteger(id) && id > 0 && (link || writing || mode === 'read')
  const book = useQuery({ queryKey: ['book-post', 'link', user?.id, id], queryFn: () => api.getBook(id, undefined, { markRead: false }), enabled: link && valid, retry: false })
  const refresh = useCallback(() => {
    void qc.invalidateQueries({ queryKey: ['book-post', 'list'] })
    void qc.invalidateQueries({ queryKey: ['book-post', 'folders'] })
    void qc.invalidateQueries({ queryKey: ['books', 'routing'] })
    void qc.invalidateQueries({ queryKey: inboxSummaryKey })
    void qc.invalidateQueries({ queryKey: ['notifications', 'counts'] })
  }, [qc])
  // Distinguish an intentional opening from a draft, a send handoff or a passive refresh.
  const restored = usePassiveRestore()
  const opened = useRef(!!initial || restored)
  const current = useQuery({
    queryKey: ['book-post', 'message', user?.id, value], enabled: !link && valid,
    initialData: initial, refetchOnMount: !initial, gcTime: 0, retry: false,
    refetchInterval: query => !writing && query.state.data?.ref && !query.state.error ? 30000 : false,
    queryFn: async () => {
      if (writing || created || opened.current) return postApi.detail(id)
      const result = await postApi.open(id)
      opened.current = true
      if (result.ref) refresh()
      return result
    },
  })
  const draft = current.data && !current.data.ref ? current.data : null
  const parent = useQuery({ queryKey: ['book-post', 'source', user?.id, draft?.parent_id], queryFn: () => postApi.detail(draft!.parent_id!), enabled: !!draft?.parent_id, retry: false })
  // Never replay a completed handoff into a changed draft or another account.
  const attach = !!created && draft?.revision === created.revision && draft.sender.id === user?.id
  const record = useQuery({
    queryKey: ['book-post', 'created', user?.id, id, created?.id],
    enabled: attach, gcTime: 0, retry: false,
    queryFn: () => api.getBook(created!.id, undefined, { markRead: false }),
  })
  const createdBook = attach && record.data?.access_scope === 'full' && record.data.deleted_at === null ? record.data : null
  // Keep the editor mounted on transient refresh failures, never on a denial.
  const primary = link ? book : current
  const secondary = draft?.parent_id ? parent : null
  const denied = (error: unknown) => error instanceof ApiError && [401, 403, 404, 410].includes(error.status)
  const refused = denied(primary.error) ? primary : denied(secondary?.error) ? secondary : null
  const denial = refused?.error
  useEffect(() => {
    // A subsequent network failure must not reveal a previously denied payload.
    if (denial) qc.removeQueries({ queryKey: ['book-post'], predicate: query => query.state.error === denial })
  }, [denial, qc])
  const failure = refused ?? (primary.error && !primary.data ? primary : secondary?.error && !secondary.data ? secondary : null)
  const stale = primary.error ? primary : secondary?.error ? secondary : null
  if (failure || (value !== 'new' && !valid) || (link && book.data && book.data.access_scope !== 'full')) return <div className="space-y-4 p-6">
    <Button variant="ghost" onClick={close}><ArrowLeft className="size-4 rtl:rotate-180" aria-hidden />{t(prefix + 'back')}</Button>
    <p role="alert">{failure ? apiErrorMessage(failure.error) : t(prefix + 'missing')}</p>
    {failure && <Button variant="outline" disabled={failure.isFetching} onClick={() => void failure.refetch()}>{t('ledger.booksDesk.retry')}</Button>}
  </div>
  if ((value !== 'new' && (link ? !book.data : !current.data)) || (draft?.parent_id && parent.isPending) || (attach && record.isPending)) return <Loading />
  function changed() { refresh(); void current.refetch() }
  const Expand = expanded ? Minimize2 : Maximize2
  return <Suspense fallback={<Loading />}>
    {stale && <div role="alert" className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-4 py-2 text-sm">
      {t(prefix + 'refreshFailed')}
      <Button variant="outline" className="min-h-11" disabled={stale.isFetching} onClick={() => void stale.refetch()}>{t('ledger.booksDesk.retry')}</Button>
    </div>}
    {current.data?.ref && !writing ? <Reader post={current.data} onClose={close} canSend onCompose={kind => show(`${kind}:${id}`)} onChange={changed}
      toolbar={<>
        <Button variant="ghost" className="hidden size-11 xl:inline-flex" aria-label={t(desk + (expanded ? 'collapse' : 'expand'))} onClick={expand}><Expand aria-hidden className="size-4" /></Button>
        {canFile && !current.data.revoked && <FolderActions kind="post" ids={[id]} onChange={refresh} />}
        {current.data.state === 'released' && !current.data.previous && <WorkActions postId={id} onChange={changed} />}
      </>} /> : <Compose draft={draft} source={writing ? (current.data ?? null) : (parent.data ?? null)} kind={draft?.kind ?? (writing ? mode : 'new')}
      linkMissed={!!created && !!draft && !createdBook && !draft.links.some(item => item.book_id === created.id)}
      book={book.data ?? createdBook} department={department} onClose={() => { refresh(); close() }} onSaved={refresh}
      onSent={sent => { refresh(); show(String(sent.id), sent) }} />}
  </Suspense>
}

export function PostDesk({ direct, settings }: {
  direct: boolean
  settings: ReactNode
}) {
  const switcher = useLedgerTabs()
  const directUnread = useDirectUnread()
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const directory = useLedgerDirectory()
  const [params, setParams] = useSearchParams()
  const page = useUrlOverlay('post')
  const mine = directory.data?.mine ?? []
  // Belonging to a department lets a person write for it; only these share its inbox.
  const shared = directory.data?.inbox ?? []
  const personal = mine.length > 0 && shared.length === 0
  const box = places.find((key): key is Box => key !== 'direct' && !(personal && key === 'team') && key === params.get('box')) ?? 'inbox'
  const requested = params.get('department')
  // A missing filter follows current membership. An explicit empty filter is All.
  const department = requested === '' ? null : requested && shared.includes(requested) ? requested : shared[0] ?? null
  const folder = Number(params.get('filing')) || null
  const initial = (useLocation().state as { ledgerFind?: string } | null)?.ledgerFind ?? ''
  const [search, setSearch] = useState(initial)
  const [q, setQ] = useState(initial)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [dates, setDates] = useState(false)
  const [offset, setOffset] = useState(0)
  const [all, setAll] = useState(!!initial)
  const [previousArchive, setPreviousArchive] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [drawer, setDrawer] = useState(false)
  const [sent, setSent] = useState<PostDetail>()
  const searchRef = useRef<HTMLInputElement>(null)
  const last = useRef<number | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const composing = !!page.value && (!/^\d+$/.test(page.value) || box === 'drafts' && sent?.id !== Number(page.value))
  const full = !!page.value && (composing || expanded)
  useEffect(() => {
    const timer = window.setTimeout(() => { setQ(search.trim()); setOffset(0); if (!search.trim()) setAll(false) }, 250)
    return () => window.clearTimeout(timer)
  }, [search])
  useShortcutAction('focusSearch', useCallback(() => {
    if (full || !searchRef.current?.getClientRects().length) return false
    searchRef.current.focus()
    return true
  }, [full]))
  const searching = !!(q || start || end)
  const wide = all && !!q
  const scope = !wide && !folder && box === 'previous' && previousArchive ? 'archived'
    : wide || folder || ['review','previous','archived','team'].includes(box) ? 'all' : box
  const filters = new URLSearchParams({ scope, offset: String(offset) })
  // The Direct rail needs the Inbox unread total, not a full page of mail.
  if (direct) filters.set('limit', '1')
  if (!wide) {
    filters.set('workspace', ['previous','review','team','archived'].includes(box) ? box : 'department')
    if (department && box !== 'previous' && box !== 'review') filters.set('department', department)
    if (folder) filters.set('folder_id', String(folder))
  }
  if (q) filters.set('q', q)
  if (start) filters.set('start', start)
  if (end) filters.set('end', end)
  const key = filters.toString()
  const selection = useDeskSelection(key)
  const query = useQuery({
    queryKey: ['book-post','list',user?.id,key], enabled: !full && !directory.isPending,
    queryFn: ({ signal }) => request<components['schemas']['PostList']>('GET', `/book-post?${key}`, undefined, signal),
    staleTime: 10000, retry: false,
  })
  useEffect(() => {
    if (!page.value && last.current && query.data) {
      const row = list.current?.querySelector<HTMLElement>(`[data-post="${last.current}"]`)
      ;(row ?? searchRef.current)?.focus({ preventScroll: true })
      last.current = null
    }
  }, [page.value, query.data])
  function clear() { setSearch(''); setQ(''); setStart(''); setEnd(''); setOffset(0); setAll(false) }
  function choose(next: Box, filing: number | null = null, origin: string | null = department) {
    clear(); setDates(false); setDrawer(false); setExpanded(false); setSent(undefined); setPreviousArchive(false)
    setParams(prev => {
      const copy = new URLSearchParams(prev)
      copy.delete('workspace'); copy.delete('chat')
      copy.set('box', next); copy.delete('post')
      if (filing) copy.set('filing', String(filing)); else copy.delete('filing')
      if (origin === (shared[0] ?? null)) copy.delete('department')
      else copy.set('department', origin ?? '')
      return copy
    }, { replace: !direct })
  }
  function show(value: string, handoff?: PostDetail) { setSent(handoff); setExpanded(false); page.open(value, direct ? { workspace: null, chat: null } : undefined) }
  const total = query.data?.total ?? 0
  const compose = !!mine.length && <Button className="min-h-11 xl:border xl:border-rail-faint/60! xl:bg-rail-2 xl:text-white xl:hover:bg-rail-3 xl:focus-visible:ring-white xl:focus-visible:ring-offset-rail" onClick={() => show('new')}><PenLine aria-hidden className="size-4" />{t(prefix + 'write')}</Button>
  const title = t(desk + (direct ? 'direct' : folder ? 'filed' : box))
  const directParams = new URLSearchParams({ tab: 'books', workspace: 'direct' })
  if (requested !== null) directParams.set('department', requested)
  const rail = <nav aria-label={t(desk + 'inbox')}
    className="flex min-h-0 min-w-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain bg-rail px-2 pb-2 text-rail-text [scrollbar-color:var(--rail-faint)_transparent] [scrollbar-width:thin] [&_:focus-visible]:outline-rail-text! [&_:focus-visible]:-outline-offset-2!">
    {places.filter(key => key !== 'team' || !personal).map(key => {
      const Icon = boxes[key]
      const rowClass = 'flex min-h-11 shrink-0 items-center gap-2 rounded-md px-2 text-start text-sm xl:pointer-fine:min-h-9 hover:bg-rail-2 aria-[current=page]:bg-rail-3 aria-[current=page]:font-semibold aria-[current=page]:text-white'
      if (key === 'direct') return <Link key={key} to={`?${directParams}`} aria-current={direct ? 'page' : undefined}
        onClick={() => setDrawer(false)} className={rowClass}>
        <Icon className="size-4 shrink-0" aria-hidden />{t(desk + key)}
        {directUnread > 0 && <span className="ms-auto text-xs font-semibold tabular-nums">{directUnread}</span>}
      </Link>
      return <button type="button" key={key} onClick={() => choose(key)} aria-current={!direct && !folder && box === key ? 'page' : undefined} className={rowClass}>
        <Icon aria-hidden className={cn('size-4 shrink-0', key === 'sent' && 'rtl:-scale-x-100')} />{t(desk + key)}
        {key === 'inbox' && !!query.data?.unread && <span className="ms-auto text-xs font-semibold tabular-nums">{query.data.unread}</span>}
      </button>
    })}
    <Link to="?tab=books&scope=incoming" className="flex min-h-11 shrink-0 items-center gap-2 rounded-md px-2 text-sm hover:bg-rail-2 xl:pointer-fine:min-h-9">
      <BookOpen className="size-4 shrink-0" aria-hidden />{t(desk + 'recordFolders')}
      <ChevronRight className="ms-auto size-4 rtl:rotate-180" aria-hidden />
    </Link>
    {shared.length > 0 && <div className="mx-1 mt-1.5 grid min-w-0 shrink-0 gap-1.5 border-t border-rail-line! pt-2">
      <span className="px-1 text-xs font-medium text-rail-text">{t(desk + 'department')}</span>
      <Select value={department ? `dept:${department}` : 'all'}
        onValueChange={value => choose('inbox', null, value === 'all' ? null : value.slice(5))}>
        <SelectTrigger aria-label={t(desk + 'department')}
          className="h-11 min-w-0 border-rail-line! bg-rail-2 xl:pointer-fine:h-9 px-2.5 text-start text-white hover:border-rail-faint! focus-visible:border-rail-text! focus-visible:ring-rail-text/30 data-[state=open]:border-rail-faint! data-[state=open]:ring-rail-text/20 [&>svg]:text-rail-text">
          <span className="min-w-0 truncate"><SelectValue /></span>
        </SelectTrigger>
        <SelectContent align="start" collisionPadding={12}
          className="w-[var(--radix-select-trigger-width)] border-rail-line! bg-rail-2 text-rail-text">
          <SelectItem className={departmentOption} value="all">{t(desk + 'allDepartments')}</SelectItem>
          {shared.map(key => <SelectItem key={key} className={departmentOption} value={`dept:${key}`}>
            <bdi>{departmentLabel(directory.data, key, i18n.language)}</bdi>
          </SelectItem>)}
        </SelectContent>
      </Select>
    </div>}
    {directory.data && !personal && <PostFolders selected={folder} onSelect={id => choose('inbox', id)} department={department} />}
  </nav>
  const navigation = <Sheet open={drawer} onOpenChange={setDrawer}>
    <SheetTrigger asChild>
      <Button variant="outline" className="min-h-11 min-w-0 xl:hidden">
        <FolderOpen className="size-4" aria-hidden /><span className="truncate">{title}</span>
        {!direct && directUnread > 0 && <span className="inline-flex items-center gap-1 text-xs tabular-nums text-primary">
          <MessagesSquare className="size-4" aria-hidden /><span className="sr-only">{t(desk + 'direct')}: </span>{directUnread}
        </span>}
      </Button>
    </SheetTrigger>
    <SheetContent dir={i18n.dir()} className="w-[284px] max-w-full bg-rail p-0 text-rail-text" aria-describedby={undefined}>
      <div className="flex shrink-0 items-center justify-between px-2 py-1 ps-5">
        <SheetTitle className="text-sm font-semibold">{t('ledger.tabs.books')}</SheetTitle>
        <SheetClose aria-label={t('common.close')} className="grid size-11 place-items-center rounded-md hover:bg-rail-2 focus-visible:outline-rail-text!">
          <X aria-hidden className="size-4" />
        </SheetClose>
      </div>
      {rail}
    </SheetContent>
  </Sheet>
  const layout = cn('flex min-h-0 min-w-0 flex-1 flex-col bg-surface', !full && 'xl:flex-row')
  const sidebar = <div className={cn(
    'flex min-h-0 shrink-0 items-center gap-2 text-muted-foreground',
    !full && 'xl:w-[236px] xl:flex-col xl:items-stretch xl:bg-rail xl:text-rail-text',
    (switcher || settings) && 'max-xl:border-b max-xl:px-3 max-xl:py-1',
    full && 'xl:border-b xl:px-3 xl:py-1',
  )}>
    {switcher && <div className={cn('min-w-0 flex-1 sm:max-w-[236px]', !full && 'xl:flex-none xl:px-3 xl:pt-3')}>{switcher}</div>}
    {!full && <>
      {compose && <div className={cn('hidden px-3 xl:grid', !switcher && 'pt-3')}>{compose}</div>}
      <div className={cn('hidden min-h-0 flex-1 xl:flex', !switcher && !compose && 'pt-3')}>{rail}</div>
    </>}
    {settings && <div className={cn('ms-auto shrink-0', !full && 'xl:ms-0 xl:border-t xl:border-rail-line! xl:px-2 xl:py-1 xl:[&>a]:justify-start xl:[&>a]:px-2 xl:[&>a:focus-visible]:outline-rail-text!')}>{settings}</div>}
  </div>
  if (direct) return <div className={layout}>
    {sidebar}
    <Suspense fallback={<Loading />}><DirectDesk navigation={navigation} /></Suspense>
  </div>
  return <section className={layout} aria-label={t(prefix + 'title')}>
    {sidebar}
    <div className={cn('min-h-0 min-w-0 flex-col border-e border-hairline', full ? 'hidden' : page.value ? 'hidden xl:flex' : 'flex', 'flex-1 xl:w-[clamp(19rem,26vw,25rem)] xl:flex-none')}>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5">
        {navigation}
        <h2 className="hidden min-w-0 truncate text-base font-semibold xl:block">{title} <span className="ms-1 text-xs font-normal tabular-nums text-muted-foreground">{query.data && total}</span></h2>
        <div className="flex items-center gap-1"><div className="xl:hidden">{compose}</div><SelectMode selection={selection} /></div>
      </div>
      <div className="flex shrink-0 items-center gap-1 border-b px-3 py-1.5">
        <label className="relative min-w-0 flex-1">
          <Search aria-hidden className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input ref={searchRef} type="search" className="min-h-11 ps-9" aria-label={t(prefix + 'search')} placeholder={t(desk + 'search')} value={search} maxLength={256} onChange={e => setSearch(e.target.value)} />
        </label>
        <Button variant={dates || start || end ? 'secondary' : 'ghost'} className="size-11" aria-expanded={dates} aria-label={t(prefix + 'dates')} onClick={() => setDates(!dates)}><CalendarRange className="size-4" aria-hidden /></Button>
      </div>
      {dates && <div className="grid shrink-0 grid-cols-2 gap-2 border-b p-3 text-sm">{(['fromDate','toDate'] as const).map((label,i) => <label className="min-w-0" key={label}>{t(prefix + label)}
        <Input className="min-h-11 px-1" type="date" min={i ? start : undefined} max={i ? undefined : end} value={i ? end : start} onChange={e => { (i ? setEnd : setStart)(e.target.value); setOffset(0) }} />
      </label>)}</div>}
      {searching && <div className="flex shrink-0 flex-wrap items-center justify-between border-b px-3 text-sm">
        <span role="status">{t(prefix + 'matches', { total })}</span>
        <Button className="size-11" variant="ghost" aria-label={t(prefix + 'clear')} onClick={clear}><X className="size-4" aria-hidden /></Button>
        {!!q && <label className="flex min-h-11 w-full items-center gap-2"><input type="checkbox" checked={all} onChange={e => { setAll(e.target.checked); setOffset(0) }} />{t(desk + 'broader')}</label>}
        {wide && !full && <RelatedSearch target="records" query={q} />}
      </div>}
      {box === 'previous' && !wide && <label className="flex min-h-11 shrink-0 items-center gap-2 border-b px-3 text-sm"><input type="checkbox" checked={previousArchive} onChange={e => { setPreviousArchive(e.target.checked); setOffset(0) }} />{t(desk + 'previousArchive')}</label>}
      <SelectionBar selection={selection} kind="post" canFile={!personal} department={wide ? null : department} onChange={() => void query.refetch()} />
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto" aria-busy={query.isFetching}>
        {directory.isError && <p className="p-3 text-sm" role="alert">{apiErrorMessage(directory.error)}</p>}
        {directory.data && !mine.length && <p className="border-b p-3 text-sm text-muted-foreground">{t(desk + 'noDepartment')}</p>}
        {query.isPending ? <Loading /> : query.isError ? <div className="p-5" role="alert">{apiErrorMessage(query.error)} <Button variant="outline" onClick={() => void query.refetch()}>{t('ledger.booksDesk.retry')}</Button></div>
          : !query.data.items.length ? <p className="px-5 py-8 text-sm text-muted-foreground">{t(searching ? prefix + 'empty.results' : desk + 'empty')}</p>
          : query.data.items.map(row => <div key={row.id} className="flex border-b border-hairline">
            <SelectRow selection={selection} id={row.id} label={row.subject || t(prefix + 'untitled')} />
            <Envelope row={row} directory={directory.data} own={row.sender.id === user?.id} selected={page.value === String(row.id)} onOpen={() => {
              if (selection.active) { selection.toggle(row.id); return }
              last.current = row.id; show(String(row.id))
            }} />
          </div>)}
      </div>
      {(total > pageSize || offset > 0) && <div className="flex shrink-0 items-center justify-end gap-3 border-t px-4 py-1 text-sm">
        <span dir="ltr" className="tabular-nums">{Math.min(offset + 1, total)}–{Math.min(offset + pageSize, total)} / {total}</span>
        <Button variant="ghost" className="size-11" aria-label={t(prefix + 'prev')} disabled={!offset} onClick={() => setOffset(offset - pageSize)}><ChevronLeft className="size-4 rtl:rotate-180" aria-hidden /></Button>
        <Button variant="ghost" className="size-11" aria-label={t(prefix + 'next')} disabled={offset + pageSize >= total} onClick={() => setOffset(offset + pageSize)}><ChevronRight className="size-4 rtl:rotate-180" aria-hidden /></Button>
      </div>}
    </div>
    {page.value ? <div className="flex min-h-0 min-w-0 flex-1 flex-col"><PostPage key={page.value} value={page.value} close={page.close} show={show} initial={sent?.id === Number(page.value) ? sent : undefined} expand={() => setExpanded(!expanded)} expanded={expanded} department={department} canFile={!personal} /></div>
      : <div className="hidden min-w-0 flex-1 place-content-center justify-items-center gap-4 px-6 text-center text-muted-foreground xl:grid"><MailOpen strokeWidth={1.25} className="size-10" aria-hidden /><p>{t(desk + 'choose')}</p></div>}
  </section>
}
