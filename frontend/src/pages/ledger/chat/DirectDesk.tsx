import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronRight, MailOpen, MessageSquarePlus, MessagesSquare, Search, ShieldCheck } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useBlocker } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { useUrlOverlay } from '@/lib/urlState'
import { cn } from '@/lib/utils'

import { useLedgerDirectory } from '../org/directory'
import { PostComposeLeaveDialog } from '../post/PostComposeDialogs'
import { pendingDirectKey } from './directDraft'
import { DirectAvatar, DirectThread } from './DirectThread'
import { type Chat, type ChatPerson, directApi, directErrorKey, directLabel as label, directRoot } from './directApi'
import { chatDate, chatTime, displayName } from './directDisplay'

export { DirectOversight } from './DirectOversight'

function ChatRow({ row, selected, today, onClick }: {
  row: Chat['ChatRow']
  selected: boolean
  today: string
  onClick: () => void
}) {
  const { t, i18n } = useTranslation()
  const arabic = i18n.language.startsWith('ar')
  const name = displayName(row.peer, arabic)
  const snippet = row.snippet || t(label + (row.has_files ? 'attachments' : row.has_records ? 'linkedRecord' : 'message'))
  const isToday = chatDate(row.at) === chatDate(today)
  return (
    <li>
      <button type="button" data-chat-id={row.id} aria-current={selected || undefined} onClick={onClick}
        className={cn('flex min-h-[4.5rem] w-full items-center gap-3 px-3 py-2 text-start hover:bg-surface-tinted focus-visible:-outline-offset-2 sm:px-4',
          selected && 'bg-primary-soft hover:bg-primary-soft')}>
        <DirectAvatar name={name} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <bdi className="min-w-0 flex-1 truncate text-sm font-semibold">{name}</bdi>
            <time dateTime={row.at} className="shrink-0 text-xs tabular-nums text-muted-foreground">
              <bdi>{isToday ? chatTime(row.at, arabic) : chatDate(row.at, arabic)}</bdi>
            </time>
          </span>
          <span className="mt-1 flex items-center gap-2">
            <span className={cn('min-w-0 flex-1 truncate text-sm text-muted-foreground', row.unread > 0 && 'font-semibold text-foreground')}>
              {row.draft ? `${t(label + 'draft')}: ` : row.own ? `${t(label + 'you')}: ` : null}<bdi>{snippet}</bdi>
            </span>
            {!!row.unread && <span aria-label={t(label + 'unreadCount', { count: row.unread })}
              className="inline-grid min-w-5 place-items-center rounded-full bg-primary px-1 py-0.5 text-xs font-semibold tabular-nums text-primary-foreground">
              {row.unread}
            </span>}
          </span>
        </span>
      </button>
    </li>
  )
}

