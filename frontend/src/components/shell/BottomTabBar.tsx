import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import { BookText, Car, FilePlus2, Grip, LayoutDashboard, Minus, Pencil } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { NavLink, useNavigate } from 'react-router-dom'

import { useSwipeDownDismiss } from '@/lib/useSwipeDownDismiss'
import { cn } from '@/lib/utils'
import { AuthContext } from '@/lib/authContext'
import { useCapabilities } from '@/lib/useCapabilities'
import { prefetchRouteForPath } from '@/lib/prefetchRoute'
import { scopedDestinations, scopedRoleOf } from '@/lib/scopedRole'
import type { ScopedRoleName } from '@/lib/api'

import {
  DEFAULT_SLOT_IDS,
  SECTION_ENTRIES,
  SIGNAL_ENTRIES,
  entryById,
  isApprovalsSignalAvailable,
  isNavEntryAllowed,
  loadSlotIds,
  placeEntry,
  resetSlot,
  saveSlotIds,
  type DockEntry,
} from './navCustomization'
import { useWaitingSignals } from './useWaitingSignals'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import { NAV_ITEMS, type NavItem } from './navItems'

interface DockSlotVisualProps {
  Icon: LucideIcon
  label: string
  count: number
  active?: boolean
  selected?: boolean
}

function DockSlotVisual({ Icon, label, count, active = false, selected = false }: DockSlotVisualProps): React.JSX.Element {
  return (
    <>
      <span
        className={cn(
          'relative inline-flex h-8 w-11 items-center justify-center rounded-[14px] transition-colors motion-reduce:transition-none',
          active ? 'bg-primary text-primary-foreground' : 'bg-transparent text-muted-foreground',
          selected && 'ring-2 ring-primary ring-offset-2 ring-offset-surface',
        )}
      >
        <Icon className="h-[19px] w-[19px]" strokeWidth={1.8} aria-hidden />
        {count > 0 && (
          <span
            aria-hidden
            className="absolute -top-1 -end-[7px] inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-mono font-semibold leading-none text-white tabular-nums"
          >
            {count}
          </span>
        )}
      </span>
      <span
        title={label}
        className={cn(
          'w-full truncate text-center text-[11px] font-medium leading-tight',
          active ? 'text-primary-text' : 'text-muted-foreground',
        )}
      >
        {label}
      </span>
    </>
  )
}

interface EntryPickerProps {
  entry: DockEntry
  label: string
  count: number
  placed: boolean
  onSelect: (entryId: string) => void
}

function EntryPicker({ entry, label, count, placed, onSelect }: EntryPickerProps): React.JSX.Element {
  const Icon = entry.Icon
  const isSignal = entry.kind === 'signal'

  return (
    <button
      type="button"
      aria-pressed={placed}
      onClick={() => onSelect(entry.id)}
      onPointerEnter={() => prefetchRouteForPath(entry.to)}
      className={cn(
        'flex min-w-0 flex-col items-center gap-1 rounded-xl p-1 text-center transition-colors motion-reduce:transition-none',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface',
        'hover:bg-surface-tinted',
        placed && 'ring-1 ring-primary/35',
      )}
    >
      <span
        className={cn(
          'relative inline-flex h-[34px] w-[34px] items-center justify-center rounded-[10px]',
          isSignal ? 'bg-accent-soft text-accent' : 'bg-surface-tinted text-primary',
        )}
      >
        <Icon className="h-4 w-4" strokeWidth={1.8} aria-hidden />
        {isSignal && count > 0 && (
          <span
            aria-hidden
            className="absolute -top-1 -end-[7px] inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-mono font-semibold leading-none text-white tabular-nums"
          >
            {count}
          </span>
        )}
      </span>
      <span className="line-clamp-2 w-full text-[11px] font-medium leading-tight text-foreground [overflow-wrap:anywhere]">
        {label}
      </span>
    </button>
  )
}

export function BottomTabBar(): React.JSX.Element {
  const user = useContext(AuthContext)?.user ?? null
  const role = scopedRoleOf(user)
  return role
    ? <ScopedRoleBottomTabBar role={role} />
    : <CustomizableBottomTabBar />
}

