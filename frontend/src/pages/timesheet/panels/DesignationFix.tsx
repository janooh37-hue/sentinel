import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import type { TimesheetDesignationRead, TimesheetRemoved } from '@/lib/api'

import type { RosterEdge } from '../useTimesheet'
import { saveCheckFix } from './saveCheckFix'

interface Props {
  employeeId: string
  designations: readonly TimesheetDesignationRead[]
  leaving: readonly RosterEdge[]
  removed: readonly TimesheetRemoved[]
  onAssignDesignation: (employeeId: string, designationId: number) => Promise<unknown>
  className: string
}

const SHEETS = ['main', 'drivers'] as const
const MENU_ITEM = 'block w-full rounded-lg px-2 py-1.5 text-start text-sm text-foreground [overflow-wrap:anywhere] hover:bg-surface-tinted focus-visible:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-sm:min-h-11'
const GROUP_LABEL = 'px-2 pb-0.5 pt-1.5 text-xs font-semibold text-muted-foreground'
const MENU_ITEM_SELECTOR = '[role="menuitem"]'

function replacementsFor(
  catalog: readonly TimesheetDesignationRead[],
  removed: readonly TimesheetRemoved[],
  leaving: readonly RosterEdge[],
) {
  const active = new Map(catalog.map((designation) => [designation.id, designation]))
  return [...removed, ...leaving].flatMap((person) => {
    const designation = person.designation_id == null ? undefined : active.get(person.designation_id)
    return designation ? [{
      employeeId: person.employee_id,
      name: person.name_en,
      designationId: designation.id,
      designationName: person.designation_en ?? designation.name_en,
      designationAr: person.designation_ar ?? designation.name_ar,
    }] : []
  })
}

export function DesignationFix({ employeeId, designations, leaving, removed, onAssignDesignation, className }: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const rtl = (document.documentElement.dir || i18n.dir()) === 'rtl'
  const label = t('timesheet.fix.assignDesignation')
  const replacementLabel = t('timesheet.fix.replaceDesignation')
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<'first' | 'last' | null>(null)
  const [pending, setPending] = useState(false)

  const close = useCallback((restore: boolean) => {
    if (restore) trigger.current?.focus({ preventScroll: true })
    setOpen(null)
  }, [])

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
      node.style.maxHeight = `min(18rem, ${height - 16}px)`
      const rect = anchor.getBoundingClientRect()
      const size = node.getBoundingClientRect()
      const raw = rtl ? rect.right - size.width : rect.left
      const x = Math.max(left + 8, Math.min(raw, left + width - size.width - 8))
      const below = rect.bottom + 6
      const limit = top + height - size.height - 8
      const above = rect.top - size.height - 6
      const y = below <= limit ? below : Math.max(top + 8, Math.min(above, limit))
      // Like NationalityPicker, translate from .ts-popover's logical origin.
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
    const node = popover.current
    if (!open || !node) return
    const items = node.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR)
    const first = items.item(open === 'last' ? items.length - 1 : 0)
    const focus = first ?? node
    focus.focus()
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return
      if (!node.contains(event.target) && !trigger.current?.contains(event.target)) close(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [close, open])

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const key = event.key
    if (key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (key === 'Tab') {
      // Resume tab order from the trigger, not from the portal at the end of body.
      close(true)
      return
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
    event.preventDefault()
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR))
    if (items.length === 0) return
    const here = items.findIndex((item) => item === document.activeElement)
    const last = items.length - 1
    const next = key === 'Home' ? 0 : key === 'End' ? last
      : key === 'ArrowDown' ? (here + 1) % items.length : here <= 0 ? last : here - 1
    items[next].focus()
  }

  const pick = async (designationId: number): Promise<void> => {
    const anchor = trigger.current
    if (!anchor) return
    close(true)
    setPending(true)
    try {
      await saveCheckFix(anchor, () => onAssignDesignation(employeeId, designationId))
    } catch {
      // The page reports the refusal; the check remains available.
    } finally {
      setPending(false)
    }
  }

  const catalog = open ? designations.filter((designation) => designation.active) : []
  const replacements = open ? replacementsFor(catalog, removed, leaving) : []
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open !== null}
        aria-controls={open ? id : undefined}
        aria-busy={pending}
        aria-disabled={pending}
        className={className}
        onClick={() => {
          if (!pending) setOpen(open ? null : 'first')
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          if (!pending) setOpen(event.key === 'ArrowUp' ? 'last' : 'first')
        }}
      >
        {pending ? t('common.saving') : label}
      </button>
      {open && createPortal(
        <div
          ref={popover}
          id={id}
          role="menu"
          aria-label={label}
          aria-describedby={catalog.length === 0 ? `${id}-empty` : undefined}
          tabIndex={-1}
          dir={rtl ? 'rtl' : 'ltr'}
          onKeyDown={onKeyDown}
          className="ts-popover w-72 overflow-y-auto overscroll-contain rounded-xl border border-border bg-surface p-1.5 shadow-lg"
        >
          {catalog.length === 0 && (
            <p id={`${id}-empty`} className="px-2 py-1 text-sm text-muted-foreground">
              {t('timesheet.fix.noDesignations')}
            </p>
          )}
          {replacements.length > 0 && (
            <div role="group" aria-label={replacementLabel}>
              <p aria-hidden className={GROUP_LABEL}>{replacementLabel}</p>
              {replacements.map((person) => (
                <button
                  key={person.employeeId}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  className={MENU_ITEM}
                  onClick={() => { void pick(person.designationId) }}
                >
                  <bdi dir="ltr" lang="en">{person.name}</bdi>
                  {' · '}
                  <bdi dir="ltr" lang="en">{person.designationName}</bdi>
                  {ar && <bdi dir="rtl" lang="ar" className="block text-xs text-muted-foreground">{person.designationAr}</bdi>}
                </button>
              ))}
            </div>
          )}
          {SHEETS.map((sheet) => {
            const options = catalog.filter((designation) => designation.sheet === sheet)
            if (options.length === 0) return null
            const groupLabel = t(sheet === 'main' ? 'timesheet.sheetMain' : 'timesheet.sheetDrivers')
            return (
              <div key={sheet} role="group" aria-label={groupLabel}>
                <p aria-hidden className={GROUP_LABEL}>{groupLabel}</p>
                {options.map((designation) => (
                  <button
                    key={designation.id}
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={MENU_ITEM}
                    onClick={() => { void pick(designation.id) }}
                  >
                    <bdi dir="ltr" lang="en">{designation.name_en}</bdi>
                    {ar && <bdi dir="rtl" lang="ar" className="block text-xs text-muted-foreground">{designation.name_ar}</bdi>}
                  </button>
                ))}
              </div>
            )
          })}
        </div>,
        document.body,
      )}
    </>
  )
}