function ContactPicker({ contacts, onClose, onPick }: {
  contacts: ChatPerson[]
  onClose: () => void
  onPick: (id: number) => void
}) {
  const { t, i18n } = useTranslation()
  const arabic = i18n.language.startsWith('ar')
  const [query, setQuery] = useState('')
  const start = useMutation({ mutationFn: directApi.start })
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const people = contacts.filter(person => {
    if (!terms.length) return true
    const text = [person.name, person.name_ar, person.position, person.position_ar, person.employee_id].join(' ').toLocaleLowerCase()
    return terms.every(term => text.includes(term))
  })
  return (
    <DialogRoot open onOpenChange={open => { if (!open && !start.isPending) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(label + 'newChat')}</DialogTitle>
          <DialogDescription>{t(label + 'chooseContact')}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto p-4">
          <input type="search" aria-label={t(label + 'searchPeople')} placeholder={t(label + 'searchPeople')}
            className="min-h-11 w-full rounded-md border border-input bg-surface px-3 text-sm"
            value={query} onChange={event => setQuery(event.target.value)} />
          {start.isError && <p role="alert" className="py-2 text-sm">{t(directErrorKey(start.error))}</p>}
          {start.isPending && <p role="status" className="py-2 text-sm text-muted-foreground">{t(label + 'loading')}</p>}
          <ul className="mt-2 divide-y divide-hairline">
            {people.map(person => {
              const name = displayName(person, arabic)
              const position = (arabic ? person.position_ar : person.position) || person.position
              return <li key={person.id}>
                <button type="button" disabled={start.isPending}
                  onClick={() => start.mutate(person.id, { onSuccess: result => onPick(result.id) })}
                  className="flex min-h-14 w-full items-center gap-3 rounded px-1.5 text-start hover:bg-surface-tinted disabled:opacity-60">
                  <DirectAvatar name={name} />
                  <span className="min-w-0 flex-1">
                    <bdi className="block truncate text-sm font-semibold">{name}</bdi>
                    {position && <bdi className="block truncate text-xs text-muted-foreground">{position}</bdi>}
                  </span>
                  {person.employee_id && <bdi dir="ltr" className="text-xs tabular-nums text-muted-foreground">{person.employee_id}</bdi>}
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
                </button>
              </li>
            })}
            {!people.length && <li className="py-3 text-sm text-muted-foreground">{t(label + 'noContacts')}</li>}
          </ul>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}

function DirectWorkspace({ userId, navigation }: { userId: number; navigation: ReactNode }) {
  const { t } = useTranslation()
  const { value, open, close } = useUrlOverlay('chat')
  const cache = useQueryClient()
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const params = new URLSearchParams(nextLocation.search)
    if (nextLocation.pathname === currentLocation.pathname && params.get('workspace') === 'direct'
      && params.get('tab') === 'books' && !params.has('post') && !params.has('box')) return false
    return !!cache.getQueryCache().find({ queryKey: pendingDirectKey(userId), exact: false })
  })
  const parsed = Number(value)
  const selected = value && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(parsed) ? parsed : null
  const [search, setSearch] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [picker, setPicker] = useState(false)
  const q = useDebouncedValue(search.trim(), 220)
  const list = useInfiniteQuery({
    queryKey: [...directRoot(userId), 'list', q, unreadOnly],
    queryFn: ({ pageParam, signal }) => directApi.list(q, unreadOnly, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset ?? undefined,
    staleTime: 8_000,
    refetchInterval: data => (data.state.data?.pages.length ?? 0) <= 1 ? 15_000 : false,
  })
  const directory = useLedgerDirectory()
  const contacts = useMemo(() => {
    if (!directory.data || directory.isError) return []
    const eligible = new Set(directory.data.chat_ids)
    return directory.data.people.filter(person => eligible.has(person.id))
  }, [directory.data, directory.isError])
  const page = list.data?.pages[0]
  const rows = list.data?.pages.flatMap(result => result.items) ?? []
  const queue = useRef<HTMLUListElement>(null)
  const searchField = useRef<HTMLInputElement>(null)
  const previous = useRef<number | null>(null)
  useEffect(() => {
    if (selected === null && previous.current !== null) {
      const row = queue.current?.querySelector<HTMLButtonElement>(`[data-chat-id="${previous.current}"]`)
      const target = row ?? searchField.current
      target?.focus({ preventScroll: true })
    }
    previous.current = selected
  }, [selected])

  return (
    <section aria-label={t(label + 'title')} className="flex min-h-0 min-w-0 flex-1 overflow-hidden bg-surface">
      <aside className={cn('min-h-0 min-w-0 flex-1 flex-col border-e border-hairline lg:flex-none lg:w-[min(36%,25rem)]',
        selected !== null ? 'hidden lg:flex' : 'flex')} aria-label={t(label + 'conversations')}>
        <div className="shrink-0 border-b border-hairline px-3 py-2">
          <div className="flex min-h-11 items-center justify-between gap-2">
            {navigation}
            <h2 className="hidden text-base font-semibold xl:block">{t(label + 'title')}</h2>
            {contacts.length > 0 && <Button className="min-h-11 xl:pointer-fine:min-h-9" onClick={() => setPicker(true)}>
              <MessageSquarePlus className="size-4" aria-hidden />{t(label + 'newChat')}
            </Button>}
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-2">
            <label className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute inset-y-0 start-3 my-auto size-4 text-muted-foreground" aria-hidden />
              <input ref={searchField} type="search" value={search} maxLength={256}
                onChange={event => setSearch(event.target.value)} aria-label={t(label + 'searchChats')}
                placeholder={t(label + 'searchChats')} className="min-h-11 w-full rounded-md border border-input bg-surface-tinted pe-3 ps-9 text-sm" />
            </label>
            <Button size="icon" variant={unreadOnly ? 'secondary' : 'ghost'} className="size-11 shrink-0"
              title={t(label + 'unreadOnly')} aria-label={t(label + 'unreadOnly')} aria-pressed={unreadOnly}
              onClick={() => setUnreadOnly(value => !value)}>
              <MailOpen className="size-4" aria-hidden />
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" aria-busy={list.isPending}>
          {list.isError ? <div role="alert" className="px-4 py-5 text-sm">
            {t(directErrorKey(list.error))}{' '}
            <Button variant="ghost" onClick={() => void list.refetch()}>{t(label + 'retry')}</Button>
          </div> : <ul ref={queue} className="divide-y divide-hairline">
            {page && rows.map(row => <ChatRow key={row.id} row={row} today={page.today}
              selected={selected === row.id} onClick={() => open(String(row.id))} />)}
            {!rows.length && <li className="px-4 py-5 text-sm text-muted-foreground">
              {t(label + (list.isPending ? 'loading' : q ? 'noMatches' : unreadOnly ? 'caughtUp' : 'noChats'))}
            </li>}
          </ul>}
          {list.hasNextPage && <Button variant="ghost" disabled={list.isFetchingNextPage}
            onClick={() => void list.fetchNextPage()} className="m-2">{t(label + 'more')}</Button>}
        </div>
        {directory.isError && <p role="alert" className="flex flex-wrap items-center gap-2 px-3 py-2 text-xs sm:px-4">
          {t(label + 'directoryFailed')}
          <Button variant="ghost" onClick={() => void directory.refetch()}>{t(label + 'retry')}</Button>
        </p>}
        <p className="flex shrink-0 items-start gap-2 border-t border-hairline px-3 py-3 text-xs leading-relaxed text-muted-foreground sm:px-4">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />{t(label + 'disclosure')}
        </p>
      </aside>
      {blocker.state === 'blocked' && <PostComposeLeaveDialog open saving={false} locked={false}
        error={null} onCancel={blocker.reset} onLeave={blocker.proceed} />}
      {selected !== null ? <DirectThread key={selected} id={selected} userId={userId} onBack={close} />
        : <div className="hidden min-w-0 flex-1 flex-col items-center justify-center gap-2 bg-surface-tinted px-10 text-center lg:flex">
          <MessagesSquare className="size-8 text-muted-foreground" aria-hidden />
          <h2 className="text-lg font-semibold">{t(label + 'chooseConversation')}</h2>
          <p className="max-w-sm text-sm text-muted-foreground">{t(label + 'intro')}</p>
        </div>}
      {picker && contacts.length > 0 && <ContactPicker contacts={contacts} onClose={() => setPicker(false)}
        onPick={id => { setPicker(false); open(String(id)) }} />}
    </section>
  )
}

export function DirectDesk({ navigation }: { navigation: ReactNode }) {
  const { status, user } = useAuth()
  const { has } = useCapabilities()
  if (status !== 'authed' || !user || scopedRoleOf(user) !== null || !has(BOOKS_LEDGER_CAP)) return null
  return <DirectWorkspace navigation={navigation} key={user.id} userId={user.id} />
}
