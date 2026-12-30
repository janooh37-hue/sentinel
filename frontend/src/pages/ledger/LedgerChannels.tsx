import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { ArrowLeft, Settings2 } from 'lucide-react'
import { useCapabilities } from '@/lib/useCapabilities'
import type { LedgerBox } from './booksLedgerReturn'
import { useLedgerDirectory } from './org/directory'
import { useLedgerTabs } from './useLedgerTabs'

const PostDesk = lazy(() => import('./post/PostDesk').then(m => ({ default: m.PostDesk })))

const Org = lazy(() => import('./org/OrgAdmin').then(m => ({ default: m.OrgAdmin })))
const Exceptions = lazy(() => import('./post/RouteOversight').then(m => ({ default: m.RouteOversight })))
const Oversight = lazy(() => import('./chat/DirectDesk').then(m => ({ default: m.DirectOversight })))

const panels = { org: Org, exceptions: Exceptions, oversight: Oversight }


function Administration({ oversight }: { oversight: boolean }) {
  const { t } = useTranslation()
  const [params] = useSearchParams()
  const [selected, setSection] = useState<keyof typeof panels>(params.get('panel') === 'exceptions' ? 'exceptions' : params.get('panel') === 'oversight' ? 'oversight' : 'org')
  const section = selected === 'oversight' && !oversight ? 'org' : selected
  const Panel = panels[section]
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-surface" aria-label={t('ledger.desk.admin')}>
      <div className="flex shrink-0 flex-wrap gap-1 border-b px-3">
        {(Object.keys(panels) as (keyof typeof panels)[]).filter(key => key !== 'oversight' || oversight).map(key => (
          <button key={key} type="button" aria-pressed={key === section} onClick={() => setSection(key)}
            className="min-h-11 border-b-2 border-transparent px-3 text-sm hover:bg-surface-tinted aria-pressed:border-primary aria-pressed:font-semibold aria-pressed:text-primary">
            {t(`ledger.desk.${key}`)}
          </button>
        ))}
      </div>
      <Suspense fallback={<div role="status" className="p-5">{t('common.loading')}</div>}><Panel /></Suspense>
    </section>
  )
}

const BOX_OF_SCOPE: Record<string, LedgerBox> = { incoming: 'inbox', done: 'done', outgoing: 'sent', archived: 'archived' }

/** One desk for every correspondence, wherever it was sent from. */
export function LedgerChannels(): React.JSX.Element {
  const { t } = useTranslation()
  const { has } = useCapabilities()
  const switcher = useLedgerTabs()
  const [params] = useSearchParams()
  const admin = has('books.routing_admin')
  const directory = useLedgerDirectory(admin)
  const alerts = directory.data?.assignment_alerts
  const workspace = params.get('workspace')
  const scope = params.get('scope')
  if (scope !== null || workspace === 'records') {
    // Delivered push notifications and bookmarks still carry the former Record queues.
    const next = new URLSearchParams(params)
    for (const key of ['scope', 'sort', 'view', 'workspace']) next.delete(key)
    if (!next.has('folder')) next.set('box', BOX_OF_SCOPE[scope ?? ''] ?? 'inbox')
    return <Navigate to={{ search: `?${next}` }} replace />
  }
  const inMail = ['post', 'box', 'book', 'folder'].some(key => params.has(key))
  const inAdmin = !inMail && workspace === 'admin' && admin
  const inDirect = !inMail && workspace === 'direct'
  const settings = admin && <Link to={inAdmin ? '?tab=books' : '?tab=books&workspace=admin'}
    className="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md px-2 text-start text-sm hover:bg-current/5"
    title={t(inAdmin ? 'ledger.desk.backToInbox' : 'ledger.desk.admin')}>
    {inAdmin ? <ArrowLeft className="size-4 shrink-0 rtl:rotate-180" aria-hidden /> : <Settings2 className="size-4 shrink-0" aria-hidden />}
    <span className="max-sm:sr-only">{t(inAdmin ? 'ledger.desk.backToInbox' : 'ledger.desk.admin')}</span>
    {!inAdmin && !!alerts && <span className="rounded-full bg-muted px-1.5 text-xs font-semibold tabular-nums text-foreground">{alerts}</span>}
  </Link>
  if (!inAdmin) {
    return <Suspense fallback={<div role="status" className="p-5">{t('common.loading')}</div>}>
      <PostDesk key={inDirect ? 'direct' : 'mail'} direct={inDirect} settings={settings} />
    </Suspense>
  }
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="flex shrink-0 items-center gap-2 bg-surface px-3 py-1 text-muted-foreground shadow-[inset_0_-1px_var(--hairline)] sm:px-5">
      {switcher && <div className="min-w-0 flex-1 sm:max-w-[236px]">{switcher}</div>}
      <div className="ms-auto">{settings}</div>
    </div>
    <Administration oversight={directory.isSuccess && directory.data.direct_oversight} />
  </div>
}
