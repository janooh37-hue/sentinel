/**
 * ScanInboxPage — triage hub for auto-scanned incoming documents.
 *
 * Items are grouped into four sections:
 *   • Needs confirmation   (awaiting_confirmation)
 *   • Unrouted             (unrouted)
 *   • Recently auto-filed  (auto_filed)
 *   • Couldn't read        (error)
 *
 * The list auto-refreshes every 30 s so newly arrived items surface without
 * a manual reload.
 *
 * Route: /scan-inbox  (gated documents.scan — see App.tsx)
 */

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'

import { api } from '@/lib/api'
import type { ScanInboxItem } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { ScanInboxCard } from './ScanInboxCard'

const SECTIONS: { key: string; states: ScanInboxItem['state'][] }[] = [
  { key: 'confirm', states: ['awaiting_confirmation'] },
  { key: 'unrouted', states: ['unrouted'] },
  { key: 'autoFiled', states: ['auto_filed'] },
  { key: 'error', states: ['error'] },
]

export function ScanInboxPage(): React.JSX.Element {
  const { t } = useTranslation()

  const query = useQuery({
    queryKey: ['scan-inbox'],
    queryFn: () => api.listScanInbox(),
    refetchInterval: 30_000,
  })

  const items = useMemo(() => query.data?.items ?? [], [query.data])

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background">
      <div className="mx-auto w-full max-w-[820px] flex-1 px-3 pb-10 pt-3 sm:px-6 sm:pt-6 md:px-8">
        <header className="mb-3 sm:mb-6">
          <h1 className="text-xl font-bold tracking-tight text-foreground rtl:tracking-normal sm:text-2xl">
            {t('scanInbox.pageTitle')}
          </h1>
          <div className="mt-0.5 text-[0.8em] text-muted-foreground sm:mt-1 sm:text-[0.86em]">
            {t('scanInbox.pageSubtitle')}
          </div>
        </header>

        {query.isError ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-y py-4 text-sm text-destructive-text">
            {t('scanInbox.loadError')}
            <Button variant="secondary" disabled={query.isFetching} onClick={() => void query.refetch()}>{t('common.retry')}</Button>
          </div>
        ) : query.isLoading ? (
          <Skeleton className="h-[320px] w-full rounded-2xl" />
        ) : items.length === 0 ? (
          <p className="py-16 text-center text-sm text-muted-foreground">
            {t('scanInbox.empty')}
          </p>
        ) : (
          <div className="flex flex-col gap-5 sm:gap-8">
            {SECTIONS.map(({ key, states }) => {
              const group = items.filter((i) => states.includes(i.state))
              if (group.length === 0) return null
              return (
                <section key={key}>
                  <h2 className="mb-2 font-semibold">
                    {t(`scanInbox.sections.${key}`)} <span className="ms-1 text-sm tabular-nums text-muted-foreground">{group.length}</span>
                  </h2>
                  <div className="flex flex-col gap-3">
                    {group.map((i) => (
                      <ScanInboxCard key={i.id} item={i} />
                    ))}
                  </div>
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
