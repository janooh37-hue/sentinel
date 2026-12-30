/**
 * EmployeeHeader — selected-employee strip inside the form card (TAMM §6.8).
 *
 * Default state: shows the picked employee inline — 28px avatar + name +
 * G-id · department + a small "Change" button.  Click Change → reveals
 * the EmployeePicker combobox.  Picking a new employee collapses back to
 * the inline strip.
 *
 * Replaces the old sticky top picker on the Application page so the form
 * area isn't dominated by an empty "Pick an employee…" input when nothing
 * is chosen.
 */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { Pencil, User } from 'lucide-react'

import { useRecordEmployee } from '@/components/application/recordEmployees'
import { api } from '@/lib/api'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { pickEmployeeName } from '@/lib/employeeName'

import { EmployeePicker } from './EmployeePicker'

type EmployeeHeaderProps =
  | { selectedId: string | null; onSelect: (id: string | null) => void }
  | { selectedId: string; onSelect?: never }

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('')
}

export function EmployeeHeader({ selectedId, onSelect }: EmployeeHeaderProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [editing, setEditing] = useState(false)

  const detailQuery = useQuery({
    queryKey: ['employee-lookup', selectedId],
    queryFn: () => api.getEmployeeLookup(selectedId!),
    enabled: !!selectedId,
    staleTime: 60_000,
  })

  const handleSelect = (id: string | null): void => {
    onSelect?.(id)
    if (id) setEditing(false)
  }

  const recorded = useRecordEmployee(selectedId)
  const detail = detailQuery.data
  const person = detail ?? recorded
  const name = person ? pickEmployeeName(person, i18n.language) : ''

  if (onSelect && (editing || !selectedId)) {
    return (
      <div className="mb-5">
        <label className="mb-1.5 block text-sm font-medium text-foreground">
          {t('application.employeeHeader.title', { defaultValue: 'Employee' })}{' '}
          <span className="text-accent">*</span>
        </label>
        <EmployeePicker selectedId={selectedId} onSelect={handleSelect} />
        {selectedId && (
          <div className="mt-2 flex items-center justify-between gap-3 text-sm text-muted-foreground max-md:flex-wrap">
            <span>{t('application.employeeChangeHint')}</span>
            <button type="button" onClick={() => setEditing(false)} className="min-h-11 font-medium text-primary-text hover:underline">
              {t('common.cancel')}
            </button>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="mb-5">
      <p className="mb-1.5 block text-[0.75em] font-semibold uppercase tracking-wider text-muted-foreground rtl:normal-case rtl:tracking-normal">
        {t('application.employeeHeader.title', { defaultValue: 'Employee' })}{' '}
        {onSelect && <span className="text-accent">*</span>}
      </p>
      <div className="flex items-center gap-3 rounded-lg border border-hairline px-3.5 py-2.5 max-md:grid max-md:grid-cols-[auto_minmax(0,1fr)] max-md:items-start">
        <Avatar className="h-7 w-7 bg-primary/10 text-primary">
          {selectedId && detail?.has_photo && (
            <AvatarImage
              src={`/api/v1/employees/${encodeURIComponent(selectedId)}/photo`}
              alt=""
            />
          )}
          <AvatarFallback className="text-[0.7em] font-semibold">
            {person ? initials(person.name_en) : <User className="h-3.5 w-3.5" />}
          </AvatarFallback>
        </Avatar>
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[0.86em] font-semibold text-foreground max-md:whitespace-normal max-md:[overflow-wrap:anywhere]">
            <bdi>{name || t(detailQuery.isError ? 'application.employeePicker.selectedLoadError' : 'common.loading')}</bdi>
          </span>
          <span className="flex items-center gap-1.5 text-[0.75em] text-muted-foreground max-md:flex-col max-md:items-start max-md:gap-0.5">
            <bdi dir="ltr" className="font-mono max-md:max-w-full max-md:[overflow-wrap:anywhere]">{selectedId}</bdi>
            {detail?.department && (
              <>
                <span className="text-faint max-md:hidden">·</span>
                <span className="truncate max-md:whitespace-normal max-md:[overflow-wrap:anywhere]">{detail.department}</span>
              </>
            )}
          </span>
        </div>
        {onSelect && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            aria-label={t('application.employeeHeader.change', { defaultValue: 'Change' })}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-md border bg-surface px-3 text-sm font-medium text-primary-text hover:bg-surface-tinted pointer-coarse:min-h-11 max-md:col-span-2 max-md:min-h-11 max-md:justify-self-start"
          >
            <Pencil className="h-3 w-3 shrink-0" aria-hidden />
            {t('application.employeeHeader.change', { defaultValue: 'Change' })}
          </button>
        )}
      </div>
    </div>
  )
}
