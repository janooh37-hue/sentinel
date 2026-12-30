import { useEffect, useEffectEvent, useId, useMemo, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, MapPin, Search, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { authUsersQuery } from '@/lib/accessQueries'
import { api, apiErrorMessage, type AdminUserRead, type EmployeePlace } from '@/lib/api'
import { chosenEmployees, covers, placeKey, placeOf, placeTree, samePlaces, togglePlace, type PlaceNode } from '@/lib/employeePlaces'
import { unitLabel } from '@/lib/dutyUnits'
import { refuse, useKeptRead } from '@/lib/keptRead'
import { searchKey } from '@/lib/searchKey'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { lostAccess } from '@/pages/employees/useScopedRead'

import { useReportEditState, type EditState } from './editState'

const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

interface FieldProps {
  /** Null is every employee. */
  value: EmployeePlace[] | null
  onChange: (value: EmployeePlace[] | null) => void
  /** Access to the places ended: drop what was chosen and not saved. */
  onRefused: () => void
  /** The employee this account belongs to; always included in the list. */
  employeeId: string | null
  /** The Employees page is not limited, so say so to whoever leaves it on. */
  seesEmployeesPage: boolean
  disabled?: boolean
}

/** Whose names an account may choose: everyone, or the staff of given places of work. */
export function EmployeePlacesField({ value, onChange, onRefused, employeeId, seesEmployeesPage, disabled = false }: FieldProps): React.JSX.Element {
  const { t } = useTranslation()
  const baseId = useId()
  const limited = value !== null
  // Switching to everyone and back keeps the places already picked; nothing else does.
  const [kept, setKept] = useState<EmployeePlace[]>(value ?? [])

  return (
    <section aria-labelledby={`${baseId}-title`} className="flex flex-col gap-2">
      <div>
        <h3 id={`${baseId}-title`} className="text-[0.95em] font-semibold text-foreground">{t('access.places.title')}</h3>
        <p className="mt-0.5 text-[0.8em] leading-relaxed text-muted-foreground">{t('access.places.hint')}</p>
      </div>
      <fieldset disabled={disabled} className="flex flex-col">
        <legend className="sr-only">{t('access.places.title')}</legend>
        {([false, true] as const).map((option) => (
          <label key={String(option)} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
            <input
              type="radio"
              name={baseId}
              checked={limited === option}
              onChange={() => {
                if (value !== null) setKept(value)
                onChange(option ? kept : null)
              }}
              className="h-4 w-4 shrink-0 accent-primary"
            />
            {t(option ? 'access.places.limited' : 'access.places.everyone')}
          </label>
        ))}
      </fieldset>
      {limited ? (
        <PlaceChooser
          value={value}
          onChange={onChange}
          onRefused={() => {
            setKept([])
            onRefused()
          }}
          employeeId={employeeId}
          disabled={disabled}
        />
      ) : null}
      {limited && seesEmployeesPage ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{t('access.places.employeesPage')}</p>
      ) : null}
    </section>
  )
}

