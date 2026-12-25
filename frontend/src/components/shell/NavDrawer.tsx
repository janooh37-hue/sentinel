import { AlarmClock, Bug, CalendarClock, CalendarRange, ChartColumn, Clock, GraduationCap,
  Inbox, MapPin, Network, Search, Settings, ShieldCheck, X } from 'lucide-react'
import { useContext, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { NavLink } from 'react-router-dom'

import { FeedbackEntry } from '@/components/feedback/FeedbackEntry'
import { Input } from '@/components/ui/input'
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { AuthContext } from '@/lib/authContext'
import { searchKey } from '@/lib/searchKey'
import { prefetchRouteForPath } from '@/lib/prefetchRoute'
import { scopedDestinations, scopedRoleOf } from '@/lib/scopedRole'
import { useApprovalSummary } from '@/lib/useApprovalSummary'
import { TRAINING_PATH, TRAINING_VIEW_CAP } from '@/lib/training'
import { useCapabilities } from '@/lib/useCapabilities'
import { ATTENDANCE_ROSTER_CAPS } from '@/lib/workforceAttendance'

import { AaSlider } from './AaSlider'
import { BrandWordmark } from './BrandWordmark'
import { LanguageToggle } from './LanguageToggle'
import { isApprovalsSignalAvailable, isNavEntryAllowed, SIGNAL_ENTRIES } from './navCustomization'
import { NAV_ITEMS, type NavItem } from './navItems'
import { ThemeToggle } from './ThemeToggle'
import { useChromePrefs } from './useChromePrefs'

interface NavDrawerProps {
  open: boolean
  onOpenChange: (next: boolean) => void
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  desktop?: boolean
}

type Destination = Omit<NavItem, 'group'>

const workforce: Destination[] = [
  { to: '/employees/attendance', key: 'employees.sectionTabs.attendance', Icon: Clock, caps: ATTENDANCE_ROSTER_CAPS },
  { to: '/employees/timesheet', key: 'employees.sectionTabs.timesheet', Icon: CalendarRange, cap: 'timesheet.view' },
  { to: '/absences', key: 'absences.title', Icon: CalendarClock, cap: 'leaves.view' },
  { to: TRAINING_PATH, key: 'training.title', Icon: GraduationCap, cap: TRAINING_VIEW_CAP },
  { to: '/employees/org-tree', key: 'employees.sectionTabs.orgTree', Icon: Network, cap: 'employees.view' },
  { to: '/duty-locations', key: 'employees.sectionTabs.dutyLocations', Icon: MapPin, caps: ['documents.generate', 'documents.duty_transfer'] },
  { to: '/employees/company-stats', key: 'employees.sectionTabs.companyStats', Icon: ChartColumn, caps: ATTENDANCE_ROSTER_CAPS },
]
const admin: Destination[] = [
  { to: '/settings', key: 'nav.settings', Icon: Settings, cap: 'settings.view' },
  { to: '/access-requests', key: 'access.title', Icon: ShieldCheck, cap: 'users.manage' },
  { to: '/debug', key: 'debug.title', Icon: Bug, cap: 'system.admin' },
]
const paperwork: Destination[] = [
  { to: '/scan-inbox', key: 'scanInbox.pageTitle', Icon: Inbox, cap: 'documents.scan' },
  { to: '/expiry', key: 'expiry.title', Icon: AlarmClock, cap: 'expiry.view' },
]

function Preferences({ scoped }: { scoped: boolean }) {
  const { fontScale, theme, setFontScale, setTheme } = useChromePrefs(scoped)
  return (
    <div className="mt-auto flex flex-col gap-4 border-t border-border px-4 py-4 @max-[200px]:px-2">
      <AaSlider value={fontScale} onChange={setFontScale} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <LanguageToggle />
        <ThemeToggle value={theme} onChange={setTheme} />
      </div>
    </div>
  )
}

function Sections({ approvals = false, close, desktop }: { approvals?: boolean; close: () => void; desktop: boolean }) {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const role = scopedRoleOf(useContext(AuthContext)?.user)
  const [search, setSearch] = useState('')
  const term = searchKey(search)
  const nav = useRef<HTMLElement>(null)
  const groups: [string, readonly Destination[]][] = role ? [
    ['', NAV_ITEMS.filter(item => scopedDestinations(role, has).includes(item.to))],
  ] : [
    ['', NAV_ITEMS.filter(item => item.group === 'desk')],
    ['nav.documentWork', [
      ...SIGNAL_ENTRIES.filter(entry => (approvals && entry.signal === 'approvals') || entry.signal === 'scanback')
        .map(entry => ({ ...entry, key: entry.labelKey })),
      ...paperwork,
    ]],
    ['nav.operations', NAV_ITEMS.filter(item => item.group === 'operations')],
    ['nav.staffWork', workforce],
    ['nav.administration', admin],
  ]
  const visible = groups.map(([heading, entries]) => ({
    heading,
    entries: entries.filter(item => isNavEntryAllowed(item, has, !!role) && (!term || searchKey(t(item.key)).includes(term))),
  })).filter(group => group.entries.length)

  return (
    <>
      {!role && (
        <div className="relative mx-4 mt-3 @max-[200px]:mx-2">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            type="search"
            className="ps-9"
            aria-label={t('nav.searchSections')}
            placeholder={t('nav.searchSections')}
            value={search}
            onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                nav.current?.querySelector('a')?.focus()
              } else if (event.key === 'Enter' && term) {
                nav.current?.querySelector('a')?.click()
              }
            }}
          />
        </div>
      )}
      <nav ref={nav} aria-label={t('nav.menu')} className="flex flex-col gap-3 px-3 py-3 @max-[200px]:px-1.5">
        {!visible.length && <p role="status" className="px-3 py-5 text-sm text-muted-foreground">{t('common.noResults')}</p>}
        {visible.map(({ heading, entries }) => (
          <div key={heading} className="flex flex-col gap-0.5">
            {heading && <h3 className="border-t px-3 pb-1 pt-3 text-sm font-semibold text-muted-foreground">{t(heading)}</h3>}
            {entries.map(({ to, key, Icon }) => (
              <NavLink
                key={to}
                to={to}
                end={to === '/' || to === '/employees' || to === '/books'}
                onClick={close}
                onPointerEnter={() => prefetchRouteForPath(to)}
                onFocus={() => prefetchRouteForPath(to)}
                className={({ isActive }) => `flex min-h-[44px] items-center gap-3 rounded-md px-3 py-2 text-[0.95em] font-medium transition-colors @max-[200px]:gap-2 @max-[200px]:px-2 ${isActive ? 'bg-primary-soft text-primary-on-soft' : 'text-foreground hover:bg-surface-tinted'}`}
              >
                <Icon className="size-4.5 shrink-0" strokeWidth={1.8} aria-hidden />
                <span className="min-w-0 [overflow-wrap:anywhere]">{t(role === 'inmate_reporter' && to === '/services' ? 'nav.inmateReport' : key)}</span>
              </NavLink>
            ))}
          </div>
        ))}
      </nav>
      <div className="border-t border-border px-3 py-2 @max-[200px]:px-1.5">
        <FeedbackEntry variant="drawer" onDone={close} />
      </div>
      {!desktop && <Preferences scoped={!!role} />}
    </>
  )
}

