/**
 * The one layout for every page that cannot show its own content: what happened, what to
 * do next, the reader's own pages and the FAQs. It never says that someone was refused.
 */
import { useId, useState, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'

import { FeedbackFaq } from '@/components/feedback/FeedbackFaq'
import type { Topic } from '@/components/feedback/faqAssistant'
import { isNavEntryAllowed } from '@/components/shell/navCustomization'
import { NAV_ITEMS } from '@/components/shell/navItems'
import { buttonVariants } from '@/components/ui/button-variants'
import { useAuth } from '@/lib/authContext'
import { scopedDestinations, scopedRoleOf } from '@/lib/scopedRole'
import { useCapabilities } from '@/lib/useCapabilities'

interface HelpHeaderProps {
  icon: LucideIcon
  title: string
  body: string
  children: ReactNode
  alert?: boolean
}

/** No hook and no provider, so the crash screen can draw it after the whole app has failed. */
function HelpHeader({ icon: Icon, title, body, children, alert }: HelpHeaderProps): React.JSX.Element {
  return (
    <header className="flex items-start gap-4" role={alert ? 'alert' : undefined}>
      <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary-text">
        <Icon className="size-5" aria-hidden />
      </span>
      <div className="min-w-0">
        <h1 className="text-[1.6em] font-bold leading-tight text-foreground">{title}</h1>
        <p className="mt-2 max-w-prose text-sm leading-relaxed text-muted-foreground">{body}</p>
        <div className="mt-4 flex flex-wrap gap-2">{children}</div>
      </div>
    </header>
  )
}

const HELP_PAGE = 'mx-auto flex max-w-[860px] flex-col gap-8 px-4 pb-12 pt-5 md:px-8 md:pt-8'
const HELP_HEADING = 'mb-3 text-base font-semibold text-foreground'

/** The same page while nobody's session is known: no pages to list, only built-in questions. */
export function HelpStandalone({ t, topics, details, ...header }: HelpHeaderProps & {
  /** Passed in: after a crash there is no component tree to read it from. */
  t: (key: string) => string
  topics: readonly Topic[]
  details?: ReactNode
}): React.JSX.Element {
  return (
    <div className="h-dvh overflow-y-auto bg-background">
      <main className={HELP_PAGE}>
        <HelpHeader {...header} alert />
        {details}
        <section>
          <h2 className={HELP_HEADING}>{t('feedback.faq.title')}</h2>
          <div className="divide-y divide-border">
            {topics.map((topic) => (
              <details key={topic}>
                <summary className="min-h-12 cursor-pointer py-3 text-sm font-medium text-foreground">{t(`feedback.faq.${topic}.q`)}</summary>
                <p className="max-w-prose pb-4 text-sm leading-relaxed text-muted-foreground">{t(`feedback.faq.${topic}.a`)}</p>
              </details>
            ))}
          </div>
        </section>
      </main>
    </div>
  )
}

interface HelpPageProps {
  icon: LucideIcon
  title: string
  body: string
  /** Questions listed first. Pass a stable array. */
  topics: readonly Topic[]
  /** The way to recover, shown first. Without one, the dashboard is the first choice. */
  action?: ReactNode
  children?: ReactNode
}

export function HelpPage({ icon, title, body, topics, action, children }: HelpPageProps): React.JSX.Element {
  const { t } = useTranslation()
  const { user } = useAuth()
  const { has } = useCapabilities()
  const { pathname } = useLocation()
  const [search, setSearch] = useState('')
  const pagesId = useId()
  const role = scopedRoleOf(user)
  const pages = NAV_ITEMS.filter((item) => item.to !== '/' && item.to !== pathname &&
    (role ? scopedDestinations(role, has).includes(item.to) : isNavEntryAllowed(item, has))).slice(0, 8)

  return (
    <div className="min-w-0 flex-1 overflow-y-auto bg-background">
      <div className={HELP_PAGE}>
        <HelpHeader icon={icon} title={title} body={body} alert={!!action}>
          {action}
          <Link className={buttonVariants({ variant: action ? 'secondary' : 'default' })} to="/">{t('helpPage.home')}</Link>
          <Link className={buttonVariants({ variant: 'secondary' })} to="/feedback/faq">{t('helpPage.help')}</Link>
        </HelpHeader>
        {children}
        {pages.length > 0 && (
          <nav aria-labelledby={pagesId}>
            <h2 id={pagesId} className={HELP_HEADING}>{t('helpPage.pages')}</h2>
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
          <h2 className={HELP_HEADING}>{t('feedback.faq.title')}</h2>
          <FeedbackFaq search={search} onSearch={setSearch} lead={topics} />
        </div>
      </div>
    </div>
  )
}
