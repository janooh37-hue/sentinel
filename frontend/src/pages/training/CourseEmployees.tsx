import { useId } from 'react'
import { useQueries } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Label } from '@/components/ui/label'
import { api } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { EmployeePicker } from '@/pages/application/EmployeePicker'

/** Search, tap, repeat: each pick joins the list and the search stays ready. */
export function CourseEmployees({ value, onChange, exclude = [] }: {
  value: string[]
  onChange: (ids: string[]) => void
  /** People already on the course. */
  exclude?: string[]
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const id = useId()
  const people = useQueries({
    queries: value.map((employeeId) => ({
      queryKey: ['employee-lookup', employeeId],
      queryFn: () => api.getEmployeeLookup(employeeId),
      staleTime: 30_000,
    })),
  })
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>
        {t('training.form.employees')}
        {value.length > 0 && <span className="ms-1.5 font-normal tabular-nums text-muted-foreground">{value.length}</span>}
      </Label>
      <EmployeePicker
        inputId={id}
        ariaLabel={t('training.form.employees')}
        excludeIds={new Set([...value, ...exclude])}
        selectedId={null}
        onSelect={(employeeId) => {
          if (!employeeId || value.includes(employeeId)) return
          onChange([...value, employeeId])
        }}
      />
      {value.length > 0 && (
        <ul className="mt-1 flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
          {value.map((employeeId, index) => {
            const person = people[index]?.data
            const name = person ? pickEmployeeName(person, i18n.language) : employeeId
            return (
              <li key={employeeId} className="flex max-w-full items-center gap-1 rounded-md bg-surface-tinted ps-2.5 text-sm">
                <bdi className="truncate">{name}</bdi>
                <button
                  type="button"
                  aria-label={t('training.form.removeEmployee', { name })}
                  onClick={() => onChange(value.filter((item) => item !== employeeId))}
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:size-11"
                >
                  <X className="size-3.5" aria-hidden />
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