// The bell and dock share this query. Never request it for a scoped reporter.
function StaffSections(props: { close: () => void; desktop: boolean }) {
  const { data } = useApprovalSummary()
  return <Sections {...props} approvals={isApprovalsSignalAvailable(data)} />
}

export function NavDrawer({ open, onOpenChange, returnFocusRef, desktop = false }: NavDrawerProps): React.JSX.Element {
  const { t } = useTranslation()
  const user = useContext(AuthContext)?.user
  const Content = user && !scopedRoleOf(user) ? StaffSections : Sections
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        aria-label={t('nav.menu')}
        aria-describedby={undefined}
        returnFocusRef={returnFocusRef}
        className="@container w-80 max-w-[calc(100%-48px)] scroll-pb-[var(--safe-bottom)] scroll-pt-[var(--safe-top)] overflow-y-auto overscroll-contain pt-[var(--safe-top)] pb-[var(--safe-bottom)] ps-[max(var(--safe-left),var(--safe-right))]"
        onOpenAutoFocus={event => {
          if (!desktop) return
          const input = (event.target as HTMLElement).querySelector('input[type=search]')
          if (input instanceof HTMLInputElement) {
            event.preventDefault()
            input.focus()
          }
        }}
        onFocusCapture={event => {
          // Radix wraps focus with preventScroll. Reveal the painted switch, not its hidden input.
          const target = event.target.closest('label') ?? event.target
          target.scrollIntoView({ block: 'nearest' })
        }}
      >
        <SheetTitle className="sr-only">{t('nav.menu')}</SheetTitle>
        <div className="flex items-center justify-between border-b border-border py-3 pe-4 ps-6 @max-[200px]:px-2">
          <BrandWordmark className="w-[138px] min-w-0 max-w-full" />
          <SheetClose className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-tinted hover:text-foreground" aria-label={t('common.close')}>
            <X className="size-5" aria-hidden />
          </SheetClose>
        </div>
        <Content close={() => onOpenChange(false)} desktop={desktop} />
      </SheetContent>
    </Sheet>
  )
}
