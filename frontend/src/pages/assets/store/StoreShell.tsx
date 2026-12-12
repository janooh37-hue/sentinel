/**
 * StoreShell — the frame every Store page renders inside: the navy hero band
 * (section title + Assets tabs), the Store sub-tab bar, then the page header
 * (title, description, actions) and the page body.
 *
 * Each page wraps itself rather than nesting under a layout route, so every
 * route keeps its own lazy loader and capability gate in `App.tsx`.
 */

import { useTranslation } from 'react-i18next'
import { NavLink } from 'react-router-dom'

import { StockNavigation } from './StockNavigation'

import { AssetsSectionTabs } from '../AssetsSectionTabs'

const STORE_TABS = [
  { to: '/holdings/store', key: 'dashboard', end: true },
  { to: '/holdings/store/movements', key: 'movements', end: false },
  { to: '/holdings/store/items', key: 'items', end: false },
  { to: '/holdings/store/deliveries', key: 'deliveries', end: false },
  { to: '/holdings/store/counts', key: 'counts', end: false },
  { to: '/holdings/store/disposals', key: 'disposals', end: false },
] as const

export function StoreSubTabs(): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <StockNavigation label={t('assets.store.tabs.aria')}>
      {STORE_TABS.map((tab) => (
        <NavLink key={tab.to} to={tab.to} end={tab.end}>
          {t(`assets.store.tabs.${tab.key}`)}
        </NavLink>
      ))}
    </StockNavigation>
  )
}

interface StoreShellProps {
  title: string
  description?: string
  /** Header actions (end-aligned); pass nothing when the user cannot write. */
  actions?: React.ReactNode
  children: React.ReactNode
}

export function StoreShell({
  title,
  description,
  actions,
  children,
}: StoreShellProps): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-auto bg-background">
      <section className="shrink-0 pt-1.5 text-white md:pt-2" style={{ background: 'var(--hero-grad)' }}>
        <AssetsSectionTabs />
      </section>

      <StoreSubTabs />

      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 pb-2 pt-2.5 sm:px-6 md:items-start md:gap-3 md:pt-4">
        <div className="min-w-0">
          <h1 className="text-lg font-bold tracking-tight rtl:tracking-normal text-foreground md:text-[1.55em]">
            {title}
          </h1>
          {description && (
            <p className="mt-1 hidden text-[0.84em] text-muted-foreground md:block">{description}</p>
          )}
        </div>
        {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </header>

      <div className="flex shrink-0 flex-col gap-3 px-3 pb-8 sm:px-6 md:gap-4">{children}</div>
    </div>
  )
}