function PlaceChooser({ value, onChange, onRefused, employeeId, disabled }: {
  value: EmployeePlace[]
  onChange: (value: EmployeePlace[]) => void
  onRefused: () => void
  employeeId: string | null
  disabled: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const { query: placesQuery, data: offered, failed, refused, refreshFailed } = useKeptRead({
    queryKey: ['employee-places'],
    queryFn: () => api.listPlacesOfWork(),
    staleTime: 60_000,
  })
  const dropDraft = useEffectEvent(onRefused)
  useEffect(() => {
    if (refused) dropDraft()
  }, [refused])
  const tree = useMemo(() => placeTree(offered ?? []), [offered])
  const own = useMemo(() => placeOf(offered ?? [], employeeId), [employeeId, offered])
  const needle = searchKey(query)

  const nameOf = (place: EmployeePlace): string =>
    place.duty_post ?? (place.duty_unit === null ? null : unitLabel(place.duty_unit, t)) ?? t(`employees.site.${place.site}`)
  const fullName = (place: EmployeePlace): string =>
    [t(`employees.site.${place.site}`), unitLabel(place.duty_unit, t), place.duty_post].filter(Boolean).join(' · ')
  const toggle = (place: EmployeePlace): void => onChange(togglePlace(value, place))

  if (failed) {
    return <EmptyState message={t('access.places.loadError')} actionLabel={t('common.retry')} onAction={() => void placesQuery.refetch()} />
  }
  if (!offered) return <Skeleton className="h-48 w-full rounded-xl" />

  const total = chosenEmployees(offered, value, employeeId).size

  // `found`: the search already named a larger place around this one.
  const row = (node: PlaceNode, level: number, found: boolean): React.JSX.Element | null => {
    const { place, count, children } = node
    const key = placeKey(place)
    const hit = found || needle === '' || searchKey(nameOf(place)).includes(needle)
    // A match shows with everything under it; otherwise only its matching parts.
    const inside = children.filter((child) => hit || matches(child, needle, nameOf))
    if (!hit && inside.length === 0) return null
    const chosen = value.some((item) => placeKey(item) === key)
    const included = !chosen && value.some((item) => covers(item, place))
    const expandable = level === 1 && children.length > 0
    const expanded = level === 0 || open.has(key) || (needle !== '' && children.some((child) => matches(child, needle, nameOf)))
    return (
      <li key={key}>
        <div className={cn('flex items-center gap-1', level === 1 && 'ps-5', level === 2 && 'ps-11')}>
          <label className={cn('flex min-h-11 min-w-0 flex-1 items-center gap-2.5 py-1 text-sm', included ? 'text-muted-foreground' : 'cursor-pointer text-foreground')}>
            <input
              type="checkbox"
              checked={chosen || included}
              disabled={disabled || included}
              onChange={() => toggle(place)}
              className="h-4 w-4 shrink-0 accent-primary"
            />
            <bdi dir="auto" className={cn('min-w-0 [overflow-wrap:anywhere]', level === 0 && 'font-semibold')}>{nameOf(place)}</bdi>
            <span className="ms-auto shrink-0 ps-2 text-xs tabular-nums text-muted-foreground">{t('access.places.staff', { count })}</span>
          </label>
          {expandable ? (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={t('access.places.showLocations', { place: nameOf(place) })}
              onClick={() => setOpen((current) => {
                const next = new Set(current)
                if (!next.delete(key)) next.add(key)
                return next
              })}
              className={cn('grid h-11 w-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-surface-tinted', FOCUS)}
            >
              <ChevronDown aria-hidden className={cn('h-4 w-4 transition-transform motion-reduce:transition-none', expanded && 'rotate-180')} />
            </button>
          ) : level === 1 ? <span aria-hidden className="w-11 shrink-0" /> : null}
        </div>
        {expanded && inside.length > 0 ? <ul>{inside.map((child) => row(child, level + 1, hit))}</ul> : null}
      </li>
    )
  }
  const rows = tree.map((node) => row(node, 0, false)).filter(Boolean)

  return (
    <div className="flex flex-col gap-3">
      {refreshFailed ? <DashboardAlert message={t('common.refreshFailed')} onRetry={placesQuery.refetch} /> : null}
      {own !== null && !value.some((place) => covers(place, own)) ? (
        <button
          type="button"
          disabled={disabled}
          onClick={() => toggle(own)}
          className={cn('inline-flex min-h-11 max-w-full items-center gap-2 self-start rounded-lg border border-primary/40 bg-primary-soft px-3 py-1.5 text-start text-sm font-medium text-primary-text', FOCUS)}
        >
          <MapPin aria-hidden className="h-4 w-4 shrink-0" />
          <span className="min-w-0">
            {t('access.places.addOwn')} <bdi dir="auto" className="[overflow-wrap:anywhere]">{fullName(own)}</bdi>
          </span>
        </button>
      ) : null}
      {value.length > 0 ? (
        <ul aria-label={t('access.places.chosen')} className="flex flex-wrap gap-1.5">
          {value.map((place) => (
            <li key={placeKey(place)} className="inline-flex max-w-full items-center gap-1 rounded-lg border border-hairline bg-surface-tinted ps-3 text-sm">
              <bdi dir="auto" className="min-w-0 py-1 [overflow-wrap:anywhere]">{fullName(place)}</bdi>
              <button
                type="button"
                disabled={disabled}
                aria-label={t('access.places.remove', { place: fullName(place) })}
                onClick={() => toggle(place)}
                className={cn('grid h-11 w-11 shrink-0 place-items-center rounded-lg text-muted-foreground hover:text-foreground', FOCUS)}
              >
                <X aria-hidden className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <p role="status" className="text-sm font-medium text-foreground">
        {value.length === 0 && employeeId !== null ? t('access.places.none') : t('access.places.total', { count: total })}
      </p>
      <div className="rounded-xl border border-hairline bg-surface">
        <div className="flex min-h-11 items-center gap-2.5 border-b border-hairline px-3">
          <Search aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" strokeWidth={1.8} />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // This sits inside the create-account form: searching must not submit it.
              if (event.key === 'Enter') event.preventDefault()
            }}
            placeholder={t('access.places.search')}
            aria-label={t('access.places.search')}
            className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </div>
        {rows.length > 0 ? (
          <ul aria-label={t('access.places.list')} className="max-h-80 overflow-y-auto px-3 py-1 [scrollbar-width:thin]">{rows}</ul>
        ) : (
          <p className="px-3 py-4 text-sm text-muted-foreground">{t('common.noResults')}</p>
        )}
      </div>
    </div>
  )
}

function matches(node: PlaceNode, needle: string, nameOf: (place: EmployeePlace) => string): boolean {
  return searchKey(nameOf(node.place)).includes(needle) || node.children.some((child) => matches(child, needle, nameOf))
}

/** The same choice for an existing account, saved on its own. */
export function EmployeePlacesSection({ user, seesEmployeesPage, onEditState }: {
  user: AdminUserRead
  seesEmployeesPage: boolean
  onEditState: (state: EditState) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const { queryKey } = authUsersQuery
  const saved = user.employee_places
  /** `undefined` follows what is saved. */
  const [draft, setDraft] = useState<EmployeePlace[] | null>()
  const dirty = draft !== undefined && !samePlaces(draft, saved)
  if (draft !== undefined && !dirty) setDraft(undefined)
  // A new field for every edit that ended, so it remembers nothing of the last one.
  const [edit, setEdit] = useState(0)
  const endEdit = (): void => {
    setDraft(undefined)
    setEdit((current) => current + 1)
  }
  const mutation = useMutation({
    mutationFn: (places: EmployeePlace[] | null) => api.setEmployeePlaces(user.id, places),
    onSuccess: async (updated) => {
      queryClient.setQueryData(queryKey, (users) => users?.map((item) => (item.id === updated.id ? updated : item)))
      endEdit()
      await queryClient.invalidateQueries({ queryKey })
      toast.success(t('access.places.saved'))
    },
    onError: (error) => {
      toast.error(apiErrorMessage(error))
      if (!lostAccess(error)) return
      endEdit()
      void refuse(queryClient, queryKey, error)
    },
  })
  useReportEditState(mutation.isPending ? 'saving' : dirty ? 'unsaved' : 'clean', onEditState)
  const value = draft === undefined ? saved : draft
  return (
    <div className="mb-5 border-b border-hairline pb-5">
      <EmployeePlacesField
        key={edit}
        value={value}
        onChange={setDraft}
        onRefused={() => setDraft(undefined)}
        employeeId={user.employee_id}
        seesEmployeesPage={seesEmployeesPage}
        disabled={mutation.isPending}
      />
      {dirty || mutation.isPending ? (
        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" disabled={mutation.isPending} onClick={endEdit} className="min-h-11">
            {t('common.cancel')}
          </Button>
          <Button type="button" disabled={mutation.isPending} onClick={() => mutation.mutate(value)} className="min-h-11">
            {t(mutation.isPending ? 'access.places.saving' : 'access.places.save')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** Admins see everyone, and an inmate reporter only ever names themselves. */
// eslint-disable-next-line react-refresh/only-export-components
export function canLimitEmployees(role: AdminUserRead['role']): boolean {
  return role !== 'admin' && role !== 'inmate_reporter'
}
