/**
 * AssetsSectionTabs: the capability-gated Assets section switcher at the foot
 * of the navy band. Each section owns its own subnavigation.
 *
 * Active state comes from `NavLink`: the route *is* the active tab.
 */

import { useTranslation } from 'react-i18next'
import { NavLink } from 'react-router-dom'

import { ARMORY_VIEW_CAP } from '@/lib/armory'
import { useCapabilities } from '@/lib/useCapabilities'
import { ARMORY_PATH } from './armory/armoryUrl'

const BASE =
  'inline-flex min-h-10 shrink-0 items-center gap-2 whitespace-nowrap rounded-t-xl px-3 py-2 text-[0.84em] font-semibold transition-colors motion-reduce:transition-none pointer-coarse:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 md:min-h-11 md:px-4 md:py-2.5'

function tabClass({ isActive }: { isActive: boolean }): string {
  return `${BASE} ${
    isActive ? 'bg-background text-primary' : 'text-white/70 hover:bg-white/10 hover:text-white'
  }`
}

export function AssetsSectionTabs(): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()

  return (
    <nav
      aria-label={t('assets.sectionTabs.aria')}
      className="relative z-[3] mx-auto flex max-w-[1400px] flex-nowrap items-end gap-1 overflow-x-auto px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:px-6 md:px-8"
    >
      {has('store.view') && (
        <NavLink to="/holdings/store" className={tabClass}>
          {t('assets.sectionTabs.store')}
        </NavLink>
      )}
      {has('uniform.view') && (
        <NavLink to="/holdings/uniform" className={tabClass}>
          {t('assets.sectionTabs.uniform')}
        </NavLink>
      )}
      {has(ARMORY_VIEW_CAP) && (
        <NavLink to={ARMORY_PATH} className={tabClass}>
          {t('assets.armory.armory')}
        </NavLink>
      )}
    </nav>
  )
}
