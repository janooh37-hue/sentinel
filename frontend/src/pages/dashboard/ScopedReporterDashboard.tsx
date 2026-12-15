import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FilePlus2, FolderOpen } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { Button } from '@/components/ui/button'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import { buttonVariants } from '@/components/ui/button-variants'
import { api, type BookRead, type ScopedRoleName } from '@/lib/api'
import { useRecordDelete } from '@/pages/books/RecordDeleteProvider'
import { StateSeal } from '@/pages/books/StateSeal'
import { useCapabilities } from '@/lib/useCapabilities'
import { useAuth } from '@/lib/authContext'
import { siteToday } from '@/components/employees/useAttendanceAttention'
import { FRIDAY_DUTY_MANAGE_CAP } from '@/lib/fridayDutyAccess'
import { DashboardWeather } from './DashboardHeroBadges'
import { FridayRosterReminder } from './FridayRosterReminder'

const PAGE_SIZE = 4

type ReportState = 'pending' | 'approved'

function ReportSection({ state, role }: { state: ReportState; role: ScopedRoleName }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const copy = `dashboard.${role === 'fleet_reporter' ? 'fleetReporter' : 'inmateReporter'}`
  // Once used, the pager stays mounted across query keys and error states.
  const [pageOffset, setPageOffset] = useState<number | null>(null)
  const offset = pageOffset ?? 0
  const { pendingIds } = useRecordDelete()
  const query = useQuery({
    queryKey: ['books', `${role.replace('_', '-')}-dashboard`, state, offset],
    queryFn: () => api.listBooks({
      approval_state: state, limit: PAGE_SIZE, offset,
      ...(role === 'fleet_reporter' ? { created_by_me: true } : {}),
    }),
  })
  const items = (query.data?.items ?? []).filter((book) => !pendingIds.has(book.id))
  const total = query.isSuccess ? query.data.total : null
  const canGoBack = offset > 0 && !query.isPending
  const canAdvance = total != null && offset + PAGE_SIZE < total

  return (
    <section className="min-w-0 rounded-lg border bg-surface">
      <header className="flex items-baseline justify-between gap-3 border-b px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t(`${copy}.${state}`)}</h2>
          <p className="mt-0.5 text-[0.8125em] text-muted-foreground">{t(`${copy}.${state}Hint`)}</p>
        </div>
        <bdi dir="ltr" className="font-semibold tabular-nums">{total ?? '–'}</bdi>
      </header>

      {query.isPending ? (
        <div className="space-y-2 p-4" aria-label={t('common.loading')}>
          {Array.from({ length: PAGE_SIZE }, (_, index) => (
            <div key={index} className="h-16 animate-pulse rounded-xl bg-surface-tinted motion-reduce:animate-none" />
          ))}
        </div>
      ) : query.isError ? (
        <DashboardAlert className="m-3 sm:m-4" message={t(`${copy}.loadError`)} onRetry={query.refetch} />
      ) : items.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">{t(total ? 'dashboard.inmateReporter.pageEmpty' : `${copy}.${state}Empty`)}</p>
      ) : (
        <ul className="divide-y divide-hairline">
          {items.map((book: BookRead) => (
            <li key={book.id}>
              <Link
                to={`/books/${book.id}`}
                className="flex items-center gap-3 px-4 py-3 hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1">
                  <bdi className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                    {book.subject || t(`${copy}.untitled`)}
                  </bdi>
                  <span className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <bdi className="font-mono text-primary-text [overflow-wrap:anywhere]" dir="ltr">{book.ref_number}</bdi>
                    <bdi dir="ltr">{new Date(book.created_at).toLocaleDateString(
                      i18n.language.startsWith('ar') ? 'ar-AE-u-nu-latn' : 'en-GB',
                    )}</bdi>
                  </span>
                </span>
                <StateSeal state={book.approval_state} signingPath={book.signing_path} />
              </Link>
            </li>
          ))}
        </ul>
      )}

      {(pageOffset !== null || canAdvance) && (
        <footer className="flex flex-wrap items-center justify-between gap-1 border-t px-2 py-1 text-[0.8125em]">
          <Button
            type="button"
            variant="ghost"
            aria-disabled={!canGoBack}
            onClick={() => { if (canGoBack) setPageOffset(offset - PAGE_SIZE) }}
            className="min-h-11 px-2 aria-disabled:opacity-50"
          >
            {t('dashboard.inmateReporter.previous')}
          </Button>
          <span role="status" className="text-muted-foreground tabular-nums">
            {query.isPending ? t('common.loading') : total != null && total > offset && t('dashboard.inmateReporter.pageRange', {
              from: offset + 1,
              to: Math.min(offset + PAGE_SIZE, total),
              total,
            })}
          </span>
          <Button
            type="button"
            variant="ghost"
            aria-disabled={!canAdvance}
            onClick={() => { if (canAdvance) setPageOffset(offset + PAGE_SIZE) }}
            className="min-h-11 px-2 aria-disabled:opacity-50"
          >
            {t('dashboard.inmateReporter.next')}
          </Button>
        </footer>
      )}
    </section>
  )
}

