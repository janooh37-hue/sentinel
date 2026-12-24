import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'

import type { ArmorySafeRead } from '@/lib/api'
import { cn } from '@/lib/utils'

import { AssetsSectionTabs } from '../AssetsSectionTabs'
import { useArmoryLocale } from './armoryFormat'
import { ARMORY_NO_DETAIL, ARMORY_TABS, patchArmoryParams, type ArmoryTab } from './armoryUrl'

interface Props {
  tab: ArmoryTab
  params: URLSearchParams
  safes: ArmorySafeRead[]
  safeId: number | null
  onSafeChange(safeId: number | null): void
  /** Rename or add a safe or an item, beside the safe switch. */
  safeActions: ReactNode
  actions: ReactNode
  status: string | null
  children: ReactNode
}

export function ArmoryShell({ tab, params, safes, safeId, onSafeChange, safeActions, actions, status, children }: Props): React.JSX.Element {
  const { t } = useArmoryLocale()
  return <div className="flex min-w-0 flex-1 flex-col overflow-auto bg-background">
    <section className="shrink-0 pt-1.5 text-white print:hidden md:pt-2" style={{ background: 'var(--hero-grad)' }}><AssetsSectionTabs /></section>
    <nav aria-label={t('assets.armory.armoryPages')} className="shrink-0 border-b border-border bg-surface print:hidden">
      <div className="mx-auto flex max-w-[1400px] gap-1 overflow-x-auto px-3 [scrollbar-width:none] sm:px-6 md:px-8 [&::-webkit-scrollbar]:hidden">
        {ARMORY_TABS.map(value => <Link key={value} aria-current={value === tab ? 'page' : undefined}
          to={{ search: patchArmoryParams(params, { ...ARMORY_NO_DETAIL, q: null, tab: value }).toString() }}
          className={cn('inline-flex min-h-11 shrink-0 items-center whitespace-nowrap px-3 text-[0.84em] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-safe:transition-colors',
            value === tab ? 'font-semibold text-primary-text shadow-[inset_0_-2px_0_var(--primary)]' : 'font-medium text-muted-foreground hover:text-foreground')}>
          {t(`assets.armory.tabs.${value}`)}
        </Link>)}
      </div>
    </nav>
    <div className="mx-auto w-full max-w-[1400px] px-3 pb-8 sm:px-6 md:px-8">
      <header className="flex flex-wrap items-center justify-between gap-3 py-3 print:hidden md:py-5">
        <h1 id="armory-title" tabIndex={-1} className="text-lg font-bold tracking-tight outline-none rtl:tracking-normal md:text-[1.55em]">{t(`assets.armory.titles.${tab}`)}</h1>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </header>
      {tab !== 'licences' && safes.length > 0 && <div className="mb-3 flex flex-wrap items-center gap-2 print:hidden">
        <div role="group" aria-label={t('assets.armory.safes')} className="grid w-full min-w-0 grid-cols-3 gap-2 sm:flex sm:w-auto sm:flex-wrap">
          {[null, ...safes].map(safe => {
            const id = safe?.id ?? null
            return <button key={id ?? 'all'} type="button" aria-pressed={id === safeId} onClick={() => onSafeChange(id)}
              className="flex min-h-12 min-w-0 flex-col items-start justify-center rounded-lg border border-border bg-surface px-3 py-1.5 sm:px-4 text-start hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-primary aria-pressed:bg-primary-soft">
              <bdi className="text-sm font-semibold wrap-anywhere">{safe ? safe.work_site ?? safe.name : t('assets.armory.allSafes')}</bdi>
              {safe?.work_site && <bdi className="text-xs text-muted-foreground wrap-anywhere">{safe.name}</bdi>}
            </button>
          })}
        </div>
        {safeActions}
      </div>}
      <p role="status" className={cn('print:hidden', status ? 'mb-3 rounded-md bg-success-soft px-3 py-2 text-sm' : 'sr-only')}>{status}</p>
      {children}
    </div>
  </div>
}
