export const FRIDAY_DUTY_MANAGE_CAP = 'friday_duty.manage'

export function fridayDutyHref(day?: string): string {
  return day ? `/friday-duty?${new URLSearchParams({ day })}` : '/friday-duty'
}
