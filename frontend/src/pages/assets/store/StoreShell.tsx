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
import './StoreShell.css'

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
    <StockNavigation
      label={t('assets.store.tabs.aria')}
      className="store-sub-tabs min-w-0 overscroll-x-contain px-(--store-gutter) scroll-px-(--store-gutter) sm:px-(--store-gutter) max-md:gap-0 max-md:[&>a]:px-2.5 [&>a]:min-h-[44px] [&>a]:py-2 [&>a]:leading-tight"
    >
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
    <div className="store-shell flex min-w-0 flex-1 flex-col overflow-y-auto bg-background">
      <section className="shrink-0 text-white md:pt-2 [&>nav]:px-(--store-gutter) sm:[&>nav]:px-(--store-gutter) md:[&>nav]:px-[max(2rem,var(--store-gutter))] [@media(pointer:coarse)_and_(max-height:500px)]:pt-0" style={{ background: 'var(--hero-grad)' }}>
        <AssetsSectionTabs />
      </section>

      <StoreSubTabs />

      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-(--store-gutter) py-2 md:items-start md:gap-3 md:pt-4 [@media(pointer:coarse)_and_(max-height:500px)]:py-2">
        <div className="min-w-0">
          <h1 className="text-lg font-bold tracking-tight text-foreground [overflow-wrap:anywhere] rtl:tracking-normal md:text-[1.55em]">
            {title}
          </h1>
          {description && (
            <p className="mt-1 hidden text-[0.84em] text-muted-foreground md:block [@media(pointer:coarse)_and_(max-height:500px)]:hidden">{description}</p>
          )}
        </div>
        {actions && <div className="flex max-w-full flex-wrap items-center gap-2">{actions}</div>}
      </header>

      <div className="flex min-w-0 shrink-0 flex-col gap-3 px-(--store-gutter) pb-[max(2rem,var(--safe-bottom))] md:gap-4">{children}</div>
    </div>
  )
}
