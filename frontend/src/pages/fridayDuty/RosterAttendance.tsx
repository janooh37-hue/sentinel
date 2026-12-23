import { useTranslation } from 'react-i18next'

import type { FridayPerson } from '@/lib/fridayDutyApi'
import { AttendanceStatusDot } from '@/pages/employees/attendance/AttendanceStatusDot'
import { useRosterFormats } from './useRosterFormats'

/**
 * The roster says present, late or absent whoever's turn it was.
 * Before the Friday is recorded a missing scan is only a fact, never an absence.
 */
export function RosterAttendance({ row, recorded, detailed }: { row: FridayPerson; recorded: boolean; detailed?: boolean }) {
  const { t } = useTranslation()
  const { number } = useRosterFormats()
  const scan = row.attendance
  const present = scan?.state === 'present'
  if (!scan || (!present && row.status !== 'work')) return <span className="text-muted-foreground">—</span>
  const late = scan.late_minutes ?? 0
  const early = scan.early_exit_minutes ?? 0
  const state = scan.state === 'missing' ? (recorded ? 'absent' : 'pending')
    : !present ? scan.state === 'leave' ? 'leave' : 'pending' : late || early ? 'late' : 'verified'
  const label = scan.state === 'pending' ? t('fridayDuty.awaitingScans') : !present ? t(`attendance.state.${state}`)
    : [late > 0 && t('attendance.state.late'), early > 0 && t('fridayDuty.leftEarly')].filter(Boolean).join(t('fridayDuty.flagSeparator')) || t('attendance.state.verified')
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-0.5 text-foreground tabular-nums">
      <span className="inline-flex items-center gap-1.5 font-medium"><AttendanceStatusDot state={state} />{label}</span>
      {present && (detailed ? <span className="flex flex-wrap gap-x-3">
        <span>{t('attendance.tab.in')}{' '}<bdi dir="ltr">{scan.first_in ?? '—'}</bdi></span>
        <span>{t('attendance.tab.out')}{' '}<bdi dir="ltr">{scan.final_out ?? '—'}</bdi></span>
      </span> : <bdi dir="ltr" className="whitespace-nowrap">{scan.first_in ?? '—'} – {scan.final_out ?? '—'}</bdi>)}
      {detailed && late > 0 && <span className="text-warning">{t('fridayDuty.lateBy', { minutes: number.format(late) })}</span>}
      {detailed && early > 0 && <span className="text-warning">{t('attendance.hours.early', { minutes: number.format(early) })}</span>}
    </div>
  )
}
