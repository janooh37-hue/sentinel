import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { api } from '@/lib/api'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'

const searchText = (value: string): string =>
  value.normalize('NFD').replace(/[.\p{M}\u0640]/gu, '').toLowerCase().trim()

export const EDIT_EMPLOYEES_CAP = 'employees.edit'

const actionClass =
  'inline-block max-w-full rounded-sm font-semibold text-primary underline underline-offset-2 hover:text-primary-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring'

type Props = { employeeId: string; compact?: boolean }

/** The same profile action in the grid and the dock's employee preview. */
export function MissingNationality({ employeeId, compact = false }: Props): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const className = cn(actionClass, !compact && 'py-1 max-sm:min-h-11 max-sm:content-center')
  if (has(EDIT_EMPLOYEES_CAP)) {
    return <NationalityPicker employeeId={employeeId} compact={compact} className={className} />
  }
  const label = t('timesheet.nationality.profile')
  return (
    <Link
      data-ts-nationality
      to={`/employees/${encodeURIComponent(employeeId)}`}
      aria-label={label}
      title={label}
      className={className}
    >
      {compact ? t('timesheet.nationality.profileShort') : label}
    </Link>
  )
}

export function NationalityRepairHint(): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  return (
    <span className="min-w-0 text-muted-foreground">
      {has(EDIT_EMPLOYEES_CAP)
        ? t('timesheet.nationality.fixHint')
        : t('timesheet.nationality.askEditorHint')}
    </span>
  )
}

