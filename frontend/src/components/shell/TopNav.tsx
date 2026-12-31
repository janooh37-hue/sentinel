import { Bug, LayoutGrid, Settings } from 'lucide-react'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { NavLink, useLocation } from 'react-router-dom'

import { AccountMenu } from '@/components/shell/AccountMenu'
import { IntakeLauncher } from '@/components/intake/IntakeLauncher'
import { AuthContext } from '@/lib/authContext'
import { canOpenDutyLocations } from '@/lib/dutyCover'
import { useCapabilities } from '@/lib/useCapabilities'
import { prefetchRouteForPath } from '@/lib/prefetchRoute'
import { scopedDestinations, scopedRoleOf } from '@/lib/scopedRole'

import { BrandWordmark } from './BrandWordmark'
import { AaSlider } from './AaSlider'
import { EmailBasketTray } from './EmailBasketTray'
import { GatewayIndicator } from './GatewayIndicator'
import { LanguageToggle } from './LanguageToggle'
import { NavBellPopover } from './NavBellPopover'
import { NavDrawer } from './NavDrawer'
import { DUTY_LOCATIONS_NAV_ITEM, NAV_ITEMS } from './navItems'
import { isNavEntryAllowed } from './navCustomization'
import { ThemeToggle } from './ThemeToggle'
import { useChromePrefs } from './useChromePrefs'

interface TopNavProps {
  onLock: () => void
  onOpenSettings?: () => void
  onSignOut?: () => void
}

