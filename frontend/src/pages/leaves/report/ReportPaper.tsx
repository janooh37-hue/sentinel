/**
 * ReportPaper — the leave report as A4 sheets, in the UI language: one sheet
 * (or run of pages) per month, each a single table whose `thead` carries the
 * letterhead + month and whose `tfoot` carries the footer, because a table's
 * header and footer groups are what a browser repeats on every printed page.
 *
 * Two hosts: the Report view shows it on screen as a 1:1 preview (`onScreen`),
 * and the Register view mounts it paper-only while the browser prints
 * (Ctrl+P). `print-leave-report` takes its own named @page (styles/print.css) with
 * the page counter; everything around it carries `data-print-hide`.
 *
 * The sheet pins its own ink and paper (not theme tokens): a dark-theme
 * operator still previews and prints dark text on a light sheet. Graph bars
 * are SVG fills, which the print stylesheet's background flattening can't
 * strip.
 */
import { useTranslation } from 'react-i18next'

import { FormPapersNotice } from '@/components/stationery/FormPapersNotice'
import { unitLabel } from '@/lib/dutyUnits'
import { useStationery } from '@/lib/useStationery'
import { cn } from '@/lib/utils'

import { ReportRoster } from './ReportRoster'
import { dateLocale, fmtDayMonthYear, fmtMonthYear } from './fmt'
import type { ReportSection } from './reportData'

const INK = '#1c1f24'
export const NAVY = '#0d2845'
export const CELL = 'border border-neutral-400 px-2 py-1 text-start align-middle'
const SHEET = cn(
  'w-full border-collapse',
  'mx-auto max-w-[210mm] bg-white shadow-sm ring-1 ring-border',
  'print:max-w-none print:shadow-none print:ring-0 print:break-after-page last:print:break-after-auto',
)

interface ReportPaperProps {
  sections: ReportSection[]
  /** "Leave report: Sick Leave". */
  title: string
  /** Already-translated scope lines (period, staff, status, employee). */
  facts: string[]
  /** Heading of the single empty sheet when nothing matched. */
  emptyHeading: string
  today: string
  signatures: boolean
  /** The one employee the report is about: their number picks the letterhead. */
  employeeId?: string | null
  /** A first sheet ahead of the months (the single-employee details); it
   * stands in for the empty sheet when no month has a counted day. */
  lead?: { heading: string; body: React.ReactNode }
  /** Also show the sheets on screen (the Report view's preview). */
  onScreen?: boolean
}

export function ReportPaper({
  sections,
  title,
  facts,
  emptyHeading,
  today,
  signatures,
  employeeId,
  lead,
  onScreen = false,
}: ReportPaperProps): React.JSX.Element {
  const paper = useStationery('Leave Report', employeeId)
  const { t, i18n } = useTranslation()
  const locale = dateLocale(i18n.language)
  if (!paper) return <FormPapersNotice />

  const sheet = (key: string, heading: string, body: React.ReactNode): React.JSX.Element => (
    <table key={key} className={SHEET} style={{ color: INK }}>
      <thead>
        <tr>
          <td className="px-[12mm] pt-[10mm] print:px-0 print:pt-0">
              <div className="mb-5 flex items-center justify-between gap-5">
                <div className="min-w-0">
                  <p className="text-[13px] font-bold text-[#ae1723]">{title}</p>
                  <p className="my-1 text-[28px] leading-tight font-extrabold">{heading}</p>
                  <p className="text-[11px] text-[#505a67]">{facts.join(' · ')}</p>
                </div>
                <img {...paper.logo} alt={paper.name} className={cn('w-auto shrink-0', paper.id === 'gssg' ? 'h-[9mm]' : 'h-[19mm]')} />
              </div>
          </td>
        </tr>
      </thead>
      <tfoot>
        <tr>
          <td className="px-[12mm] pb-[10mm] print:px-0 print:pb-0">
            <div className="mt-4 flex justify-between gap-4 border-t border-neutral-400 pt-1.5 text-[8.5px] text-neutral-600">
              <span>{`${paper.name} · ${title}`}</span>
              <span>{t('leaves.report.printedOn', { date: fmtDayMonthYear(today, locale) })}</span>
            </div>
          </td>
        </tr>
      </tfoot>
      <tbody>
        <tr>
          <td className="px-[12mm] align-top text-[10px] print:px-0">{body}</td>
        </tr>
      </tbody>
    </table>
  )

  return (
    <div className={cn('print-leave-report', onScreen ? 'flex flex-col gap-6 print:block' : 'hidden print:block')}>
      {lead && sheet('lead', lead.heading, lead.body)}
      {sections.length === 0
        ? !lead &&
          sheet(
            'empty',
            emptyHeading,
            <p className="py-10 text-center text-neutral-600">{t('leaves.report.emptyReport')}</p>,
          )
        : sections.map((s) => {
            const maxUnitDays = s.units[0].days
            return sheet(
              s.month,
              fmtMonthYear(s.month, locale),
              <>
                <ReportRoster section={s} />

                {s.days > 0 && <section className="mt-6 break-inside-avoid">
                  <h2 className="mb-2 text-[11px] font-bold" style={{ color: NAVY }}>
                    {t('leaves.report.daysByUnit')}
                  </h2>
                  <div className="grid grid-cols-[minmax(0,11rem)_1fr_auto] items-center gap-x-3 gap-y-1.5">
                    {s.units.map((u) => (
                      <div key={u.unit} className="contents">
                        <span className="truncate">
                          <bdi>{unitLabel(u.unit, t) || t('dutyLocations.unassigned')}</bdi>
                        </span>
                        {/* Bars grow from the inline start: mirrored in Arabic. */}
                        <svg className="h-3 w-full rtl:-scale-x-100" aria-hidden="true">
                          <rect width="100%" height="100%" fill="#ece9e1" />
                          <rect width={`${(u.days / maxUnitDays) * 100}%`} height="100%" fill={NAVY} />
                        </svg>
                        <span className="whitespace-nowrap text-end">
                          <b>{t('leaves.report.totalsDays', { count: u.days })}</b>
                          <span className="text-neutral-600">
                            {' · '}
                            {t('leaves.report.totalsEmployees', { count: u.employees })}
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>}

                {signatures && (
                  <section className="mt-10 grid break-inside-avoid grid-cols-2 gap-10">
                    {(['preparedBy', 'approvedBy'] as const).map((role) => (
                      <div key={role} className="flex flex-col gap-3">
                        <p className="font-bold">{t(`leaves.report.${role}`)}</p>
                        {(['sigName', 'sigSignature', 'sigDate'] as const).map((line) => (
                          <p key={line} className="flex items-end gap-2">
                            <span className="shrink-0 text-neutral-600">{t(`leaves.report.${line}`)}</span>
                            <span className="h-4 flex-1 border-b border-neutral-500" />
                          </p>
                        ))}
                      </div>
                    ))}
                  </section>
                )}
              </>,
            )
          })}
    </div>
  )
}
