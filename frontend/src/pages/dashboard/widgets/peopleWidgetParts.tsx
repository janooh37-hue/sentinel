import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { WIDGET_SUPPORT } from '@/components/dashboard/WidgetFrame'
import { DashboardAlert } from '@/components/dashboard/DashboardAlert'
import type { DashboardOnLeaveItem } from '@/lib/api'
import { englishPart, splitBilingual } from '@/lib/bilingualValue'
import { isTrainingLabel, trainingHref } from '@/lib/training'
import { leaveSubtypeLabel } from '@/pages/employees/attendance/attendanceStatusLabel'
import { summaryEmployeeName } from './peopleWidgetData'

export const PEOPLE_LINK = 'rounded-sm text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'
export const PEOPLE_BIG = 'text-[1.5em] font-semibold leading-tight tabular-nums text-foreground'
const PEOPLE_ROW_LAYOUT = 'flex min-w-0 items-center gap-2 py-2 text-start'
const PEOPLE_ROW_LINK = 'rounded-lg hover:bg-surface-tinted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'
export const PEOPLE_ROW = `${PEOPLE_ROW_LAYOUT} ${PEOPLE_ROW_LINK}`
export const PEOPLE_META = `${WIDGET_SUPPORT} text-muted-foreground`
export const PEOPLE_NAME = 'block text-sm font-medium leading-snug [overflow-wrap:anywhere]'


export function PeopleFeedback({ pending, retry }: { pending?: boolean; retry: () => unknown }): React.JSX.Element {
  const { t } = useTranslation()
  return pending ? (
    <div role="status" aria-label={t('common.loading')} className="space-y-2 motion-safe:animate-pulse">
      <div className="h-7 w-1/3 rounded bg-surface-tinted" />
      <div className="h-3 w-3/4 rounded bg-surface-tinted" />
    </div>
  ) : (
    <DashboardAlert compact message={t('common.loadError')} onRetry={retry} />
  )
}

export function MorePeople({ count, to, label }: { count: number; to: string; label: string }): React.JSX.Element {
  return count > 0 ? <Link to={to} className={`${PEOPLE_LINK} ${WIDGET_SUPPORT} inline-flex min-h-11 shrink-0 items-center border-t border-hairline sm:min-h-8`}>{label}</Link> : <></>
}


export function PeopleAvatar({ name }: { name: string }): React.JSX.Element {
  const parts = name.trim().split(/\s+/)
  const initials = parts.map((part) => part[0]).filter(Boolean)
  return <span aria-hidden className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-[0.75em] font-semibold text-primary">{[initials[0], initials.length > 1 ? initials.at(-1) : parts[0]?.[1]].join('').toUpperCase()}</span>
}

/** The record behind a row, or plain text for a course this user may not open. */
export function LeaveItemLink({ item, className, linkClassName = PEOPLE_LINK, children }: { item: DashboardOnLeaveItem; className: string; linkClassName?: string; children: React.ReactNode }): React.JSX.Element {
  if (item.training_course_id == null && isTrainingLabel(englishPart(item.leave_type))) {
    return <span className={className}>{children}</span>
  }
  return <Link to={trainingHref({ course_id: item.training_course_id, leave_id: item.leave_id })} className={`${className} ${linkClassName}`}>{children}</Link>
}

export function LeaveWidgetRow({ item, language, when }: { item: DashboardOnLeaveItem; language: string; when: string }): React.JSX.Element {
  const { t } = useTranslation()
  const name = summaryEmployeeName(item, language)
  return (
    <li className="min-h-0">
      <LeaveItemLink item={item} className={PEOPLE_ROW_LAYOUT} linkClassName={PEOPLE_ROW_LINK}>
        <span className="min-w-0 flex-1">
          <bdi className={PEOPLE_NAME}>{name}</bdi>
          <span className={`${PEOPLE_META} block`}><bdi dir="ltr" className="font-mono">{item.employee_id}</bdi> · {item.training_course_name
            ? leaveSubtypeLabel(t, `${englishPart(item.leave_type)}: ${item.training_course_name}`)
            : t(`leaves.type.${item.leave_type}`, { defaultValue: splitBilingual(item.leave_type, language) })}</span>
        </span>
        <span className={`${WIDGET_SUPPORT} max-w-[45%] text-end text-warning`}>{when}</span>
      </LeaveItemLink>
    </li>
  )
}
