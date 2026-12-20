import { useId, useState } from 'react'
import { useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { useFieldArray, useFormContext, useFormState, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { IconAction } from '@/components/ui/icon-action'
import { ApiError } from '@/lib/api'
import type { DutyCoverCrew, DutyCoverEmployee } from '@/lib/dutyCover'
import { pickEmployeeName } from '@/lib/employeeName'
import { cn } from '@/lib/utils'
import { EmployeePicker, type EmployeePickerSource } from '@/pages/application/EmployeePicker'
import { DutyCoverLocation } from './DutyCoverDetails'
import { DutyCoverTimingFields } from './DutyCoverTimingFields'
import type { CoverDraft } from './temporaryDutyDraft'

const errorClass = 'text-sm text-destructive-text'
const choiceClass = cn(
  'flex min-h-9 cursor-pointer items-center rounded-md px-2.5 text-sm font-medium text-muted-foreground transition-colors',
  'pointer-coarse:min-h-[44px] has-[:checked]:bg-surface has-[:checked]:text-foreground has-[:checked]:shadow-sm',
  'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring motion-reduce:transition-none',
)

export interface RowError {
  employeeId: string
  message: string
}

/** Employees in letter order; each follows the shared working time or its own. */
export function DutyCoverEmployees({ source, getEmployee, crews, rowError, adding, setAdding }: {
  source: EmployeePickerSource
  adding: boolean
  setAdding: (adding: boolean) => void
  getEmployee: (id: string) => Promise<DutyCoverEmployee>
  crews: UseQueryResult<DutyCoverCrew[]>
  rowError: RowError | null
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const id = useId()
  const queryClient = useQueryClient()
  const { control, getValues, setValue, clearErrors } = useFormContext<CoverDraft>()
  const { fields, append, move, remove } = useFieldArray({ control, name: 'rows' })
  const rows = useWatch({ control, name: 'rows' })
  const { errors } = useFormState({ control, name: 'rows' })
  const [addError, setAddError] = useState<string | null>(null)
  const added = new Set(rows.map((row) => row.employee.employee_id))

  async function add(employeeId: string | null): Promise<void> {
    if (!employeeId || added.has(employeeId) || adding) return
    setAdding(true)
    setAddError(null)
    try {
      // The search row alone is not proof: confirm eligibility before listing them.
      const employee = await queryClient.fetchQuery({
        queryKey: [...source.selectedKey, employeeId],
        queryFn: () => getEmployee(employeeId),
        staleTime: 0,
      })
      append({ employee, own: false, timing: getValues('shared') }, { shouldFocus: false })
      clearErrors('rows')
    } catch (error) {
      setAddError(t(error instanceof ApiError && error.status === 404
        ? 'dutyLocations.cover.errors.ineligible'
        : 'dutyLocations.cover.verifyEmployeeError'))
    } finally {
      setAdding(false)
    }
  }

  function reorder(from: number, to: number, fieldId: string): void {
    move(from, to)
    // Keep the keyboard on the moved row, on whichever arrow still applies.
    const last = fields.length - 1
    const direction = to === 0 ? 'down' : to === last ? 'up' : to < from ? 'up' : 'down'
    requestAnimationFrame(() => document.getElementById(`${id}-${direction}-${fieldId}`)?.focus())
  }

  function setOwn(index: number, own: boolean): void {
    if (own) setValue(`rows.${index}.timing`, getValues('shared'))
    setValue(`rows.${index}.own`, own)
    clearErrors(`rows.${index}.timing`)
  }

  const listError = errors.rows?.root ?? errors.rows
  const missing = Boolean(listError && 'type' in listError && listError.type === 'too_small')
  return (
    <div className="space-y-3">
      <fieldset disabled={adding} className="min-w-0 space-y-1.5">
        <label htmlFor={`${id}-search`} className="block text-sm font-medium">{t('dutyLocations.cover.addEmployee')}</label>
        <EmployeePicker
          inputId={`${id}-search`}
          ariaLabel={t('dutyLocations.cover.addEmployee')}
          ariaDescribedBy={`${id}-search-hint`}
          ariaInvalid={missing || Boolean(addError)}
          source={source}
          excludeIds={added}
          selectedId={null}
          onSelect={(value) => void add(value)}
        />
        <p id={`${id}-search-hint`} role={missing || addError ? 'alert' : undefined} className={missing || addError ? errorClass : 'text-sm text-muted-foreground'}>
          {adding ? t('dutyLocations.cover.checkingEmployee')
            : addError ?? t(missing ? 'dutyLocations.cover.pickEmployee' : 'dutyLocations.cover.employeeSearchHint')}
        </p>
      </fieldset>

      {fields.length > 0 && (
        <ol className="divide-y divide-hairline border-y border-hairline">
          {fields.map((field, index) => {
            const row = rows[index]
            if (!row) return null
            const name = pickEmployeeName(row.employee, i18n.language)
            const failed = rowError?.employeeId === row.employee.employee_id
            return (
              <li key={field.id} className="py-3" aria-invalid={failed || undefined}>
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 w-5 shrink-0 text-end text-sm font-semibold tabular-nums text-muted-foreground" aria-hidden>{index + 1}</span>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium leading-snug"><bdi>{name}</bdi></p>
                    <p className="mt-0.5 text-sm text-muted-foreground">
                      <bdi dir="ltr" className="font-mono tabular-nums">{row.employee.employee_id}</bdi>
                      {' · '}
                      <DutyCoverLocation unit={row.employee.home_unit} post={row.employee.home_post} />
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <IconAction id={`${id}-up-${field.id}`} aria-label={t('dutyLocations.cover.moveUp', { name })} disabled={index === 0} onClick={() => reorder(index, index - 1, field.id)}>
                      <ChevronUp className="size-4" aria-hidden />
                    </IconAction>
                    <IconAction id={`${id}-down-${field.id}`} aria-label={t('dutyLocations.cover.moveDown', { name })} disabled={index === fields.length - 1} onClick={() => reorder(index, index + 1, field.id)}>
                      <ChevronDown className="size-4" aria-hidden />
                    </IconAction>
                    <IconAction aria-label={t('dutyLocations.cover.remove', { name })} tone="danger" onClick={() => remove(index)}>
                      <X className="size-4" aria-hidden />
                    </IconAction>
                  </div>
                </div>
                <div className="mt-2 sm:ps-8">
                  <div role="radiogroup" aria-label={t('dutyLocations.cover.rowTiming', { name })} className="inline-flex rounded-lg bg-surface-tinted p-0.5">
                    {([false, true] as const).map((own) => (
                      <label key={String(own)} className={choiceClass}>
                        <input type="radio" name={`${id}-own-${field.id}`} checked={row.own === own} onChange={() => setOwn(index, own)} className="sr-only" />
                        {t(own ? 'dutyLocations.cover.ownTime' : 'dutyLocations.cover.sharedTime')}
                      </label>
                    ))}
                  </div>
                  {row.own && (
                    <div className="mt-3 rounded-lg bg-surface-tinted p-3 sm:p-4">
                      <DutyCoverTimingFields path={`rows.${index}.timing`} crews={crews} />
                    </div>
                  )}
                  {failed && <p role="alert" className={cn(errorClass, 'mt-2')}>{rowError.message}</p>}
                </div>
              </li>
            )
          })}
        </ol>
      )}
    </div>
  )
}
