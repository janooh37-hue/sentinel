/**
 * The roster search stays visible above both the full lookup view and an
 * employee's activity. The caller supplies creation only when authorized.
 */
import { useId, useRef, useState } from 'react'
import { ListPlus, Plus, Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useShortcutAction } from '@/lib/useKeyboardShortcuts'
import { Trans, useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type EmployeeListItem, type EmployeeListResponse, type ListEmployeesParams } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { pickPosition } from '@/lib/employeePosition'
import { useDebouncedValue } from '@/lib/useDebouncedValue'
import { activityEmployeeKey } from '@/components/employees/employeeActivityModel'
import { PendingDepartureBadge } from '@/components/employees/PendingDepartureBadge'
import { statusDetailText } from '@/components/employees/statusDetail'
import { isWorkingStatus } from '@/components/employees/schema'

type SearchMatch = NonNullable<EmployeeListResponse['matches']>[string][number]

const TOUCH_LOOKUP = '(width < 1024px) and (pointer: coarse)'

function markMatchedText(text: string, match: SearchMatch | undefined): React.ReactNode {
  if (match?.kind !== 'text' || !match.spans?.length) return text
  const parts: React.ReactNode[] = []
  let cursor = 0
  for (const [start, end] of match.spans) {
    if (start > cursor) parts.push(text.slice(cursor, start))
    parts.push(<mark key={start} className="rounded-[2px] bg-info-soft text-info">{text.slice(start, end)}</mark>)
    cursor = end
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

function SearchResultName({ name, match }: { name: string; match?: SearchMatch }) {
  const { t } = useTranslation()
  return (
    <>
      <bdi>{markMatchedText(name, match)}</bdi>
      {match?.kind === 'similar' && <span className="ms-2 text-[12px] font-normal text-muted-foreground">{t('employees.lookup.match.similarName')}</span>}
      {match?.kind === 'wildcard' && <span className="ms-2 text-[12px] font-normal text-muted-foreground">{t('employees.lookup.match.name')}</span>}
    </>
  )
}

// ─── Props ────────────────────────────────────────────────────────────────────
interface Props {
  /** Called with the employee id when the user picks a search result. */
  onSelect: (id: string) => void
  /** Called when the user clicks the "new employee" CTA (either location). */
  onCreate?: () => void
  /** Opens adding many employees from one list. */
  onCreateList?: () => void
  focusOnMount?: boolean
  /** Employee ids that are currently on approved leave — drives warning pill. */
  onLeaveIds: ReadonlySet<string>
  /** Dashboard links keep the lookup within their selected roster scope. */
  filters?: ListEmployeesParams
  /** Keep only the search bar while the page shows a selected employee. */
  compact?: boolean
  /** Shows the clear button while the page holds a selection; called after the text clears. */
  onClear?: () => void
  /** Additional content under the search in the full lookup view. */
  children?: React.ReactNode
}

// ─── Component ────────────────────────────────────────────────────────────────
export function EmployeeSearchHero({
  onSelect,
  onCreate,
  onCreateList,
  focusOnMount,
  onLeaveIds,
  filters = {},
  compact = false,
  onClear,
  children,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const lang = i18n.language

  const queryClient = useQueryClient()
  const inputRef = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const resultsId = useId()
  const [q, setQ] = useState('')
  const term = q.trim()
  const debounced = useDebouncedValue(term, 250)
  const showDropdown = term.length > 0 && term === debounced
  const canClear = q.length > 0 || onClear !== undefined

  function clearSearch(): void {
    setQ('')
    onClear?.()
    inputRef.current?.focus({ preventScroll: true })
  }

  useShortcutAction('focusSearch', () => inputRef.current?.focus())

  const { data, isError, isPending, refetch } = useQuery({
    queryKey: ['employee-search', debounced, filters],
    queryFn: () => api.listEmployees({ ...filters, q: debounced, limit: 30, include_matches: true }),
    enabled: showDropdown,
    staleTime: 30_000,
  })

  const items = isError ? [] : data?.items ?? []

  function selectEmployee(employee: EmployeeListItem, viaKeyboard = false): void {
    // Search results already include the full roster projection the badge needs.
    queryClient.setQueryData(activityEmployeeKey(employee.id), employee)
    setQ('')
    onSelect(employee.id)
    if (!viaKeyboard && window.matchMedia(TOUCH_LOOKUP).matches) inputRef.current?.blur()
    else inputRef.current?.focus({ preventScroll: true })
  }

  function submitSearch(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (!showDropdown) return
    if (items.length === 1) selectEmployee(items[0])
    else resultsRef.current?.querySelector<HTMLButtonElement>('button[role=option]')?.focus()
  }

  function handleSearchKey(event: React.KeyboardEvent<HTMLElement>): void {
    if (!showDropdown) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setQ('')
      inputRef.current?.focus()
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (event.target === inputRef.current && event.key === 'ArrowDown') {
        const first = resultsRef.current?.querySelector<HTMLButtonElement>('button[role=option]')
        if (!first) return
        event.preventDefault()
        first.focus()
      } else if (event.target instanceof HTMLButtonElement && event.target.getAttribute('role') === 'option') {
        event.preventDefault()
        const adjacent = event.key === 'ArrowDown' ? event.target.nextElementSibling : event.target.previousElementSibling
        if (adjacent instanceof HTMLButtonElement) adjacent.focus()
        else if (event.key === 'ArrowUp') inputRef.current?.focus()
      }
    }
  }

  return (
    <section
      className="relative shrink-0 overflow-visible text-white"
      style={{ background: 'var(--hero-grad)' }}
    >
      <div className={`relative z-[30] mx-auto grid max-w-[1180px] items-center gap-3 px-4 md:px-8 lookup-phone:px-[max(.75rem,var(--safe-left),var(--safe-right))] ${compact
        ? 'py-3'
        : 'grid-cols-[1fr_auto] pt-4 md:grid-cols-[auto_minmax(0,1fr)_auto] md:gap-6 md:pt-5 lookup-phone:flex lookup-phone:flex-wrap lookup-phone:gap-2 lookup-phone:pt-3'
      }`}>
        <h1 className={compact ? 'sr-only' : 'text-xl font-semibold md:text-2xl lookup-phone:min-w-0 lookup-phone:grow lookup-phone:text-lg/normal lookup-phone:wrap-anywhere'}>
          {t('employees.lookup.title')}
        </h1>
        {!compact && (onCreate || onCreateList) && (
          <div className="flex flex-wrap gap-2 md:col-start-3 md:row-start-1">
            {([[onCreate, Plus, 'newEmployee'], [onCreateList, ListPlus, 'addList']] as const).map(([action, Icon, key]) => action && (
              <button
                key={key}
                type="button"
                onClick={action}
                className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-md bg-white/10 px-3 text-sm font-semibold text-white hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white lookup-phone:min-h-[44px] lookup-phone:py-1.5 lookup-phone:wrap-anywhere"
              >
                <Icon className="size-4 shrink-0" aria-hidden />
                {t(`employees.lookup.${key}`)}
              </button>
            ))}
          </div>
        )}
        <form
          role="search"
          onSubmit={submitSearch}
          onKeyDown={handleSearchKey}
          className={`relative min-w-0 text-start ${compact ? '' : 'col-span-full md:col-start-2 md:col-end-3 md:row-start-1 lookup-phone:basis-full'}`}
        >
          <div className="flex min-h-12 items-center gap-2 rounded-lg bg-surface p-1 ps-3 focus-within:ring-2 focus-within:ring-white/80 focus-within:ring-offset-2 focus-within:ring-offset-primary sm:gap-3 sm:ps-4 lookup-phone:gap-0.5 lookup-phone:ps-2">
            {/* Search icon */}
            <svg
              aria-hidden
              width="19"
              height="19"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              className="shrink-0 text-faint lookup-phone:hidden"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.3-3.3" />
            </svg>

            {/* Input — type="search" gives implicit role="searchbox" */}
            <input
              ref={inputRef}
              data-employee-hero-search-input
              autoFocus={focusOnMount}
              type="search"
              dir={q ? 'auto' : undefined}
              enterKeyHint="search"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t('employees.lookup.placeholder')}
              aria-label={t('employees.lookup.placeholder')}
              aria-controls={showDropdown ? resultsId : undefined}
              autoComplete="off"
              className="min-w-0 flex-1 border-0 bg-transparent font-[inherit] text-base text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden lookup-phone:text-ellipsis [text-align:match-parent]"
            />

            {canClear && (
              <button
                type="button"
                onClick={clearSearch}
                aria-label={t('employees.lookup.clearSearch')}
                title={t('employees.lookup.clearSearch')}
                className="grid h-11 w-11 shrink-0 cursor-pointer place-items-center rounded-full text-muted-foreground transition-colors hover:bg-surface-tinted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lookup-phone:size-[44px]"
              >
                <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
                  <path d="M18 6 6 18M6 6l12 12" />
                </svg>
              </button>
            )}

            {/* Submit button */}
            <Button type="submit" className="min-h-10 shrink-0 pointer-coarse:min-h-11 lookup-phone:size-[44px] lookup-phone:min-h-[44px] lookup-phone:p-0">
              <Search className="hidden size-5 lookup-phone:block" aria-hidden />
              <span className="lookup-phone:sr-only">{t('employees.lookup.searchBtn')}</span>
            </Button>
          </div>

          {/* ── Results dropdown ─────────────────────────────────────── */}
          {showDropdown && (
            <div
              id={resultsId}
              ref={resultsRef}
              role="listbox"
              aria-label={t('employees.lookup.results')}
              className="absolute start-0 end-0 top-[calc(100%+8px)] z-[30] overflow-hidden rounded-2xl border border-border bg-surface text-foreground shadow-[0_24px_60px_-24px_rgba(13,40,69,.55)] lookup-phone:static lookup-phone:mt-2 lookup-phone:shadow-none"
            >
              {/* Header row */}
              {items.length > 0 && (
                <div className="flex justify-between border-b border-hairline px-[18px] pb-2 pt-[10px] text-[11px] font-semibold uppercase tracking-[.1em] text-faint rtl:tracking-normal lookup-phone:flex-wrap lookup-phone:gap-x-2 lookup-phone:text-xs lookup-phone:normal-case lookup-phone:tracking-normal">
                  <span>{t('employees.lookup.results')}</span>
                  <span>{t('employees.lookup.resultCount', { count: items.length })}</span>
                </div>
              )}

              {/* Result rows — capped height so long result sets scroll inside
                  the dropdown instead of stretching past the viewport. */}
              <div className={`max-h-[min(55vh,480px)] overflow-y-auto ${items.length === 1 ? 'lookup-phone:max-h-none' : 'lookup-phone:max-h-[50dvh]'}`}>
              {items.length > 0
                ? items.map((row, idx) => {
                    // Status pill — mirrors EmployeeMobileCard logic
                    const onLeave = onLeaveIds.has(row.id)
                    let pillBg: string
                    let pillFg: string
                    let pillLabel: string
                    if (onLeave) {
                      pillBg = 'var(--warning-soft)'
                      pillFg = 'var(--warning)'
                      pillLabel = t('employees.statusPill.onLeave')
                    } else if (isWorkingStatus(row.status)) {
                      pillBg = 'var(--success-soft)'
                      pillFg = 'var(--success)'
                      pillLabel = t(`employees.status.${row.status}`)
                    } else if (row.status === 'Transferred') {
                      pillBg = 'var(--info-soft)'
                      pillFg = 'var(--info)'
                      pillLabel = statusDetailText(t, row)
                    } else {
                      pillBg = 'var(--surface-tinted)'
                      pillFg = 'var(--text-muted)'
                      pillLabel = statusDetailText(t, row)
                    }

                    // Avatar initials: first 2 digits after the letter
                    const initials = row.id.replace(/^[GT]-?/, '').slice(0, 2)
                    const pos = pickPosition(row, lang)
                    const matches = data?.matches?.[row.id]
                    const name = pickEmployeeName(row, lang)
                    const primaryField = lang.startsWith('ar') && name === row.name_ar ? 'name_ar' : 'name_en'
                    const alternateName = primaryField === 'name_ar' ? row.name_en : row.name_ar
                    const otherMatch = matches?.find(match => match.field === (primaryField === 'name_ar' ? 'name_en' : 'name_ar'))
                    const nameMatch = matches?.find(match => match.field === primaryField) ?? (alternateName === name ? otherMatch : undefined)
                    const alternateMatch = !nameMatch && alternateName !== name ? otherMatch : undefined
                    const numberMatch = matches?.find(match => match.field === 'id')
                    const hasPendingDeparture = isWorkingStatus(row.status) && Boolean(row.pending_status && row.end_date)
                    const nameOverflow = nameMatch ? '[overflow-wrap:anywhere]' : hasPendingDeparture ? '[overflow-wrap:anywhere] sm:truncate' : 'truncate'

                    return (
                      <button
                        key={row.id}
                        type="button"
                        role="option"
                        aria-selected={false}
                        onClick={(event) => selectEmployee(row, event.detail === 0)}
                        className={`flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-[18px] py-[11px] text-start font-[inherit] transition-colors hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary lookup-phone:grid lookup-phone:grid-cols-[auto_minmax(0,1fr)] lookup-phone:gap-x-2 lookup-phone:gap-y-1 lookup-phone:px-3 lookup-phone:wrap-anywhere ${idx > 0 ? 'border-t border-hairline' : ''} ${hasPendingDeparture ? 'flex-wrap sm:flex-nowrap' : ''}`}
                      >
                        {/* Avatar */}
                        <span className="relative flex h-[38px] w-[38px] shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary-soft">
                          {row.has_photo && (
                            <img
                              src={`/api/v1/employees/${encodeURIComponent(row.id)}/photo`}
                              alt=""
                              loading="lazy"
                              className="absolute inset-0 h-full w-full object-cover"
                              onError={(e) => {
                                e.currentTarget.style.display = 'none'
                              }}
                            />
                          )}
                          <span className="relative font-mono text-[12px] font-bold text-primary">
                            {initials}
                          </span>
                        </span>

                        {/* Name + meta */}
                        <span className="min-w-0 flex-1">
                          <span className={`block text-[14.5px] font-semibold text-foreground lookup-phone:overflow-visible lookup-phone:text-sm lookup-phone:whitespace-normal ${nameOverflow}`}>
                            <SearchResultName name={name} match={nameMatch} />
                          </span>
                          {alternateMatch && alternateName && (
                            <span className="mt-0.5 block text-[13px] text-muted-foreground [overflow-wrap:anywhere] lookup-phone:text-xs">
                              <SearchResultName name={alternateName} match={alternateMatch} />
                            </span>
                          )}
                          <span className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground lookup-phone:text-xs">
                            <span>
                              <bdi dir="ltr" className="font-mono text-[11.5px] lookup-phone:text-xs">{markMatchedText(row.id, numberMatch)}</bdi>
                              {numberMatch?.kind === 'wildcard' && <span className="ms-2">{t('employees.lookup.match.id')}</span>}
                            </span>
                            {row.former_ids?.map(id => {
                              const match = matches?.find(candidate => candidate.field === 'former_id' && candidate.former_id === id)
                              return (
                                <span key={id}>
                                  <Trans i18nKey="employees.lookup.formerNumber" components={{ number: <bdi dir="ltr">{markMatchedText(id, match)}</bdi> }} />
                                  {match?.kind === 'wildcard' && <span className="ms-2">{t('employees.lookup.match.formerId')}</span>}
                                </span>
                              )
                            })}
                            {matches?.some(match => match.field === 'passport') && <span>{t('employees.lookup.match.passport')}</span>}
                            {matches?.some(match => match.field === 'uae_id') && <span>{t('employees.lookup.match.uaeId')}</span>}
                            {pos && (
                              <>
                                <span aria-hidden className="text-faint lookup-phone:hidden">·</span>
                                <span className="truncate lookup-phone:overflow-visible lookup-phone:whitespace-normal"><bdi>{pos}</bdi></span>
                              </>
                            )}
                          </span>
                        </span>

                        {/* Put the long pending chip below the name on narrow rows. */}
                        <span className={`flex min-w-0 max-w-[45%] shrink-0 flex-wrap items-center gap-2 lookup-phone:col-start-2 lookup-phone:max-w-full lookup-phone:ps-0 ${hasPendingDeparture ? 'max-sm:max-w-full max-sm:basis-full max-sm:ps-[50px] [&>span:last-child]:ms-0 [&>span:last-child]:min-w-0 [&>span:last-child]:max-w-full [&>span:last-child]:whitespace-normal [&>span:last-child]:[overflow-wrap:anywhere] rtl:[&>span:last-child]:tracking-normal' : ''}`}>
                          <span
                            className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full px-[10px] py-[3px] text-[11.5px] font-bold"
                            style={{ background: pillBg, color: pillFg }}
                          >
                            <span
                              aria-hidden
                              className="h-1.5 w-1.5 shrink-0 rounded-full"
                              style={{ background: pillFg }}
                            />
                            <span className="truncate lookup-phone:overflow-visible lookup-phone:text-xs lookup-phone:whitespace-normal" title={pillLabel}>{pillLabel}</span>
                          </span>
                          <PendingDepartureBadge
                            status={row.status}
                            pendingStatus={row.pending_status}
                            endDate={row.end_date}
                            transferSite={row.transfer_site}
                          />
                        </span>
                      </button>
                    )
                  })
                : isPending ? <p role="status" className="px-[18px] py-3 text-sm text-muted-foreground">{t('common.loading')}</p>
                : isError ? (
                  <div role="alert" className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm text-destructive-text">
                    {t('common.loadError')}
                    <Button type="button" variant="secondary" onClick={() => void refetch()}>{t('common.retry')}</Button>
                  </div>
                )
                : (
                    <div className="px-[18px] py-[22px] text-center text-[13px] text-muted-foreground">
                      {t('employees.lookup.noResults')}
                      {onCreate && (
                        <div className="mt-3">
                          <Button type="button" onClick={onCreate}>{t('employees.lookup.createNew')}</Button>
                        </div>
                      )}
                    </div>
                  )}
              </div>

              {/* Footer */}
              {items.length > 0 && (
                <div className="flex justify-between border-t border-hairline bg-surface-raised px-[18px] py-[9px] text-[12px] text-faint">
                  <span>{Object.values(filters).some(Boolean) ? t('dashboard.widgets.workspace.filteredSearch') : t('employees.lookup.allStatusesShown')}</span>
                </div>
              )}
            </div>
          )}
        </form>
      </div>

      {!compact && children != null && (
        <div className="relative z-[2] mx-auto max-w-[1180px] px-4 md:px-8 lookup-phone:px-[max(.75rem,var(--safe-left),var(--safe-right))]">
          {children}
        </div>
      )}
    </section>
  )
}
