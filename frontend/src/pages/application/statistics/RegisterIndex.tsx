import { useTranslation } from 'react-i18next'

import type { InmatePopulation, InmateRegisterEntry } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { unitLabel } from '@/lib/dutyUnits'
import { formatRegisterDate } from './registerModel'

interface RegisterIndexProps {
  entries: readonly InmateRegisterEntry[]
  population: InmatePopulation
  expanded: boolean
  selectedId: string | null
  onSelect: (entry: InmateRegisterEntry) => void
}

export function RegisterIndex({
  entries,
  population,
  expanded,
  selectedId,
  onSelect,
}: RegisterIndexProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isExpat = population === 'expats'
  const columnCount = isExpat ? (expanded ? 7 : 6) : expanded ? 6 : 5

  return (
    <>
      {/* Mobile (< md): clean tap-to-view/edit person cards instead of wide scroll table */}
      <div className="flex flex-col gap-2 md:hidden">
        {entries.length === 0 ? (
          <div className="rounded-lg border border-hairline bg-surface-raised px-4 py-8 text-center text-sm text-muted-foreground">
            {t('inmateStats.index.emptyPopulation')}
          </div>
        ) : (
          entries.map((entry) => {
            const selected = entry.id === selectedId
            return (
              <button
                key={entry.id}
                type="button"
                aria-current={selected ? 'true' : undefined}
                onClick={() => onSelect(entry)}
                className={
                  selected
                    ? 'flex min-h-[44px] w-full flex-col gap-1.5 rounded-xl border border-primary/40 bg-primary-soft p-3 text-start transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                    : 'flex min-h-[44px] w-full flex-col gap-1.5 rounded-xl border border-hairline bg-surface p-3 text-start transition-colors hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                }
              >
                <div className="flex w-full items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs tabular-nums text-muted-foreground" dir="ltr">
                      #{entry.row_no}
                    </span>
                    <span className="font-medium text-foreground" dir="auto">
                      {entry.name}
                    </span>
                    {entry.manual ? (
                      <Badge tone="info">{t('inmateStats.inspector.manualBadge')}</Badge>
                    ) : null}
                    {entry.missing.length > 0 ? (
                      <Badge tone="warning">{t('inmateStats.inspector.pendingCompletion')}</Badge>
                    ) : null}
                  </div>
                  <span className="shrink-0 whitespace-nowrap font-mono text-xs text-muted-foreground" dir="ltr">
                    {formatRegisterDate(entry.violation_date, i18n.language)}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {entry.uid ? (
                    <span>
                      {t('inmateStats.columns.uid')}:{' '}
                      <bdi dir="ltr" className="font-mono text-foreground">
                        {entry.uid}
                      </bdi>
                    </span>
                  ) : null}
                  {isExpat && entry.nationality_label ? (
                    <span dir="auto" className="text-foreground">
                      {entry.nationality_label}
                    </span>
                  ) : null}
                  {entry.duty_unit ? (
                    <span dir="auto">{unitLabel(entry.duty_unit, t)}</span>
                  ) : null}
                </div>
                {expanded && entry.details_text ? (
                  <p className="line-clamp-2 text-xs text-muted-foreground" dir="auto">
                    {entry.details_text}
                  </p>
                ) : null}
              </button>
            )
          })
        )}
      </div>

      {/* Desktop (md+): sticky register table */}
      <div className="hidden max-h-[62vh] overflow-auto rounded-md md:block [&>div]:overflow-visible">
        <Table className={isExpat ? 'min-w-[760px]' : 'min-w-[680px]'}>
          <TableHeader className="sticky top-0 z-10 border-b border-hairline bg-surface-raised">
            <TableRow className="hover:bg-surface-raised">
              <TableHead className="w-12">{t('inmateStats.columns.no')}</TableHead>
              <TableHead className="min-w-48">{t('inmateStats.columns.name')}</TableHead>
              <TableHead className="min-w-36">{t('inmateStats.columns.uid')}</TableHead>
              {isExpat ? (
                <TableHead className="min-w-32">{t('inmateStats.columns.nationality')}</TableHead>
              ) : null}
              <TableHead className="min-w-32">{t('inmateStats.columns.date')}</TableHead>
              <TableHead className="min-w-36">{t('inmateStats.columns.dutyUnit')}</TableHead>
              {expanded ? (
                <TableHead className="max-w-[28rem]">{t('inmateStats.columns.details')}</TableHead>
              ) : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {entries.length === 0 ? (
              <TableRow>
                <TableCell colSpan={columnCount} className="py-10 text-center text-muted-foreground">
                  {t('inmateStats.index.emptyPopulation')}
                </TableCell>
              </TableRow>
            ) : null}
            {entries.map((entry) => {
              const selected = entry.id === selectedId
              return (
                <TableRow
                  key={entry.id}
                  aria-selected={selected}
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => onSelect(entry)}
                  className={selected ? 'bg-primary-soft hover:bg-primary-soft' : 'cursor-pointer'}
                >
                  <TableCell className="font-mono text-xs tabular-nums text-muted-foreground" dir="ltr">
                    {entry.row_no}
                  </TableCell>
                  <TableCell>
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation()
                        onSelect(entry)
                      }}
                      className="w-full rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                      aria-label={t('inmateStats.index.selectRow')}
                    >
                      <span className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium" dir="auto">
                          {entry.name}
                        </span>
                        {entry.manual ? (
                          <Badge tone="info">{t('inmateStats.inspector.manualBadge')}</Badge>
                        ) : null}
                        {entry.missing.length > 0 ? (
                          <Badge tone="warning">{t('inmateStats.inspector.pendingCompletion')}</Badge>
                        ) : null}
                      </span>
                    </button>
                  </TableCell>
                  <TableCell className="font-mono text-xs" dir="ltr">
                    {entry.uid}
                  </TableCell>
                  {isExpat ? <TableCell dir="auto">{entry.nationality_label}</TableCell> : null}
                  <TableCell className="whitespace-nowrap font-mono text-xs" dir="ltr">
                    {formatRegisterDate(entry.violation_date, i18n.language)}
                  </TableCell>
                  <TableCell dir="auto">{unitLabel(entry.duty_unit, t)}</TableCell>
                  {expanded ? (
                    <TableCell className="max-w-[28rem]">
                      <span className="block max-w-[28rem] truncate text-muted-foreground" dir="auto">
                        {entry.details_text}
                      </span>
                    </TableCell>
                  ) : null}
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
    </>
  )
}