export function ScopedReporterDashboard({ role }: { role: ScopedRoleName }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const fleet = role === 'fleet_reporter'
  const { has } = useCapabilities()
  const canViewBooks = !fleet || has('books.view')
  const canCreatePapers = !fleet || has('documents.generate')
  const copy = `dashboard.${fleet ? 'fleetReporter' : 'inmateReporter'}`
  const recordsHref = fleet ? '/books?mine=1' : '/books'
  const ownStatusesId = `${role.replace('_', '-')}-own-statuses`
  const facetsQuery = useQuery({
    queryKey: ['books', 'facets', ...(fleet ? [true] : [])],
    queryFn: () => fleet ? api.getBookFacets({ created_by_me: true }) : api.getBookFacets(),
    enabled: canViewBooks,
  })
  const states = facetsQuery.data?.states ?? {}
  const recordLinks = [
    { state: 'draft', count: states.none ?? 0 },
    { state: 'returned', count: states.returned ?? 0 },
    { state: 'rejected', count: states.rejected ?? 0 },
  ] as const

  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-6xl space-y-4 px-3 py-4 sm:px-6 sm:py-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-[1_1_24rem]">
            <h1 className="text-xl font-semibold text-foreground sm:text-2xl">
              {t(`${copy}.title`)}
            </h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              <span className="font-medium">{t(`${copy}.eyebrow`)}</span> · {t(`${copy}.subtitle`)}
            </p>
            <DashboardWeather accountId={user?.id} isAr={i18n.language.startsWith('ar')} />
          </div>
          <div className="flex flex-wrap gap-2">
            {canCreatePapers ? <Link
              to="/services"
              className={buttonVariants({ className: 'min-h-11' })}
            >
              <FilePlus2 className="h-4 w-4" aria-hidden />
              {t(`${copy}.newReport`)}
            </Link> : null}
            {canViewBooks ? <Link
              to={recordsHref}
              className={buttonVariants({ variant: 'secondary', className: 'min-h-11' })}
            >
              <FolderOpen className="h-4 w-4" aria-hidden />
              {t('dashboard.inmateReporter.records')}
            </Link> : null}
          </div>
        </header>

        {has(FRIDAY_DUTY_MANAGE_CAP) && <FridayRosterReminder today={siteToday()} />}

        {canViewBooks ? <section aria-labelledby={ownStatusesId}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3">
            <div>
              <h2 id={ownStatusesId} className="text-base font-semibold text-foreground">
                {t(`${copy}.yourReports`)}
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {t(`${copy}.yourReportsHint`)}
              </p>
            </div>
            <Link to={recordsHref} className="inline-flex min-h-11 items-center text-sm font-medium text-primary-text hover:underline">
              {t('dashboard.inmateReporter.viewAll')}
            </Link>
          </div>
          {facetsQuery.isError && (
            <DashboardAlert className="mb-2" message={t(`${copy}.loadError`)} onRetry={facetsQuery.refetch} />
          )}
          <div className="grid divide-y rounded-lg border bg-surface sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {recordLinks.map(({ state, count }) => (
              <Link
                key={state}
                to={`/books?status=${state}${fleet ? '&mine=1' : ''}`}
                className="flex min-h-11 min-w-0 items-center justify-between gap-3 px-4 py-2 hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-ring sm:py-3"
              >
                <span className="min-w-0 text-sm font-semibold text-foreground">
                  {t(`dashboard.inmateReporter.${state}`)}
                </span>
                <bdi dir="ltr" className="shrink-0 text-lg font-semibold text-primary-text tabular-nums">
                  {facetsQuery.isSuccess ? count : '–'}
                </bdi>
              </Link>
            ))}
          </div>
        </section> : null}

        {canViewBooks ? <div className="grid items-start gap-4 lg:grid-cols-2">
          <ReportSection state="pending" role={role} />
          <ReportSection state="approved" role={role} />
        </div> : null}
      </div>
    </div>
  )
}
