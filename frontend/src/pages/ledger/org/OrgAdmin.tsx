import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Building2, History, ListChecks, Workflow } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { ApiError, apiErrorMessage } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { BOOKS_LEDGER_CAP } from '@/lib/paperAccess'
import { parseUtcMs } from '@/lib/time'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { orgApi, type AdminData } from './adminApi'
import { Departments } from './Departments'
import { ROUTING_ADMIN_CAP } from './directory'
import { DirectRules } from './DirectRules'
import { departmentName, designationName, personName } from './labels'
import { Routing } from './Routing'

const TABS = {
  departments: Building2,
  routing: Workflow,
  directRules: ListChecks,
  settingsAudit: History,
}
type Section = keyof typeof TABS

export function OrgAdmin() {
  const { user } = useAuth()
  const { has } = useCapabilities()
  if (!user || !has(BOOKS_LEDGER_CAP) || !has(ROUTING_ADMIN_CAP)) return null
  return <AdminWorkspace key={user.id} userId={user.id} />
}

function AdminWorkspace({ userId }: { userId: number }) {
  const { t } = useTranslation()
  const [section, setSection] = useState<Section>('departments')
  const query = useQuery({
    queryKey: ['ld-org', 'admin', userId],
    queryFn: ({ signal }) => orgApi.admin(signal),
    retry: (count, error) => count < 2 && !(error instanceof ApiError && error.status < 500),
  })
  if (query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 401)) return null
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
      <section aria-labelledby="org-admin-title" className="mx-auto w-full max-w-6xl px-4 py-5 sm:px-6 sm:py-6">
        <header className="space-y-1 pb-4">
          <h2 id="org-admin-title" className="text-xl font-semibold">{t('ledger.org.title')}</h2>
          <p className="max-w-prose text-sm text-muted-foreground">{t('ledger.org.description')}</p>
        </header>
        <div role="group" aria-label={t('ledger.org.title')} className="mb-5 flex flex-wrap gap-1 border-b border-hairline pb-2">
          {(Object.keys(TABS) as Section[]).map((id) => {
            const Icon = TABS[id]
            return (
              <button type="button" key={id} aria-pressed={section === id} className={cn('inline-flex min-h-11 items-center gap-2 rounded-md px-3 text-sm font-medium hover:bg-surface-tinted', section === id ? 'bg-primary-soft text-foreground' : 'text-muted-foreground')} onClick={() => setSection(id)}>
                <Icon aria-hidden className="size-4 shrink-0" />{t(`ledger.org.${id}`)}
              </button>
            )
          })}
        </div>
        {query.isPending && <p role="status" className="py-3 text-sm text-muted-foreground">{t('ledger.org.loading')}</p>}
        {query.isError && <LoadError error={query.error} retry={() => { void query.refetch() }} />}
        {query.data && (
          section === 'departments' ? <Departments data={query.data} />
          : section === 'routing' ? <Routing data={query.data} />
          : section === 'directRules' ? <DirectRules data={query.data} />
          : <SettingsAudit userId={userId} data={query.data} />
        )}
      </section>
    </div>
  )
}

function LoadError({ error, retry }: { error: unknown; retry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center gap-2 py-2 text-sm">
      <p role="alert" className="text-destructive">{apiErrorMessage(error, (code) => `ledger.org.errors.${code}`)}</p>
      <Button type="button" variant="outline" size="sm" onClick={retry}>{t('ledger.org.retry')}</Button>
    </div>
  )
}

const AUDIT_PAGE = 25
const auditDate = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dubai', numberingSystem: 'latn', dateStyle: 'short', timeStyle: 'short', hour12: false,
})

function SettingsAudit({ userId, data }: { userId: number; data: AdminData }) {
  const { t, i18n } = useTranslation()
  const ar = i18n.language.startsWith('ar')
  const [offset, setOffset] = useState(0)
  const query = useQuery({
    queryKey: ['ld-org', 'settings-audit', userId, offset],
    queryFn: ({ signal }) => orgApi.audit(offset, signal),
    retry: (count, error) => count < 2 && !(error instanceof ApiError && error.status < 500),
  })
  if (query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 401)) return null
  const departments = new Map(data.departments.map((department) => [department.key, department]))
  const designations = new Map(data.designations.map((designation) => [designation.name, designation]))
  const people = new Map(data.people.map((person) => [person.id, person]))
  return (
    <section aria-labelledby="org-audit-title" className="space-y-3">
      <div>
        <h3 id="org-audit-title" className="font-semibold">{t('ledger.org.settingsAudit')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t('ledger.org.settingsAuditHelp')}</p>
      </div>
      {query.isPending && <p role="status" className="text-sm text-muted-foreground">{t('ledger.org.loading')}</p>}
      {query.isError && <LoadError error={query.error} retry={() => { void query.refetch() }} />}
      {query.data?.length === 0 && <p className="border-y border-hairline py-3 text-sm text-muted-foreground">{t('ledger.org.noSettingsChanges')}</p>}
      {Boolean(query.data?.length) && (
        <ul className="divide-y divide-hairline border-y border-hairline">
          {query.data?.map((row) => {
            const target = row.target ?? ''
            const department = departments.get(target)
            const designation = designations.get(target)
            const person = row.action === 'reporting' ? people.get(Number(target)) : undefined
            return (
              <li key={row.id} className="grid min-w-0 items-baseline gap-x-4 gap-y-1 py-3 text-sm sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <div className="min-w-0">
                  <p className="font-medium">{t(`ledger.org.auditActions.${row.action}`, { defaultValue: t('ledger.org.configurationChanged') })}</p>
                  <p className="break-words text-muted-foreground"><bdi>{person ? personName(person, ar) : department ? departmentName(department, ar) : designation ? designationName(designation, ar) : target}</bdi></p>
                </div>
                {row.actor && <bdi className="break-words" dir="auto">{row.actor}</bdi>}
                <time className="text-start text-xs text-muted-foreground tabular-nums sm:text-end" dateTime={row.at}><bdi dir="ltr">{auditDate.format(parseUtcMs(row.at))}</bdi></time>
              </li>
            )
          })}
        </ul>
      )}
      {(offset > 0 || query.data?.length === AUDIT_PAGE) && (
        <div className="flex flex-wrap gap-2">
          {offset > 0 && <Button type="button" variant="outline" size="sm" onClick={() => setOffset((value) => value - AUDIT_PAGE)}>{t('ledger.org.newerEvents')}</Button>}
          {query.data?.length === AUDIT_PAGE && <Button type="button" variant="outline" size="sm" onClick={() => setOffset((value) => value + AUDIT_PAGE)}>{t('ledger.org.olderEvents')}</Button>}
        </div>
      )}
    </section>
  )
}