export function TopNav({ onLock, onOpenSettings, onSignOut }: TopNavProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { pathname } = useLocation()
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLButtonElement>(null)
  const navRef = useRef<HTMLElement>(null)
  const user = useContext(AuthContext)?.user ?? null
  const { has } = useCapabilities()
  const role = scopedRoleOf(user)
  const scoped = role !== null
  const isInmateReporter = role === 'inmate_reporter'
  const { fontScale, theme, setFontScale, setTheme } = useChromePrefs(scoped)
  const destinations = role && scopedDestinations(role, has)
  const replaceEmployees = !scoped && !has('employees.view') && canOpenDutyLocations(has)
  const navItems = NAV_ITEMS
    .filter(item => destinations ? destinations.includes(item.to) : item.group === 'desk' && !item.menuOnly)
    .map(item => replaceEmployees && item.to === '/employees' ? DUTY_LOCATIONS_NAV_ITEM : item)
    .filter(item => isNavEntryAllowed(item, has, scoped))
  const activeSection = !scoped && NAV_ITEMS.find(item =>
    (item.group === 'operations' || item.menuOnly) && isNavEntryAllowed(item, has) &&
    (pathname === item.to || pathname.startsWith(`${item.to}/`)))

  // The strip scrolls independently at tablet widths, on mouse as well as touch.
  useLayoutEffect(() => {
    navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [pathname, i18n.language, fontScale, navItems.length])

  return (
    <header
      data-topnav
      // Top padding: the row keeps its 0.875rem on a screen with no inset; with a status-bar / notch inset (a
      // standalone iPad, any 768px+ touch window under a status bar) the controls start 0.75rem below it, like the
      // phone bar. HEADER_POPOVER's TopNav height cap subtracts the same inset (headerPopover.ts).
      className="flex shrink-0 items-center gap-3 border-b border-border bg-surface pb-3.5 pt-[max(0.875rem,calc(var(--safe-top)+0.75rem))]"
    >
      <NavLink
        to="/"
        end
        aria-label={t('nav.dashboard')}
        onPointerEnter={() => prefetchRouteForPath('/')}
        onFocus={() => prefetchRouteForPath('/')}
        className="flex shrink-0 items-center rounded-md pointer-coarse:min-h-[44px]"
      >
        <BrandWordmark className="w-[clamp(84px,9vw,126px)]" />
      </NavLink>
      {!scoped && (
        <>
          <button
            ref={menuRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={activeSection ? `${t('nav.allSections')}: ${t(activeSection.key)}` : t('nav.allSections')}
            title={t('nav.allSections')}
            onClick={() => setOpen(true)}
            className={`topnav-menu inline-flex min-h-9 shrink-0 items-center justify-center gap-2 rounded-md border px-2.5 text-sm font-semibold hover:bg-surface-tinted pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] ${activeSection ? 'bg-primary-soft text-primary-on-soft' : 'text-foreground'}`}
          >
            <LayoutGrid className="size-[1.15em]" aria-hidden />
            <span>{t(activeSection ? activeSection.key : 'nav.allSections')}</span>
          </button>
          {open && <NavDrawer open onOpenChange={setOpen} returnFocusRef={menuRef} desktop />}
        </>
      )}
      <nav
        ref={navRef}
        aria-label={t('nav.menu')}
        className="topnav-destinations flex min-w-0 gap-0.5 text-[0.9em]"
      >
        {navItems.map(({ to, key, Icon }) => {
          const labelKey = isInmateReporter && to === '/services' ? 'nav.inmateReport' : key
          return (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              title={t(labelKey)}
              aria-label={t(labelKey)}
              onPointerEnter={() => prefetchRouteForPath(to)}
              onFocus={(event) => {
                event.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
                prefetchRouteForPath(to)
              }}
              className={({ isActive }) =>
                `topnav-link flex shrink-0 items-center gap-2 rounded-md px-3 py-2 font-medium transition-colors pointer-coarse:min-h-[44px] ${
                  isActive
                    ? 'bg-primary-soft font-semibold text-primary-on-soft'
                    : 'text-muted-foreground hover:bg-surface-tinted hover:text-foreground'
                }`
              }
            >
              <Icon className="topnav-link-icon size-[1.15em] shrink-0" strokeWidth={1.8} aria-hidden />
              <span className="topnav-link-label whitespace-nowrap">{t(labelKey)}</span>
            </NavLink>
          )
        })}
      </nav>
      <div className="topnav-utilities ms-auto flex shrink-0 items-center gap-1 text-muted-foreground">
        <AaSlider
          value={fontScale}
          onChange={setFontScale}
        />
        <LanguageToggle />
        <ThemeToggle value={theme} onChange={setTheme} />
        {!scoped ? (
          <>
            <IntakeLauncher />
            <EmailBasketTray />
            <GatewayIndicator />
          </>
        ) : null}
        {!isInmateReporter ? <NavBellPopover /> : null}
        {!scoped && has('system.admin') ? (
          <NavLink
            to="/debug"
            aria-label={t('debug.title')}
            title={t('debug.title')}
            onPointerEnter={() => prefetchRouteForPath('/debug')}
            onFocus={() => prefetchRouteForPath('/debug')}
            className={({ isActive }) =>
              `rounded-lg p-2 transition-colors hover:bg-surface-tinted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 pointer-coarse:inline-flex pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] pointer-coarse:items-center pointer-coarse:justify-center ${isActive ? 'text-primary' : 'text-foreground'}`
            }
          >
            <Bug className="h-[1.15em] w-[1.15em]" strokeWidth={1.8} aria-hidden />
          </NavLink>
        ) : null}
        {!scoped && has('settings.view') ? (
          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={t('nav.settings')}
            title={t('nav.settings')}
            className="rounded-lg p-2 text-foreground transition-colors hover:bg-surface-tinted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 pointer-coarse:inline-flex pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] pointer-coarse:items-center pointer-coarse:justify-center"
          >
            <Settings className="h-[1.15em] w-[1.15em]" strokeWidth={1.8} aria-hidden />
          </button>
        ) : null}
        <AccountMenu
          onLock={onLock}
          onOpenSettings={!scoped && has('settings.view') ? onOpenSettings : undefined}
          onSignOut={onSignOut}
        />
      </div>
    </header>
  )
}
