import { useInfiniteQuery } from '@tanstack/react-query'
import { ArrowRight, ClipboardList, History, ShieldCheck } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'

import { ROUTING_ADMIN_CAP, useLedgerDirectory } from '../org/directory'
import { UnifiedPreview } from '@/components/ledger/UnifiedPreview'
import { DirectAttachments } from './DirectAttachments'
import { useDirectRecord } from './useDirectRecord'
import { type Chat, type ChatOversightFilters, directApi, directErrorKey, directLabel as label, directRoot } from './directApi'
import { chatDate, chatTime, displayName } from './directDisplay'

const fields = [
  { key: 'q', type: 'search', name: 'searchOversight' },
  { key: 'sender', type: 'search', name: 'sender' },
  { key: 'recipient', type: 'search', name: 'recipient' },
  { key: 'start', type: 'date', name: 'fromDate' },
  { key: 'end', type: 'date', name: 'toDate' },
] as const
const inputClass = 'min-h-11 w-full min-w-0 rounded-md border border-input bg-surface px-3 text-sm'
const rowClass = 'grid min-h-14 w-full items-center gap-1.5 px-3 py-2 text-start sm:grid-cols-[minmax(9rem,1fr)_minmax(14rem,2fr)_auto] sm:gap-3 sm:px-4'

interface InspectState {
  id: number
  data: Chat['ChatOversightTranscript'] | null
  loading: boolean
  error: unknown
}

