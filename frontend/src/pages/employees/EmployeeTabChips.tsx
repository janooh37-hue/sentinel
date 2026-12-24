/**
 * Manual activation keeps arrow navigation from loading unrelated panels
 * or closing an editor. Enter and Space activate the focused button.
 */

import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { revealRailItem } from '@/components/employees/revealRailItem'

export type Tab =
  | 'documents'
  | 'profile'
  | 'leaves'
  | 'training'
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
  messages: number
  profileGaps: number
  /** Attendance days needing a decision; null hides the chip's badge. */
  attendance: number | null
}

interface Props {
  active: Tab
  counts: Counts
  onChange: (next: Tab) => void
  /** The Training chip needs `training.view`. */
  showTraining?: boolean
  /** The Uniform chip is a peer tab only for users holding `uniform.view`. */
  showUniform?: boolean
  /** The Armory chip also requires access to the employee file. */
  showArmory?: boolean
}

const ORDER: Tab[] = [
  'profile',
  'documents',
  'leaves',
  'training',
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
  showTraining = false,
  showUniform = false,
  showArmory = false,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const list = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState<Tab | null>(null)
  const tabs = ORDER.filter((tab) => (tab !== 'training' || showTraining) && (tab !== 'uniform' || showUniform) && (tab !== 'armory' || showArmory))
  const tabStop = focused && tabs.includes(focused) ? focused : active

  useLayoutEffect(() => {
    const bar = list.current
    revealRailItem(bar, bar?.querySelector('[tabindex="0"]'))
  }, [tabStop, i18n.language])

  function moveFocus(event: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const rtl = (document.documentElement.dir || i18n.dir()) === 'rtl'
    let next: number
    switch (event.key) {
      case 'Home': next = 0; break
      case 'End': next = tabs.length - 1; break
      case 'ArrowLeft': next = index + (rtl ? 1 : -1); break
      case 'ArrowRight': next = index + (rtl ? -1 : 1); break
      default: return
    }
    event.preventDefault()
    list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[(next + tabs.length) % tabs.length]?.focus({ preventScroll: true })
  }

  return (
    <div
      ref={list}
      className="mb-4 flex flex-nowrap gap-1 overflow-x-auto border-b border-hairline pb-2 [scrollbar-width:none] md:flex-wrap md:overflow-visible"
      role="tablist"
      aria-label={t('employees.lookup.fileTitle')}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(null)
      }}
    >
      {tabs.map((tab, index) => {
        const isActive = active === tab

        let badge: string | number | null = null
        if (tab === 'profile') badge = counts.profileGaps > 0 ? counts.profileGaps : null
        else if (tab === 'documents') badge = counts.documents
        else if (tab === 'leaves') badge = counts.leaves
        else if (tab === 'absences') badge = counts.absences
        else if (tab === 'messages') badge = counts.messages
        else if (tab === 'attendance') badge = counts.attendance
        else if (tab === 'violations') badge = counts.violations

        return (
          <button
            key={tab}
            role="tab"
            id={`employee-tab-${tab}`}
            aria-controls="employee-tab-panel"
            aria-selected={isActive}
            tabIndex={tabStop === tab ? 0 : -1}
            type="button"
            onFocus={() => setFocused(tab)}
            onKeyDown={(event) => moveFocus(event, index)}
            onClick={() => onChange(tab)}
            className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-2 text-[0.84em] font-semibold transition-colors focus-visible:outline-none! focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring md:min-h-9 pointer-coarse:min-h-11 ${
              isActive
                ? 'bg-primary-soft text-primary-text underline decoration-2 underline-offset-4'
                : 'text-muted-foreground hover:bg-surface hover:text-foreground'
            }`}
          >
            {t(
              tab === 'uniform' ? 'assets.uniform.uniform'
                : tab === 'armory' ? 'assets.armory.armory'
                : `employee.tab.${tab}`,
            )}
            {badge !== null && (
              <span
                dir="ltr"
                className={tab === 'profile'
                  ? 'rounded-md bg-warning-soft px-1.5 text-xs font-semibold tabular-nums text-warning'
                  : 'text-xs font-medium tabular-nums'}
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