function ScopedRoleBottomTabBar({ role }: { role: ScopedRoleName }): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const entryByDestination: Record<string, Pick<NavItem, 'key' | 'Icon'>> = {
    '/': { key: 'nav.dashboard', Icon: LayoutDashboard },
    '/services': { key: role === 'inmate_reporter' ? 'nav.inmateReport' : 'nav.services', Icon: FilePlus2 },
    '/books': { key: 'nav.records', Icon: BookText },
    '/vehicles': { key: 'nav.vehicles', Icon: Car },
  }
  // The same capability gate the top nav and drawer apply to these destinations.
  const entries = scopedDestinations(role, has)
    .filter((to) => {
      const item = NAV_ITEMS.find((navItem) => navItem.to === to)
      return !item || isNavEntryAllowed(item, has)
    })
    .map((to) => ({
      to,
      labelKey: entryByDestination[to]!.key,
      Icon: entryByDestination[to]!.Icon,
    }))

  return (
    <nav
      aria-label={t('nav.menu')}
      className="fixed inset-x-0 bottom-0 z-40 flex min-h-[var(--mobile-dock-h)] items-stretch border-t border-border/80 bg-surface/95 px-[max(0.25rem,var(--safe-left),var(--safe-right))] pt-1 pb-[calc(0.25rem+var(--safe-bottom))] backdrop-blur-xl"
    >
      {entries.map(({ to, labelKey, Icon }) => (
        <NavLink
          key={to}
          to={to}
          end={to === '/'}
          aria-label={t(labelKey)}
          onPointerEnter={() => prefetchRouteForPath(to)}
          onFocus={() => prefetchRouteForPath(to)}
          className="flex min-w-0 flex-1 flex-col items-center gap-px px-1 active:scale-95 transition-transform motion-reduce:transform-none text-foreground [-webkit-touch-callout:none] select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          {({ isActive }) => (
            <DockSlotVisual Icon={Icon} label={t(labelKey)} count={0} active={isActive} />
          )}
        </NavLink>
      ))}
    </nav>
  )
}

