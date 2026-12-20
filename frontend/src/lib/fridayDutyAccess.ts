export const FRIDAY_DUTY_MANAGE_CAP = 'friday_duty.manage'
export const FRIDAY_DUTY_VIEW_CAP = 'friday_duty.view'
export const FRIDAY_DUTY_READ_CAPS = [FRIDAY_DUTY_VIEW_CAP, FRIDAY_DUTY_MANAGE_CAP] as const

export function canViewFridayDuty(has: (capability: string) => boolean): boolean {
  return FRIDAY_DUTY_READ_CAPS.some(has)
}

export function fridayDutyHref(day?: string): string {
  return day ? `/friday-duty?${new URLSearchParams({ day })}` : '/friday-duty'
}
