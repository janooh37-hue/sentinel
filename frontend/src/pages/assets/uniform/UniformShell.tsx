import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { StockNavigation } from '../store/StockNavigation'
import { AssetsSectionTabs } from '../AssetsSectionTabs'

export type UniformTab = 'stock' | 'received' | 'returns'

interface Props {
  tab: UniformTab
  /** Only expose destinations after their body is integrated by its owning ticket. */
  tabs?: readonly UniformTab[]
  description?: string
  actions?: React.ReactNode
  children: React.ReactNode
}

/** Uniform keeps the Store hero, gutters and controls, with query-driven sub-tabs. */
export function UniformShell({ tab, tabs = ['stock'], description, actions, children }: Props): React.JSX.Element {
  const { t } = useTranslation()
  return <div className="flex min-w-0 flex-1 flex-col overflow-auto bg-background">
    <section className="shrink-0 pt-1.5 text-white md:pt-2" style={{ background: 'var(--hero-grad)' }}>
      <AssetsSectionTabs />
    </section>
    <StockNavigation label={t('assets.uniform.pages')}>
      {tabs.map(value => <Link key={value} to={`?tab=${value}`} aria-current={tab === value ? 'page' : undefined}>
        {t(`assets.uniform.${value === 'stock' ? 'tabStock' : value === 'received' ? 'tabReceived' : 'tabReturns'}`)}
      </Link>)}
    </StockNavigation>
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-2.5 sm:px-6 md:items-start md:gap-3 md:pb-4 md:pt-4">
      <div className="min-w-0"><h1 id="uniform-title" tabIndex={-1} className="text-lg font-bold tracking-tight text-foreground outline-none md:text-[1.55em] rtl:tracking-normal">{t('assets.uniform.title')}</h1>
        {description && <p className="mt-0.5 text-[0.8em] text-muted-foreground md:mt-1 md:text-[0.84em]">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
    <div className="flex shrink-0 flex-col gap-3 px-3 pb-8 sm:px-6 md:gap-4">{children}</div>
  </div>
}