export function NationalityPicker({ employeeId, compact, className }: Props & { className: string }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const rtl = (document.documentElement.dir || i18n.dir()) === 'rtl'
  const label = t('timesheet.nationality.choose')
  const dialogId = useId()
  const listId = `${dialogId}-countries`
  const optionId = (code: string) => `${listId}-${code}`
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [cursor, setCursor] = useState(-1)
  const qc = useQueryClient()
  const catalog = useQuery({
    queryKey: ['employee-nationalities'],
    queryFn: () => api.listEmployeeNationalities(),
    staleTime: Infinity,
    enabled: open,
  })
  const { data } = catalog
  const countries = useMemo(() => {
    const needle = searchText(search)
    if (!needle) return data
    return data?.filter(({ label_en, label_ar, aliases }) =>
      searchText(label_en).includes(needle) ||
      searchText(label_ar).includes(needle) ||
      aliases.some((alias) => searchText(alias).includes(needle)),
    )
  }, [data, search])
  const activeId = countries?.[cursor] ? optionId(countries[cursor].code) : undefined

  const close = useCallback((restore: boolean) => {
    if (restore) trigger.current?.focus({ preventScroll: true })
    setOpen(false)
  }, [])

  const save = useMutation({
    mutationFn: (nationality: string) => api.updateEmployee(employeeId, { nationality }),
    onSuccess: () => {
      const focused = document.activeElement
      if (focused === trigger.current || popover.current?.contains(focused)) {
        // A successful refresh replaces the trigger with text. Leave focus on
        // the value's container, not on a button that is about to unmount.
        trigger.current?.closest<HTMLElement>('[data-ts-nationality-field]')?.focus({ preventScroll: true })
      }
      close(false)
      void qc.invalidateQueries({ queryKey: ['employee-detail', employeeId] })
      void qc.invalidateQueries({ queryKey: ['employees'] })
      return qc.invalidateQueries({ queryKey: ['timesheet'] })
    },
    onError: () => toast.error(t('timesheet.nationality.saveError')),
  })

  useLayoutEffect(() => {
    const node = popover.current
    const anchor = trigger.current
    if (!open || !node || !anchor) return
    const viewport = window.visualViewport
    const place = () => {
      const left = viewport?.offsetLeft ?? 0
      const top = viewport?.offsetTop ?? 0
      const width = viewport?.width ?? window.innerWidth
      const height = viewport?.height ?? window.innerHeight
      node.style.maxWidth = `${width - 16}px`
      node.style.maxHeight = `${height - 16}px`
      const rect = anchor.getBoundingClientRect()
      const size = node.getBoundingClientRect()
      const raw = rtl ? rect.right - size.width : rect.left
      const x = Math.max(left + 8, Math.min(raw, left + width - size.width - 8))
      const below = rect.bottom + 6
      const limit = top + height - size.height - 8
      const above = rect.top - size.height - 6
      const y = below <= limit ? below : Math.max(top + 8, Math.min(above, limit))
      // As in DesignationPicker, undo the logical origin before applying a
      // physical translation. The visual bounds also account for phone keyboards.
      const origin = rtl ? document.documentElement.clientWidth - size.width : 0
      node.style.transform = `translate3d(${x - origin}px, ${y}px, 0)`
    }
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && node.contains(event.target))) place()
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(node)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', place)
    viewport?.addEventListener('resize', place)
    viewport?.addEventListener('scroll', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', place)
      viewport?.removeEventListener('resize', place)
      viewport?.removeEventListener('scroll', place)
    }
  }, [open, rtl])

  useEffect(() => {
    if (!open) return
    input.current?.focus({ preventScroll: true })
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!popover.current?.contains(event.target) && !trigger.current?.contains(event.target)) close(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [close, open])

  useLayoutEffect(() => {
    if (open && activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId, open])

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key === 'Tab') {
      // Resume tab order from the trigger, not from the portal at the end of body.
      close(true)
      return
    }
    if (save.isPending || event.ctrlKey || event.metaKey || event.altKey || !countries?.length) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const count = countries.length
      setCursor((index) => event.key === 'ArrowDown' ? (index + 1) % count : index <= 0 ? count - 1 : index - 1)
    } else if (event.key === 'Enter' && countries[cursor]) {
      event.preventDefault()
      save.mutate(countries[cursor].label_ar)
    }
  }

  const triggerLabel = !compact && save.isPending && !open ? t('common.saving') : label

  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-ts-nationality
        aria-label={triggerLabel}
        title={triggerLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? dialogId : undefined}
        aria-busy={save.isPending}
        aria-disabled={save.isPending && !open}
        onClick={() => {
          if (open) close(false)
          else if (!save.isPending) {
            setSearch('')
            setCursor(-1)
            setOpen(true)
          }
        }}
        className={cn(className, 'aria-disabled:cursor-wait aria-disabled:opacity-60')}
      >
        {compact ? t('timesheet.nationality.chooseShort') : triggerLabel}
      </button>
      {open && createPortal(
        <div
          ref={popover}
          id={dialogId}
          role="dialog"
          aria-label={label}
          dir={rtl ? 'rtl' : 'ltr'}
          className="ts-popover flex w-72 flex-col gap-1.5 rounded-xl border border-border bg-surface p-1.5 shadow-lg"
        >
          <input
            ref={input}
            role="combobox"
            aria-label={t('timesheet.nationality.search')}
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={activeId}
            autoComplete="off"
            dir="auto"
            placeholder={t('timesheet.nationality.search')}
            readOnly={save.isPending}
            value={search}
            onChange={(event) => {
              setSearch(event.target.value)
              setCursor(-1)
            }}
            onKeyDown={onKeyDown}
            className="min-h-11 w-full shrink-0 rounded-lg border border-border-strong bg-surface-raised px-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-8"
          />
          {save.isPending ? (
            <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{t('common.saving')}</p>
          ) : catalog.isPending ? (
            <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{t('common.loading')}</p>
          ) : catalog.isError ? (
            <p role="alert" className="px-2 py-1 text-xs text-destructive-text">{t('timesheet.nationality.loadError')}</p>
          ) : countries?.length === 0 ? (
            <p role="status" className="px-2 py-1 text-xs text-muted-foreground">{t('timesheet.nationality.empty')}</p>
          ) : null}
          <div
            id={listId}
            role="listbox"
            aria-label={label}
            aria-busy={catalog.isPending || save.isPending}
            className="max-h-56 min-h-0 overflow-y-auto overscroll-contain"
          >
            {countries?.map((country, index) => (
              <button
                key={country.code}
                id={optionId(country.code)}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={index === cursor}
                disabled={save.isPending}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => save.mutate(country.label_ar)}
                className="grid min-h-11 w-full content-center gap-0.5 rounded-lg px-2 py-1 text-start text-sm text-foreground hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring aria-selected:bg-primary-soft disabled:cursor-wait disabled:opacity-60 md:min-h-0"
              >
                <bdi lang={ar ? 'ar' : 'en'} className="font-medium">{ar ? country.label_ar : country.label_en}</bdi>
                <bdi lang={ar ? 'en' : 'ar'} className="text-xs text-muted-foreground">{ar ? country.label_en : country.label_ar}</bdi>
              </button>
            ))}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
