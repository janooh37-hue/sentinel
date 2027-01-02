/**
 * Shown in place for an unknown path, a record the API reports as 404, and a page the
 * account cannot open. All three look the same on purpose, as on GitHub: nobody is told
 * they were refused, or that a page they cannot open exists. The URL is kept.
 */
import { useId, useState } from 'react'
import { Compass } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'

import { FeedbackFaq } from '@/components/feedback/FeedbackFaq'
import { isNavEntryAllowed } from '@/components/shell/navCustomization'
import { NAV_ITEMS } from '@/components/shell/navItems'
import { buttonVariants } from '@/components/ui/button-variants'
import { useAuth } from '@/lib/authContext'
import { scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'

const LEAD_TOPICS = ['unavailable', 'work'] as const

export function NotFoundPage(): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { has } = useCapabilities()
  const { pathname } = useLocation()
  const [search, setSearch] = useState('')
  const pagesId = useId()
  // A scoped role has its own small menu; its dashboard leads to everything it can open.
  const pages = scopedRoleOf(user)
    ? []
    : NAV_ITEMS.filter((item) => item.to !== '/' && item.to !== pathname && isNavEntryAllowed(item, has)).slice(0, 8)

  return (
    <div className="min-w-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto flex max-w-[860px] flex-col gap-8 px-4 pb-12 pt-5 md:px-8 md:pt-8">
        <header className="flex items-start gap-4">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary-text">
            <Compass className="size-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <h1 className="text-[1.6em] font-bold leading-tight text-foreground">{t('notFound.title')}</h1>
            <p className="mt-2 max-w-prose text-sm leading-relaxed text-muted-foreground">{t('notFound.body')}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Link className={buttonVariants()} to="/">{t('notFound.home')}</Link>
              <Link className={buttonVariants({ variant: 'secondary' })} to="/feedback/faq">{t('notFound.help')}</Link>
            </div>
          </div>
        </header>
        {pages.length > 0 && (
          <nav aria-labelledby={pagesId}>
            <h2 id={pagesId} className="mb-3 text-base font-semibold text-foreground">{t('notFound.pages')}</h2>
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {pages.map(({ to, key, Icon }) => (
                <li key={to}>
                  <Link
                    to={to}
                    className="flex min-h-12 items-center gap-2.5 rounded-lg border border-border bg-surface px-3 py-2 text-sm font-medium text-foreground hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 [overflow-wrap:anywhere]">{t(key)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <div>
          <h2 className="mb-3 text-base font-semibold text-foreground">{t('feedback.faq.title')}</h2>
          <FeedbackFaq search={search} onSearch={setSearch} lead={LEAD_TOPICS} />
        </div>
      </div>
    </div>
  )
}
