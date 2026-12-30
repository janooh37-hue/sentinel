import { useTranslation } from 'react-i18next'

import { unitLabel } from '@/lib/dutyUnits'
import { leaveEmployeeName } from '../leaveEmployeeName'
import { classifyLeaveType } from './kinds'
import { permitReason, type ReportSection } from './reportData'
import { kindLabel, numDate } from './reportDocument'

export function ReportRoster({ section }: { section: ReportSection }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { employees, days, lines } = section
  const stats = [
    [t('leaves.report.colEmployees'), employees],
    [t('leaves.report.colRecords'), lines.length],
    [t('leaves.report.colTotalDays'), days],
  ] as const
  const columns = ['colId', 'colName', 'colUnit', 'colKind', 'colReason', 'colDays']
  return (
    <>
      <dl className="mb-5 grid grid-cols-3 border-y-2 border-[#1c2632] py-3">
        {stats.map(([label, count]) => (
          <div key={label} className="flex items-baseline gap-2.5 border-s border-[#bfc5ca] ps-5 first:border-s-0 first:ps-0">
            <dt className="text-[12px] font-semibold">{label}</dt>
            <dd className="order-first text-[28px] leading-none font-extrabold tabular-nums">{count}</dd>
          </div>
        ))}
      </dl>
      <table className="w-full table-fixed border-collapse text-start text-[12px] leading-[1.45]">
        <colgroup>{['5%', '10%', '19%', '15%', '21%', '24%', '6%'].map((width) => <col key={width} style={{ width }} />)}</colgroup>
        <thead>
          <tr className="border-b-2 border-[#c5202a] text-[11px] text-[#465260]">
            <th scope="col" className="pb-2 text-start">#</th>
            {columns.map((key) => <th key={key} scope="col" className="pb-2 text-start last:text-end">{t(`leaves.report.${key}`)}</th>)}
          </tr>
        </thead>
        <tbody>
          {lines.map(({ row, unit, days: count, permit, serial }) => (
            <tr key={row.id} className="break-inside-avoid border-b border-[#c8cfd5] align-middle wrap-anywhere">
              <td className="pe-1 font-semibold tabular-nums">{serial}</td>
              <td className="pe-2"><bdi dir="ltr" className="font-mono text-[11px] text-[#515d68]">{row.employee_id}</bdi></td>
              <td className="py-3 pe-3">
                <bdi className="block text-[13px] font-bold">{leaveEmployeeName(row, i18n.language)}</bdi>
              </td>
              <td className="pe-3"><bdi>{unitLabel(unit, t) || t('dutyLocations.unassigned')}</bdi></td>
              <td className="pe-2">
                <strong className="block text-[12px] font-extrabold" style={{ color: classifyLeaveType(row.leave_type) === 'Leave Permit' ? '#ae1723' : '#183958' }}>
                  {kindLabel(t, i18n.language, row.leave_type)}
                </strong>
                <bdi dir="ltr" className="text-[10px] text-[#515d68] tabular-nums">{numDate(row.start_date)}</bdi>
              </td>
              <td className="pe-2"><bdi>{permit ? permitReason(row) : '—'}</bdi></td>
              <td className="text-end text-[15px] font-bold tabular-nums">{count}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}