function InspectedMessages({ id, items }: { id: number; items: Chat['ChatMessage'][] }) {
  const { t, i18n } = useTranslation()
  const arabic = i18n.language.startsWith('ar')
  const { openRecord, opening, recordError } = useDirectRecord(id, true)
  const [preview, setPreview] = useState<{ files: Chat['PostFile'][]; index: number } | null>(null)
  return <>
    {recordError != null && <p role="alert" className="text-sm text-destructive">{t(directErrorKey(recordError))}</p>}
    <ol className="divide-y divide-hairline">
      {items.map(entry => <li key={entry.sequence} className="min-w-0 space-y-1.5 py-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <bdi className="font-semibold">{displayName(entry.sender, arabic)}</bdi>
          <time dateTime={entry.at} className="text-xs tabular-nums text-muted-foreground">
            <bdi>{chatDate(entry.at, arabic)} · {chatTime(entry.at, arabic)}</bdi>
          </time>
        </div>
        {entry.body && <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">{entry.body}</p>}
        <DirectAttachments entry={entry} opening={opening} openRecord={openRecord}
          onPreview={(files, index) => setPreview({ files, index })} />
      </li>)}
    </ol>
    {preview && <UnifiedPreview files={preview.files.map(file => ({
      ...file,
      previewPath: directApi.oversightPreview(id, file.id),
      load: (signal, action = 'preview') => directApi.inspectFile(id, file.id, file.name, action, signal),
    }))} startIndex={preview.index} request={preview} onClose={() => setPreview(null)} />}
  </>
}

function OversightWorkspace({ userId }: { userId: number }) {
  const { t, i18n } = useTranslation()
  const arabic = i18n.language.startsWith('ar')
  const [mode, setMode] = useState<'chats' | 'audit'>('chats')
  const [filters, setFilters] = useState<ChatOversightFilters>({ q: '', sender: '', recipient: '', start: '', end: '' })
  const [auditSearch, setAuditSearch] = useState('')
  const [inspect, setInspect] = useState<InspectState | null>(null)
  const request = useRef(0)
  const debounced = useDebouncedValue(filters, 250)
  const auditQuery = useDebouncedValue(auditSearch.trim(), 250)
  const badDates = !!filters.start && !!filters.end && filters.end < filters.start
  const chats = useInfiniteQuery({
    queryKey: [...directRoot(userId), 'oversight', debounced],
    queryFn: ({ pageParam, signal }) => directApi.oversight(debounced, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset ?? undefined,
    enabled: mode === 'chats' && !badDates,
  })
  const audit = useInfiniteQuery({
    queryKey: [...directRoot(userId), 'oversight-audit', auditQuery],
    queryFn: ({ pageParam, signal }) => directApi.audit(auditQuery, pageParam, signal),
    initialPageParam: 0,
    getNextPageParam: page => page.next_offset ?? undefined,
    enabled: mode === 'audit',
  })
  const chatRows = chats.data?.pages.flatMap(page => page.items) ?? []
  const auditRows = audit.data?.pages.flatMap(page => page.items) ?? []

  // Opening/reopening or asking for an older page is an audited action. No
  // search/list prefetch, URL navigation, refresh or background refetch reads it.
  async function open(id: number, previous: Chat['ChatOversightTranscript'] | null = null) {
    const operation = ++request.current
    setInspect({ id, data: previous, loading: true, error: null })
    try {
      const data = await directApi.inspect(id, previous?.before ?? undefined)
      if (operation !== request.current) return
      setInspect({ id, data: previous ? { ...data, items: [...data.items, ...previous.items] } : data,
        loading: false, error: null })
    } catch (error) {
      if (operation === request.current) setInspect({ id, data: null, loading: false, error })
    }
  }

  function close() {
    request.current++
    setInspect(null)
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-surface" aria-label={t(label + 'oversight')}>
      <header className="border-b border-hairline px-4 py-4 sm:px-6">
        <h2 className="text-lg font-semibold">{t(label + 'oversight')}</h2>
        <p className="mt-1 flex items-start gap-2 text-sm text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />{t(label + 'oversightNotice')}
        </p>
        <div className="mt-3 flex flex-wrap gap-2" aria-label={t(label + 'oversight')} role="group">
          <Button variant={mode === 'chats' ? 'secondary' : 'ghost'} aria-pressed={mode === 'chats'} onClick={() => setMode('chats')}>
            <ClipboardList className="size-4" aria-hidden />{t(label + 'conversations')}
          </Button>
          <Button variant={mode === 'audit' ? 'secondary' : 'ghost'} aria-pressed={mode === 'audit'} onClick={() => setMode('audit')}>
            <History className="size-4" aria-hidden />{t(label + 'auditLog')}
          </Button>
        </div>
      </header>
      {mode === 'chats' ? <>
        <div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 sm:px-6 xl:grid-cols-5">
          {fields.map(field => <label key={field.key} className={field.key === 'q' ? 'col-span-2 min-w-0 text-sm sm:col-span-1' : 'min-w-0 text-sm'}>
            <span className="mb-1.5 block font-medium">{t(label + field.name)}</span>
            <input type={field.type} value={filters[field.key]} maxLength={field.type === 'search' ? 256 : undefined}
              dir={field.type === 'date' ? 'ltr' : undefined}
              className={inputClass} onChange={event => setFilters({ ...filters, [field.key]: event.target.value })} />
          </label>)}
        </div>
        {badDates ? <p role="alert" className="px-4 py-3 text-sm sm:px-6">{t(label + 'dateOrder')}</p>
          : chats.isError ? <p role="alert" className="px-4 py-3 text-sm sm:px-6">{t(directErrorKey(chats.error))}{' '}
            <Button variant="ghost" onClick={() => void chats.refetch()}>{t(label + 'retry')}</Button></p>
            : <ul className="divide-y divide-hairline border-t border-hairline" aria-busy={chats.isPending}>
              {chatRows.map(row => <li key={row.id}>
                <button type="button" className={`${rowClass} hover:bg-surface-tinted`} onClick={() => void open(row.id)}>
                  <bdi dir="ltr" className="w-fit font-semibold tabular-nums">{row.reference}</bdi>
                  <span className="flex min-w-0 items-center gap-2 text-sm">
                    <bdi className="min-w-0 truncate">{displayName(row.sender, arabic)}</bdi>
                    <ArrowRight className="size-3.5 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
                    <bdi className="min-w-0 truncate">{displayName(row.recipient, arabic)}</bdi>
                  </span>
                  <time dateTime={row.at} className="text-sm tabular-nums text-muted-foreground">
                    <bdi>{chatDate(row.at, arabic)} · {chatTime(row.at, arabic)}</bdi>
                  </time>
                </button>
              </li>)}
              {!chatRows.length && <li className="p-4 text-sm text-muted-foreground sm:px-6">
                {t(label + (chats.isPending ? 'loading' : 'noOversightMatches'))}
              </li>}
            </ul>}
        {!badDates && chats.hasNextPage && <Button className="m-3 self-start" variant="ghost"
          disabled={chats.isFetchingNextPage} onClick={() => void chats.fetchNextPage()}>{t(label + 'more')}</Button>}
      </> : <>
        <label className="max-w-sm px-4 py-3 text-sm sm:px-6">
          <span className="mb-1.5 block font-medium">{t(label + 'searchAudit')}</span>
          <input type="search" value={auditSearch} maxLength={256} className={inputClass}
            onChange={event => setAuditSearch(event.target.value)} />
        </label>
        {audit.isError ? <p role="alert" className="px-4 py-3 text-sm sm:px-6">{t(directErrorKey(audit.error))}{' '}
          <Button variant="ghost" onClick={() => void audit.refetch()}>{t(label + 'retry')}</Button></p>
          : <ul className="divide-y divide-hairline border-t border-hairline" aria-busy={audit.isPending}>
            {auditRows.map(event => <li key={event.id} className={rowClass}>
              <span className="text-sm font-semibold"><bdi dir="ltr">{event.reference}</bdi></span>
              <span className="text-sm">{t(`${label}auditAction.${event.action}`)}
                {event.item_id != null && <> · {t(label + (event.action === 'record' ? 'auditRecordId' : 'auditFileId'))} <bdi dir="ltr">{event.item_id}</bdi></>}
                {' · '}{t(label + 'auditActor')}{' '}<bdi dir="ltr">{event.actor ?? '—'}</bdi>
                {' · '}{event.first_message === event.last_message
                  ? t(label + 'auditMessage', { number: event.first_message })
                  : t(label + 'messageRange', { first: event.first_message, last: event.last_message })}
              </span>
              <time dateTime={event.at} className="text-sm tabular-nums text-muted-foreground">
                <bdi>{chatDate(event.at, arabic)} · {chatTime(event.at, arabic)}</bdi>
              </time>
            </li>)}
            {!auditRows.length && <li className="p-4 text-sm text-muted-foreground sm:px-6">
              {t(label + (audit.isPending ? 'loading' : 'noAuditMatches'))}
            </li>}
          </ul>}
        {audit.hasNextPage && <Button className="m-3 self-start" variant="ghost"
          disabled={audit.isFetchingNextPage} onClick={() => void audit.fetchNextPage()}>{t(label + 'more')}</Button>}
      </>}
      {inspect && <DialogRoot open onOpenChange={open => { if (!open) close() }}>
        <DialogContent dir={arabic ? 'rtl' : 'ltr'} className="max-w-2xl"
          onEscapeKeyDown={event => {
            // Radix captures Escape before the nested native viewer handles it.
            if (event.target instanceof Element && event.target.closest('dialog[open]')) event.preventDefault()
          }}>
          <DialogHeader>
            <DialogTitle>{t(label + 'oversightReading')}</DialogTitle>
            <DialogDescription>
              {inspect.data ? <bdi dir="ltr">{inspect.data.reference}</bdi> : t(label + 'oversightNotice')}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto px-4 py-3">
            {inspect.loading && <p role="status" className="text-sm text-muted-foreground">{t(label + 'loading')}</p>}
            {inspect.error != null && <p role="alert" className="text-sm">{t(directErrorKey(inspect.error))}{' '}
              <Button variant="ghost" onClick={() => void open(inspect.id)}>{t(label + 'retry')}</Button></p>}
            {inspect.data && <>
              <p className="mb-2 text-sm text-muted-foreground">
                {inspect.data.parties.map(person => displayName(person, arabic)).join(' · ')}
              </p>
              {inspect.data.before !== null && <Button variant="ghost" disabled={inspect.loading}
                onClick={() => void open(inspect.id, inspect.data)}>{t(label + 'older')}</Button>}
              <InspectedMessages key={inspect.id} id={inspect.id} items={inspect.data.items} />
            </>}
          </div>
        </DialogContent>
      </DialogRoot>}
    </section>
  )
}

export function DirectOversight() {
  const { has } = useCapabilities()
  const { status, user } = useAuth()
  const directory = useLedgerDirectory(has(ROUTING_ADMIN_CAP))
  if (!directory.isSuccess || !directory.data.direct_oversight) return null
  if (status !== 'authed' || !user || scopedRoleOf(user) !== null || !has(BOOKS_LEDGER_CAP) || !has(ROUTING_ADMIN_CAP)) return null
  return <OversightWorkspace key={user.id} userId={user.id} />
}