function CustomizableBottomTabBar(): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const navigate = useNavigate()
  const signals = useWaitingSignals(true)
  const { data: approvalSummary } = useApprovalSummary()
  const approvalsAvailable = isApprovalsSignalAvailable(approvalSummary)
  const [slotIds, setSlotIds] = useState(loadSlotIds)
  const [sheet, setSheet] = useState<'closed' | 'browse' | 'edit'>('closed')
  const [selectedSlot, setSelectedSlot] = useState<number | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const isEditing = sheet === 'edit'

  const closeSheet = useCallback(() => {
    setSheet('closed')
    setSelectedSlot(null)
  }, [])

  const swipe = useSwipeDownDismiss(closeSheet)
  const sheetOpen = sheet !== 'closed'
  useEffect(() => {
    if (!sheetOpen) return
    // Main owns nested page/PTR scrollers; preserve each inline value on dismissal.
    const main = document.getElementById('main-content')
    const targets = [document.body, ...(main ? [main, ...main.querySelectorAll<HTMLElement>('*')] : [])]
      .filter((element) => element === document.body || element === main ||
        element.hasAttribute('data-ptr-scroller') || /auto|scroll/.test(getComputedStyle(element).overflowY))
    const previous = targets.map((element) => [element, element.style.overflow] as const)
    targets.forEach((element) => { element.style.overflow = 'hidden' })
    return () => { previous.forEach(([element, overflow]) => { element.style.overflow = overflow }) }
  }, [sheetOpen])

  // Composes the static capability gate with the assignment-aware approvals
  // check — `sig:approvals` carries no static `cap`, so it passes
  // `isNavEntryAllowed` unconditionally; this is what actually gates it.
  const entryAllowed = useCallback(
    (entry: DockEntry): boolean =>
      isNavEntryAllowed(entry, has) && (entry.id !== 'sig:approvals' || approvalsAvailable),
    [has, approvalsAvailable],
  )

  const renderedSlots = (() => {
    const used = new Set<string>()
    const allowedSections = SECTION_ENTRIES.filter(entryAllowed)
    return slotIds.flatMap((slotId, index) => {
      const requested = entryById(slotId)
      const preferred = entryById(DEFAULT_SLOT_IDS[index] ?? '')
      const entry =
        requested && entryAllowed(requested) && !used.has(requested.id)
          ? requested
          : [preferred, ...allowedSections].find(
              (candidate) =>
                candidate != null &&
                entryAllowed(candidate) &&
                !used.has(candidate.id),
            )
      if (!entry) return []
      used.add(entry.id)
      return [{ entry, sourceSlotIndex: index }]
    })
  })()

  const countFor = useCallback(
    (entry: DockEntry): number => (entry.signal ? (signals[entry.signal] ?? 0) : 0),
    [signals],
  )

  const placeSelectedEntry = (entryId: string): void => {
    if (selectedSlot === null) return

    setSlotIds((current) => {
      const next = placeEntry(current, selectedSlot, entryId)
      saveSlotIds(next)
      return next
    })
  }

  const navigateToEntry = (entryId: string): void => {
    const entry = entryById(entryId)
    if (entry) navigate(entry.to)
    closeSheet()
  }

  const restoreSlot = (slotIndex: number): void => {
    setSlotIds((current) => {
      const next = resetSlot(current, slotIndex)
      saveSlotIds(next)
      return next
    })
  }

  const availableSections = SECTION_ENTRIES.filter(entryAllowed)
  const availableSignals = SIGNAL_ENTRIES.filter(entryAllowed)

  return (
    // modal={false}: a modal dialog sets pointer-events:none on <body>, which would
    // kill the edit-mode dock (slot selection + reset handles) and the More button's
    // own toggle tap, both of which live outside the portal. Non-modal keeps the dock
    // interactive; onInteractOutside below stops dock taps from closing the sheet.
    <RadixDialog.Root open={sheet !== 'closed'} modal={false} onOpenChange={(open) => !open && closeSheet()}>
      <nav
        ref={navRef}
        aria-label={t('nav.menu')}
        onContextMenu={(event) => event.preventDefault()}
        className={cn(
          // Visibility follows App’s px breakpoint; the bottom inset belongs to the bar.
          'fixed inset-x-0 bottom-0 flex min-h-[var(--mobile-dock-h)] items-stretch border-t border-border/80 bg-surface/95 px-[max(0.25rem,var(--safe-left),var(--safe-right))] pt-1 pb-[calc(0.25rem+var(--safe-bottom))] backdrop-blur-xl',
          sheet !== 'closed' ? 'z-50' : 'z-40',
        )}
      >
        {renderedSlots.map(({ entry, sourceSlotIndex }, renderedIndex) => {
          const label = t(entry.labelKey)
          const count = countFor(entry)
          const rotation = renderedIndex % 2 === 0 ? 'motion-safe:-rotate-[2.2deg]' : 'motion-safe:rotate-[2.2deg]'

          return (
            <div
              key={`${sourceSlotIndex}:${entry.id}`}
              data-slot-index={sourceSlotIndex}
              data-entry-id={entry.id}
              className={cn(
                'relative flex min-w-0 flex-1 justify-center',
                isEditing && `${rotation} motion-reduce:transform-none`,
              )}
            >
              {isEditing ? (
                <button
                  type="button"
                  aria-label={label}
                  onClick={() => setSelectedSlot(sourceSlotIndex)}
                  className="flex min-w-0 flex-1 flex-col items-center gap-px px-1 active:scale-95 transition-transform motion-reduce:transform-none text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <DockSlotVisual
                    Icon={entry.Icon}
                    label={label}
                    count={count}
                    selected={selectedSlot === sourceSlotIndex}
                  />
                </button>
              ) : (
                <NavLink
                  to={entry.to}
                  end={entry.to === '/'}
                  aria-label={label}
                  onPointerEnter={() => prefetchRouteForPath(entry.to)}
                  onFocus={() => prefetchRouteForPath(entry.to)}
                  onClick={() => sheet !== 'closed' && closeSheet()}
                  className="flex min-w-0 flex-1 flex-col items-center gap-px px-1 active:scale-95 transition-transform motion-reduce:transform-none text-foreground [-webkit-touch-callout:none] select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  {({ isActive }) => <DockSlotVisual Icon={entry.Icon} label={label} count={count} active={isActive} />}
                </NavLink>
              )}
              {isEditing && (
                <button
                  type="button"
                  aria-label={t('nav.customize.reset')}
                  onClick={() => restoreSlot(sourceSlotIndex)}
                  className="absolute -top-1.5 end-0 inline-flex h-7 w-7 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] items-center justify-center text-primary-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-surface motion-reduce:transition-none"
                >
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-primary shadow-sm"><Minus className="h-2.5 w-2.5" strokeWidth={1.8} aria-hidden /></span>
                </button>
              )}
            </div>
          )
        })}
        <div className="relative flex min-w-0 flex-1 justify-center">
          <button
            type="button"
            aria-label={t('nav.tools.more')}
            aria-haspopup="dialog"
            aria-expanded={sheet !== 'closed'}
            onClick={() => (sheet === 'closed' ? setSheet('browse') : closeSheet())}
            className="flex min-w-0 flex-1 flex-col items-center gap-px px-1 active:scale-95 transition-transform motion-reduce:transform-none text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <DockSlotVisual Icon={Grip} label={t('nav.tools.more')} count={0} active={sheet !== 'closed'} />
          </button>
        </div>
      </nav>

      <RadixDialog.Portal>
        {sheet !== 'closed' && (
          <div
            aria-hidden
            onClick={closeSheet}
            className="fixed inset-0 z-40 touch-none bg-primary/35 backdrop-blur-[2px] animate-in fade-in-0 duration-200 motion-reduce:animate-none"
          />
        )}
        <RadixDialog.Content
          aria-describedby={undefined}
          onInteractOutside={(event) => {
            // Taps on the dock are part of the sheet's own interaction (slot editing,
            // or the More toggle itself), not a dismissal.
            if (navRef.current?.contains(event.target as Node)) event.preventDefault()
          }}
          className="bottom-sheet fixed inset-x-0 bottom-[var(--mobile-dock-h)] z-50 max-h-[calc(100dvh-var(--mobile-dock-h)-var(--safe-top)-1rem)] overflow-y-auto overscroll-contain rounded-t-2xl bg-surface shadow-2xl focus-visible:outline-none"
        >
          <div {...swipe} className="touch-none">
            <span aria-hidden className="mx-auto mt-2.5 block h-1 w-10 rounded-full bg-hairline" />
            <header className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3">
              <RadixDialog.Title className="text-[0.95em] font-semibold text-foreground">
                {t(isEditing ? 'nav.customize.title' : 'nav.tools.title')}
              </RadixDialog.Title>
              {isEditing ? (
                <RadixDialog.Close asChild>
                  <button
                    type="button"
                    className="rounded-full bg-primary-soft px-3 py-1.5 text-[0.78em] font-semibold text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface motion-reduce:transition-none"
                  >
                    {t('nav.customize.done')}
                  </button>
                </RadixDialog.Close>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSheet('edit')
                    setSelectedSlot(0)
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full bg-primary-soft px-3 py-1.5 text-[0.78em] font-semibold text-primary transition-colors hover:bg-primary/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface motion-reduce:transition-none"
                >
                  <Pencil className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden />
                  {t('nav.customize.edit')}
                </button>
              )}
            </header>
          </div>
          <div className="space-y-5 px-5 py-4">
            {isEditing && <p className="text-[0.78em] text-muted-foreground">{t('nav.customize.hint')}</p>}
            {availableSections.length > 0 && (
              <section aria-labelledby="dock-sections-title">
                <h3 id="dock-sections-title" className="mb-2 text-[0.75em] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t('nav.customize.sections')}
                </h3>
                <div className="grid grid-cols-4 gap-x-2 gap-y-3">
                  {availableSections.map((entry) => (
                    <EntryPicker
                      key={entry.id}
                      entry={entry}
                      label={t(entry.labelKey)}
                      count={0}
                      placed={isEditing && slotIds.includes(entry.id)}
                      onSelect={isEditing ? placeSelectedEntry : navigateToEntry}
                    />
                  ))}
                </div>
              </section>
            )}
            {availableSignals.length > 0 && (
              <section aria-labelledby="dock-signals-title">
                <h3 id="dock-signals-title" className="mb-2 text-[0.75em] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                  {t('nav.customize.signals')}
                </h3>
                <div className="grid grid-cols-4 gap-x-2 gap-y-3">
                  {availableSignals.map((entry) => (
                    <EntryPicker
                      key={entry.id}
                      entry={entry}
                      label={t(entry.labelKey)}
                      count={countFor(entry)}
                      placed={isEditing && slotIds.includes(entry.id)}
                      onSelect={isEditing ? placeSelectedEntry : navigateToEntry}
                    />
                  ))}
                </div>
              </section>
            )}
          </div>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}
