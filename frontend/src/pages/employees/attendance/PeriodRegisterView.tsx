/** The register over a period: one block per company, one heading per day. */
import { useTranslation } from 'react-i18next'

import type { AttendancePeriodRow } from '@/lib/api'

import { registerDate } from './attendancePeriod'
import { groupByUnitAndPost, type StateInput } from './attendanceModel'
import { RegisterSection } from './RegisterView'

export function PeriodRegisterView({ rows, input, freshThrough, onOpenEmployee }: {
  rows: readonly AttendancePeriodRow[]
  input: StateInput
  freshThrough?: string | null
  onOpenEmployee: (employeeId: string) => void
}): React.JSX.Element {
  const { i18n } = useTranslation()
  return (
    <div className="mt-3 grid gap-3">
      {[...groupByUnitAndPost(rows).keys()].map((unit) => {
        const unitRows = rows.filter((row) => (row.duty_unit?.trim() || '—') === unit)
        const days = new Map<string, AttendancePeriodRow[]>()
        for (const row of unitRows) {
          const day = days.get(row.operational_date)
          if (day) day.push(row)
          else days.set(row.operational_date, [row])
        }
        return (
          <RegisterSection
            key={unit}
            rows={unitRows}
            groups={[...days].map(([iso, dayRows]) => ({
              key: iso, label: registerDate(iso, i18n.language), operationalDate: iso, rows: dayRows,
            }))}
            input={input}
            freshThrough={freshThrough}
            onOpenEmployee={onOpenEmployee}
            showDuty
            heading={<h3 className="text-[0.95em] font-extrabold"><bdi dir="auto">{unit}</bdi></h3>}
          />
        )
      })}
    </div>
  )
}
