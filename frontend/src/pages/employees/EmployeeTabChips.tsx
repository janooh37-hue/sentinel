/**
 * Pill-chip tab bar for the Employee Detail page.
 *
 * Replaces the old underline EmployeeDetailTabs; chips are rounded-full pills.
 * The profile chip shows a warning-tinted badge when missing fields > 0.
 */

import { useTranslation } from 'react-i18next'

export type Tab =
  | 'documents'
  | 'profile'
  | 'leaves'
  | 'absences'
  | 'violations'
  | 'activity'
  | 'messages'
  | 'attendance'
  | 'uniform'
  | 'armory'

interface Counts {
  /** Authorized books + eligible filed PDFs; null hides the chip badge while vault data is unavailable. */
  documents: number | null
  leaves: string
  /** Absence days recorded this calendar year (stats.absence_days). */
  absences: number
  violations: number
  activity: number
  messages: number
  profileGaps: number
  /** Attendance days needing a decision; null hides the chip's badge. */
  attendance: number | null
}

interface Props {
  active: Tab
  counts: Counts
  onChange: (next: Tab) => void
  /** The Uniform chip is a peer tab only for users holding `uniform.view`. */
  showUniform?: boolean
  /** The Armory chip also requires access to the employee file. */
  showArmory?: boolean
}

const ORDER: Tab[] = [
  'profile',
  'documents',
  'leaves',
  'absences',
  'messages',
  'activity',
  'attendance',
  'violations',
  'uniform',
  'armory',
]

export function EmployeeTabChips({
  active,
  counts,
  onChange,
  showUniform = false,
  showArmory = false,
}: Props): React.JSX.Element {
  const { t } = useTranslation()

  return (
    <div
      className="mb-4 flex flex-nowrap gap-2 overflow-x-auto pb-1 [-webkit-overflow-scrolling:touch] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:flex-wrap md:overflow-visible md:pb-0"
      role="tablist"
    >
      {ORDER.filter((tab) => (tab !== 'uniform' || showUniform) && (tab !== 'armory' || showArmory)).map((tab) => {
        const isActive = active === tab

        let badge: string | number | null = null
        if (tab === 'profile') badge = counts.profileGaps > 0 ? counts.profileGaps : null
        else if (tab === 'documents') badge = counts.documents
        else if (tab === 'leaves') badge = counts.leaves
        else if (tab === 'absences') badge = counts.absences
        else if (tab === 'messages') badge = counts.messages
        else if (tab === 'activity') badge = counts.activity
        else if (tab === 'attendance') badge = counts.attendance
        else if (tab === 'violations') badge = counts.violations

        return (
          <button
            key={tab}
            role="tab"
            aria-selected={isActive}
            type="button"
            onClick={() => onChange(tab)}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-[0.82em] font-semibold transition-colors pointer-coarse:min-h-[44px] ${
              isActive
                ? 'bg-primary text-primary-foreground'
                : 'border border-border bg-surface text-muted-foreground hover:border-primary/40 hover:text-foreground'
            }`}
          >
            {t(
              tab === 'uniform' ? 'assets.uniform.uniform'
                : tab === 'armory' ? 'assets.armory.armory'
                : `employee.tab.${tab}`,
            )}
            {badge !== null && (
              <span
                className={
                  tab === 'profile' && !isActive
                    ? 'rounded-full bg-warning/15 px-1 text-[0.85em] font-medium text-warning'
                    : isActive
                      ? 'text-[0.85em] font-medium opacity-75'
                      : 'text-[0.85em] font-medium text-muted-foreground'
                }
              >
                {badge}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
