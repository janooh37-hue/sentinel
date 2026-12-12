/**
 * /scan-back — every record whose signed copy never came back.
 *
 * Grouped by age so a 40-day item cannot hide behind a 5-day one. Reached from
 * the sidebar, the daily gate, and the dock.
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { BookRead } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { ArrowDownUp, Printer } from 'lucide-react'

import { ScanBackRow, ScanBackUploadZone } from './ScanBackRow'
import { ageDays, ageGroup, useFileSignedCopy, useScanBack, useScanBackUpload, type AgeGroup } from './useScanBack'

const GROUPS: readonly AgeGroup[] = ['overMonth', 'weeks', 'recent']

export function ScanBackPage(): React.JSX.Element | null {
  const { t } = useTranslation()
  const [scope, setScope] = useState<'mine' | 'all'>('mine')
  const [newestFirst, setNewestFirst] = useState(false)
  const { books, enabled, isLoading, isError, isFetching, refetch } = useScanBack(scope)
  const { file, busy } = useFileSignedCopy()
  const { upload, busy: autoBusy } = useScanBackUpload()

  const groups: Record<AgeGroup, BookRead[]> = { overMonth: [], weeks: [], recent: [] }
  // The endpoint orders by creation date, oldest first.
  for (const book of books) groups[ageGroup(ageDays(book.created_at))].push(book)
  const order = newestFirst ? [...GROUPS].reverse() : GROUPS

  if (!enabled) return null
  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Both bands stay full-width (the header rule reads across the page),
          but their content is centred on a reading measure — one record
          stretched across a 1900px desk monitor put the paper and its drop
          target at opposite edges of the screen. */}
      <header className="border-b border-border bg-surface px-3 py-3 sm:px-6 sm:py-5">
        <div className="mx-auto w-full max-w-4xl">
          <h1 className="flex items-center gap-2.5 text-xl font-bold tracking-tight rtl:tracking-normal sm:text-2xl">
            {t('scanBack.title')}
            {!isError && books.length > 0 && (
              <span className="text-base font-medium tabular-nums text-muted-foreground">
                {books.length}
              </span>
            )}
          </h1>
          <p className="mt-0.5 text-[0.78em] text-muted-foreground sm:mt-1 sm:text-[0.82em]">{t('scanBack.blurb')}</p>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex rounded-md bg-surface-tinted p-1">
              {(['mine', 'all'] as const).map(value => (
                <Button key={value} variant="ghost" aria-pressed={scope === value}
                  className="aria-pressed:bg-surface aria-pressed:font-semibold aria-pressed:text-primary-text"
                  onClick={() => setScope(value)}>
                  {t(`scanBack.scope.${value}`)}
                </Button>
              ))}
            </div>
            {books.length > 1 && <Button variant="ghost" onClick={() => setNewestFirst(v => !v)}>
              <ArrowDownUp aria-hidden className="size-4" />
              {newestFirst ? t('scanBack.sort.newest') : t('scanBack.sort.oldest')}
            </Button>}
          </div>
        </div>
      </header>

      <div className="mx-auto w-full max-w-4xl flex-1 overflow-auto px-3 py-3 sm:px-6 sm:py-4">
        {isError && (
          <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-md border bg-surface p-4">
            <p className="text-sm text-destructive-text">{t(books.length ? 'scanBack.refreshError' : 'scanBack.loadError')}</p>
            <Button variant="secondary" disabled={isFetching} onClick={refetch}>{t('common.retry')}</Button>
          </div>
        )}
        <ScanBackUploadZone onFile={upload} busy={autoBusy || isError} />
        <div className="mt-3 sm:mt-4">
        {isLoading ? (
          <div className="flex flex-col gap-2">
            {Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-16 rounded-xl" />)}
          </div>
        ) : books.length === 0 ? (
          !isError && <EmptyState icon={Printer} message={t('scanBack.empty')} />
        ) : (
          order.map((g) => {
            const rows = groups[g]
            if (newestFirst) rows.reverse()
            if (rows.length === 0) return null
            return (
              <section key={g} className="mt-5 first:mt-0">
                <h2 className="mb-2 text-sm font-semibold tabular-nums">
                  {t(`scanBack.group.${g}`)} · {rows.length}
                </h2>
                {rows.map((b) => (
                  <ScanBackRow key={b.id} book={b} onFile={file} busy={busy || isError} />
                ))}
              </section>
            )
          })
        )}
        </div>
      </div>
    </div>
  )
}
