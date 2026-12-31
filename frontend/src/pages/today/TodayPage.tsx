/**
 * Today — one list of what the signed-in person needs to do, from existing
 * sources they can already see, plus strictly private reminders. A failed
 * source shows its own retry instead of an empty list.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlarmClockPlus,
  Check,
  CheckCheck,
  Link2,
  Plus,
  X,
} from 'lucide-react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'

import {
  api,
  apiErrorMessage,
  type ReminderRead,
  type TodayItem,
  type TodaySource,
} from '@/lib/api'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { dayDiff, isoDate, todayIcon, todayText } from './todayItems'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/lib/toast'

type Filter = 'all' | 'sign' | 'review' | 'returned' | 'renewal' | 'scan' | 'task' | 'request' | 'reminder'

function formatDay(iso: string, lang: string): string {
  if (!iso) return ''
  const d = new Date(`${iso}T00:00:00`)
  if (Number.isNaN(d.getTime())) return iso
  return new Intl.DateTimeFormat(lang.startsWith('ar') ? 'ar' : 'en', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    numberingSystem: 'latn',
  })
    .format(d)
    .replace(/[\u200e\u200f]/g, '')
}

type Row =
  | { type: 'source'; item: TodayItem; source: TodaySource['key'] }
  | { type: 'reminder'; reminder: ReminderRead }

export function TodayPage(): React.JSX.Element {
  const [params] = useSearchParams()
  return (
    <TodayPageInner
      key={params.toString()}
      initialEmployeeId={params.get('employee_id')}
      focusNew={params.get('new') === '1'}
    />
  )
}

function TodayPageInner({
  initialEmployeeId,
  focusNew,
}: {
  initialEmployeeId: string | null
  focusNew: boolean
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const canRequests = has('portal.manage')
  const [selectedFilter, setFilter] = useState<Filter>('all')
  const filter = selectedFilter === 'request' && !canRequests ? 'all' : selectedFilter
  const [text, setText] = useState('')
  const [due, setDue] = useState(() => isoDate(new Date()))
  const canPeople = has('employees.view')
  const canRecords = has('books.view') || has('books.ledger')
  const [linkKind, setLinkKind] = useState<'none' | 'employee' | 'book'>(() =>
    initialEmployeeId && canPeople ? 'employee' : 'none',
  )
  const [linkId, setLinkId] = useState(() =>
    initialEmployeeId && canPeople ? initialEmployeeId : '',
  )
  const [linkQuery, setLinkQuery] = useState('')
  const textInput = useRef<HTMLInputElement>(null)

  const query = useQuery({
    queryKey: ['today'],
    queryFn: ({ signal }) => api.getToday(signal),
    // Finished work must be gone when you come back from doing it.
    refetchOnMount: 'always',
  })

  useEffect(() => {
    if (focusNew) textInput.current?.focus()
  }, [focusNew])

  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(linkQuery.trim()), 200)
    return () => window.clearTimeout(id)
  }, [linkQuery])
  const peopleSearch = useQuery({
    queryKey: ['today-link-people', debounced],
    queryFn: () => api.lookupEmployees({ q: debounced, limit: 6 }),
    enabled: linkKind === 'employee' && debounced.length > 0,
    staleTime: 30_000,
  })
  const bookSearch = useQuery({
    queryKey: ['today-link-books', debounced],
    queryFn: () => api.listBooks({ q: debounced, limit: 6 }),
    enabled: linkKind === 'book' && debounced.length > 0,
    staleTime: 30_000,
  })

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['today'] })
  }

  const create = useMutation({
    mutationFn: () =>
      api.createReminder({
        text,
        due_date: due,
        link_kind: linkKind === 'none' ? null : linkKind,
        link_id: linkKind === 'none' ? null : linkId,
      }),
    onSuccess: () => {
      setText('')
      setLinkKind('none')
      setLinkId('')
      setLinkQuery('')
      invalidate()
      toast.success(t('today.reminderAdded'))
    },
    onError: (e) => toast.error(apiErrorMessage(e)),
  })
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: number; body: { done?: boolean; snooze_days?: number } }) =>
      api.patchReminder(id, body),
    onSuccess: invalidate,
    onError: (e) => toast.error(apiErrorMessage(e)),
  })
  const remove = useMutation({
    mutationFn: (id: number) => api.deleteReminder(id),
    onSuccess: invalidate,
    onError: (e) => toast.error(apiErrorMessage(e)),
  })

  const data = query.data
  const failedSources = data?.sources.filter((s) => !s.ok && (canRequests || s.key !== 'requests')) ?? []
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = []
    for (const source of data?.sources ?? []) {
      for (const item of source.items ?? []) out.push({ type: 'source', item, source: source.key })
    }
    for (const reminder of data?.reminders ?? []) out.push({ type: 'reminder', reminder })
    return out
  }, [data])

  const filteredRows = rows.filter((row) => {
    if (row.type === 'source' && row.source === 'requests' && !canRequests) return false
    if (filter === 'all') return true
    if (row.type === 'reminder') return filter === 'reminder'
    return row.item.kind === filter
  })
  const effectiveDate = (row: Row): string =>
    row.type === 'reminder' ? row.reminder.effective_date : row.item.sort_date
  const sorted = [...filteredRows].sort((a, b) => {
    const da = effectiveDate(a)
    const db = effectiveDate(b)
    if (da !== db) return da < db ? -1 : 1
    return (a.type === 'reminder' ? 'r' : a.item.id) < (b.type === 'reminder' ? 'r' : b.item.id) ? -1 : 1
  })
  const groups = [
    { key: 'late', label: t('today.groups.late'), test: (d: string) => dayDiff(d) < 0, tone: 'text-destructive-text' },
    { key: 'today', label: t('today.groups.today'), test: (d: string) => dayDiff(d) === 0, tone: 'text-foreground' },
    {
      key: 'week',
      label: t('today.groups.week'),
      test: (d: string) => dayDiff(d) > 0 && dayDiff(d) <= 7,
      tone: 'text-foreground',
    },
    { key: 'later', label: t('today.groups.later'), test: (d: string) => dayDiff(d) > 7, tone: 'text-muted-foreground' },
  ]

  const sourceText = (item: TodayItem) => todayText(item, t, i18n.language)

  const linkForReminder = (reminder: ReminderRead): string | null => {
    if (reminder.link_kind === 'employee' && reminder.link_id) return `/employees/${reminder.link_id}`
    if (reminder.link_kind === 'book' && reminder.link_id) return `/books/${reminder.link_id}`
    return null
  }

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[900px] flex-1 px-3 pb-12 pt-3 sm:px-6 sm:pt-6 md:px-8">
        <header className="mb-4">
          <h1 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">{t('today.title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('today.subtitle')}</p>
        </header>

        <form
          onSubmit={(event) => {
            event.preventDefault()
            if (!text.trim() || !due || create.isPending) return
            if (linkKind !== 'none' && !linkId) return
            create.mutate()
          }}
          className="mb-4 rounded-xl border border-border bg-surface p-3"
        >
          <div className="flex flex-wrap gap-2">
            <input
              ref={textInput}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={t('today.reminderPlaceholder')}
              aria-label={t('today.reminderPlaceholder')}
              maxLength={500}
              className="min-h-11 min-w-0 flex-1 rounded-md border border-border-strong bg-surface px-3 text-sm text-foreground placeholder:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <Button type="submit" disabled={!text.trim() || !due || create.isPending || (linkKind !== 'none' && !linkId)}>
              <Plus className="size-4" />
              {create.isPending ? t('common.saving') : t('today.add')}
            </Button>
          </div>
          <div className="mt-2 flex flex-wrap items-end gap-3">
            <label className="text-xs text-muted-foreground">
              {t('today.due')}
              <input
                type="date"
                required
                value={due}
                onChange={(e) => setDue(e.target.value)}
                className="mt-1 block min-h-10 rounded-md border border-border-strong bg-surface px-2 text-sm text-foreground"
              />
            </label>
            <label className="text-xs text-muted-foreground">
              {t('today.linkTo')}
              <select
                value={linkKind}
                onChange={(e) => {
                  setLinkKind(e.target.value as 'none' | 'employee' | 'book')
                  setLinkId('')
                  setLinkQuery('')
                }}
                className="mt-1 block min-h-10 rounded-md border border-border-strong bg-surface px-2 text-sm text-foreground"
              >
                <option value="none">{t('today.linkNone')}</option>
                {canPeople && <option value="employee">{t('today.linkPerson')}</option>}
                {canRecords && <option value="book">{t('today.linkRecord')}</option>}
              </select>
            </label>
            {linkKind !== 'none' && (
              <div className="min-w-[14rem] flex-1">
                {linkId ? (
                  <div className="flex items-center gap-2 rounded-md border border-border bg-surface-tinted px-2 py-1.5 text-sm">
                    <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <bdi className="min-w-0 flex-1 truncate">{linkId}</bdi>
                    <button
                      type="button"
                      aria-label={t('today.clearLink')}
                      onClick={() => {
                        setLinkId('')
                        setLinkQuery('')
                      }}
                      className="rounded p-1 text-muted-foreground hover:bg-surface"
                    >
                      <X className="size-4" />
                    </button>
                  </div>
                ) : (
                  <>
                    <input
                      value={linkQuery}
                      onChange={(e) => setLinkQuery(e.target.value)}
                      placeholder={linkKind === 'employee' ? t('today.searchPerson') : t('today.searchRecord')}
                      aria-label={linkKind === 'employee' ? t('today.searchPerson') : t('today.searchRecord')}
                      className="min-h-10 w-full rounded-md border border-border-strong bg-surface px-2 text-sm text-foreground placeholder:text-faint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    {debounced && (
                      <ul className="mt-1 max-h-40 overflow-y-auto rounded-md border border-border bg-surface p-1">
                        {linkKind === 'employee' &&
                          (peopleSearch.data?.items ?? []).map((person) => (
                            <li key={person.id}>
                              <button
                                type="button"
                                onClick={() => setLinkId(person.id)}
                                className="flex min-h-10 w-full items-center gap-2 rounded px-2 text-start text-sm hover:bg-surface-tinted"
                              >
                                <bdi dir="ltr" className="font-mono text-xs text-primary-text">{person.id}</bdi>
                                <span className="truncate">{i18n.language.startsWith('ar') ? person.name_ar || person.name_en : person.name_en}</span>
                              </button>
                            </li>
                          ))}
                        {linkKind === 'book' &&
                          (bookSearch.data?.items ?? []).map((book) => (
                            <li key={book.id}>
                              <button
                                type="button"
                                onClick={() => setLinkId(String(book.id))}
                                className="flex min-h-10 w-full items-center gap-2 rounded px-2 text-start text-sm hover:bg-surface-tinted"
                              >
                                <bdi dir="ltr" className="font-mono text-xs text-primary-text">{book.ref_number}</bdi>
                                <span className="truncate">{book.subject}</span>
                              </button>
                            </li>
                          ))}
                        {(linkKind === 'employee' ? peopleSearch.isFetching : bookSearch.isFetching) && (
                          <li className="px-2 py-2 text-xs text-muted-foreground">{t('common.loading')}</li>
                        )}
                      </ul>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </form>

        {query.isError ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-y py-4 text-sm text-destructive-text">
            {t('today.loadError')}
            <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : query.isLoading || !data ? (
          <Skeleton className="h-[320px] w-full rounded-2xl" />
        ) : (
          <>
            {failedSources.length > 0 && (
              <div role="alert" className="mb-4 space-y-2 rounded-lg border border-destructive/30 bg-accent-soft/50 p-3">
                {failedSources.map((source: TodaySource) => (
                  <div key={source.key} className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive-text">
                    <span>{t('today.sourceFailed', { source: t(`today.sources.${source.key}`) })}</span>
                    <Button size="sm" variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>
                      {t('common.retry')}
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <div className="mb-3 flex flex-wrap gap-1 rounded-md bg-surface-tinted p-1 text-xs">
              {(
                [
                  ['all', t('today.filters.all')],
                  ['sign', t('today.filters.sign')],
                  ['review', t('today.filters.review')],
                  ['returned', t('today.filters.returned')],
                  ['renewal', t('today.filters.renewal')],
                  ['scan', t('today.filters.scan')],
                  ['task', t('today.filters.task')],
                  ['request', t('today.filters.request')],
                  ['reminder', t('today.filters.reminder')],
                ] as const
              ).filter(([value]) => value !== 'request' || canRequests).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                  className={cn(
                    'min-h-9 rounded px-2.5 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11',
                    filter === value ? 'bg-surface text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {label}
                </button>
              ))}
            </div>

            {sorted.length === 0 && (
              <p className="flex items-center justify-center gap-2 rounded-xl border border-border bg-surface p-10 text-sm text-muted-foreground">
                <CheckCheck className="size-5 text-success" aria-hidden />
                {t('today.empty')}
              </p>
            )}

            {groups.map((group) => {
              const list = sorted.filter((row) => group.test(effectiveDate(row)))
              if (list.length === 0) return null
              return (
                <section key={group.key} className="mb-5">
                  <h2 className={cn('mb-1.5 text-xs font-semibold', group.tone)}>
                    {group.label} <span className="font-normal tabular-nums text-muted-foreground">{list.length}</span>
                  </h2>
                  <ul className="divide-y divide-hairline overflow-hidden rounded-xl border border-border bg-surface">
                    {list.map((row) => {
                      if (row.type === 'reminder') {
                        const reminder = row.reminder
                        const target = linkForReminder(reminder)
                        return (
                          <li key={`r-${reminder.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
                            <AlarmClockPlus className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                            <div className="min-w-0 flex-1 basis-56">
                              <p className="text-sm font-medium [overflow-wrap:anywhere]" dir="auto">{reminder.text}</p>
                              <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                                <span>{formatDay(reminder.effective_date, i18n.language)}</span>
                                {target && (
                                  <Link to={target} className="inline-flex items-center gap-1 text-primary-text underline-offset-4 hover:underline">
                                    <Link2 className="size-3.5" aria-hidden />
                                    {reminder.link_kind === 'employee' ? t('today.openPerson') : t('today.openRecord')}
                                  </Link>
                                )}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                size="sm"
                                variant="secondary"
                                disabled={patch.isPending}
                                onClick={() => patch.mutate({ id: reminder.id, body: { done: true } })}
                              >
                                <Check className="size-3.5" />
                                {t('today.done')}
                              </Button>
                              <label className="sr-only" htmlFor={`snooze-${reminder.id}`}>{t('today.snooze')}</label>
                              <select
                                id={`snooze-${reminder.id}`}
                                aria-label={t('today.snooze')}
                                value=""
                                disabled={patch.isPending}
                                onChange={(e) => {
                                  const days = Number(e.target.value)
                                  if (days > 0) patch.mutate({ id: reminder.id, body: { snooze_days: days } })
                                  e.target.value = ''
                                }}
                                className="min-h-9 rounded-md border border-border-strong bg-surface px-2 text-xs text-foreground"
                              >
                                <option value="">{t('today.snooze')}</option>
                                <option value="1">{t('today.snoozeDays', { count: 1 })}</option>
                                <option value="3">{t('today.snoozeDays', { count: 3 })}</option>
                                <option value="7">{t('today.snoozeDays', { count: 7 })}</option>
                              </select>
                              <Button
                                size="icon-sm"
                                variant="ghost"
                                aria-label={t('today.removeReminder')}
                                disabled={remove.isPending}
                                onClick={() => remove.mutate(reminder.id)}
                              >
                                <X className="size-4" />
                              </Button>
                            </div>
                          </li>
                        )
                      }
                      const item = row.item
                      const Icon = todayIcon(item.kind)
                      const textParts = sourceText(item)
                      return (
                        <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:px-4">
                          <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                          <div className="min-w-0 flex-1 basis-56">
                            <p className="text-sm font-medium [overflow-wrap:anywhere]" dir="auto">{textParts.title}</p>
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                              {textParts.subtitle && <span dir="auto">{textParts.subtitle}</span>}
                              {item.ref && <bdi className="font-mono">{item.ref}</bdi>}
                              {item.employee_id && <bdi>{item.employee_id}</bdi>}
                            </p>
                          </div>
                          <Button size="sm" variant="secondary" onClick={() => navigate(item.link)}>
                            {t(`today.open.${item.kind}`)}
                          </Button>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              )
            })}
          </>
        )}
      </div>
    </div>
  )
}
