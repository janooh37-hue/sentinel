import { Search } from 'lucide-react'
import type { ReactNode, RefObject } from 'react'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import type { ArmorySafeRead } from '@/lib/api'
import { cn } from '@/lib/utils'
import { AssetsSectionTabs } from '../AssetsSectionTabs'
import { useArmoryLocale } from './armoryFormat'
import { ARMORY_DETAIL_KEYS, ARMORY_TABS, type ArmoryTab } from './armoryUrl'

const TAB_LABELS = {
  shift: 'shift', items: 'itemsTab', custody: 'custody', guards: 'guardsTab', audit: 'audit',
} as const satisfies Record<ArmoryTab, string>

const PAGE_TITLES = {
  shift: 'shiftDesk', items: 'catalogueTitle', custody: 'custodyLedger', guards: 'guards', audit: 'audit',
} as const satisfies Record<ArmoryTab, string>

interface Props {
  tab: ArmoryTab
  params: URLSearchParams
  safes: ArmorySafeRead[]
  safeId: number | null
  onScopeChange(safeId: number | null): void
  onFind(): void
  findButtonRef: RefObject<HTMLButtonElement | null>
  scopeRef: RefObject<HTMLSelectElement | null>
  status: string | null
  actions?: ReactNode
  children: ReactNode
}

export function ArmoryShell({ tab, params, safes, safeId, onScopeChange, onFind, findButtonRef, scopeRef, status, actions, children }: Props): React.JSX.Element {
  const { t, name } = useArmoryLocale()
  const next = new URLSearchParams(params)
  for (const key of ARMORY_DETAIL_KEYS) next.delete(key)
  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-auto bg-background">
      <section className="shrink-0 pt-1.5 text-white print:hidden md:pt-4" style={{ background: 'var(--hero-grad)' }}>
        <div className="mx-auto hidden max-w-[1400px] px-4 pb-3 md:block md:px-8">
          <p className="text-[0.72em] font-semibold uppercase tracking-[0.14em] text-white/70 rtl:tracking-normal">{t('assets.title')}</p>
          <p className="mt-0.5 text-[0.84em] text-white/80">{t('assets.armory.tagline')}</p>
        </div>
        <AssetsSectionTabs />
      </section>

      <div className="shrink-0 border-b border-border bg-surface print:hidden">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-2 px-3 sm:px-6 md:gap-x-4 md:px-8">
          <nav
            aria-label={t('assets.armory.armoryPages')}
            className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-none"
          >
            {ARMORY_TABS.map(value => {
              const active = value === tab
              if (!active) next.set('tab', value)
              const search = active ? params.toString() : next.toString()
              return (
                <Link
                  key={value}
                  to={{ search: search ? `?${search}` : '' }}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'inline-flex min-h-10 shrink-0 items-center justify-center whitespace-nowrap px-2.5 text-center text-[0.84em] leading-snug motion-safe:transition-colors pointer-coarse:min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-11 md:px-3',
                    active ? 'font-semibold text-primary-text shadow-[inset_0_-2px_0_var(--primary)]' : 'font-medium text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t(`assets.armory.${TAB_LABELS[value]}`)}
                </Link>
              )
            })}
          </nav>
          {safes.length > 0 && (
            <Button ref={findButtonRef} type="button" variant="secondary" aria-keyshortcuts="/" className="my-1.5 min-h-10 shrink-0 gap-1.5 px-2.5 pointer-coarse:min-h-[44px] md:my-2 md:min-h-11 md:gap-2 md:px-4" onClick={onFind}>
              <Search className="size-4" aria-hidden />
              {t('assets.armory.find')}
              <kbd dir="ltr" aria-hidden className="ms-2 hidden rounded border border-border px-1.5 text-xs text-muted-foreground md:inline">/</kbd>
            </Button>
          )}
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1400px] px-3 pb-8 sm:px-6 md:px-8">
        <header className="flex flex-wrap items-center justify-between gap-2 py-2.5 md:gap-3 md:py-5 print:hidden">
          <div className="flex min-w-0 flex-wrap items-center gap-2 md:block md:space-y-2">
            <h1 id="armory-title" tabIndex={-1} className="text-lg font-bold tracking-tight text-foreground md:text-[1.55em] rtl:tracking-normal">
              {t(`assets.armory.${PAGE_TITLES[tab]}`)}
            </h1>
            {safes.length > 0 && (
              <select
                ref={scopeRef}
                value={safeId ?? 'all'}
                aria-label={t('assets.armory.scopeLabel')}
                className={`${NATIVE_SELECT} min-h-10 max-w-full pointer-coarse:min-h-[44px] md:min-h-11`}
                onChange={event => onScopeChange(event.target.value === 'all' ? null : Number(event.target.value))}
              >
                <option value="all">{t('assets.armory.allSafes')}</option>
                {safes.map(safe => <option key={safe.id} value={safe.id} dir="auto">{name(safe)}</option>)}
              </select>
            )}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
        <div role="status" aria-live="polite" className={cn('print:hidden', status && 'rounded-md bg-surface-tinted px-3 py-2 text-sm text-foreground')}>
          {status}
        </div>
        <div className={cn('flex min-w-0 flex-col gap-3 md:gap-4', status && 'mt-3')}>{children}</div>
      </div>
    </div>
  )
}
