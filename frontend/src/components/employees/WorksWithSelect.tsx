import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { OFFICE_UNIT, SCHEDULE_UNITS, type ScheduleUnit } from '@/lib/dutyUnits'

/** Whose schedule a member of the female staff follows: Official Hours unless chosen. */
export function WorksWithSelect({ id, value, disabled, onChange }: {
  id: string
  value: ScheduleUnit | null | undefined
  disabled?: boolean
  onChange: (unit: ScheduleUnit) => void
}): React.JSX.Element {
  return (
    <Select value={value ?? OFFICE_UNIT} disabled={disabled} onValueChange={(unit) => onChange(unit as ScheduleUnit)}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {SCHEDULE_UNITS.map((unit) => <SelectItem key={unit} value={unit}>{unit}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}
