/**
 * AssignPopover — set/edit a single employee's work site, duty unit and post.
 *
 * Rendered as a small modal dialog (portals past any table clip). Unit and post
 * are free-form comboboxes backed by a native <datalist>: pick an existing
 * suggestion or type a new value. On save it PATCHes the employee and
 * invalidates `['employees']`.
 */

import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { WorksWithSelect } from '@/components/employees/WorksWithSelect'
import { toast } from '@/lib/toast'

import { api, type EmployeeLookupItem, apiErrorMessage } from '@/lib/api'
import { SCHEDULE_UNITS, isFemaleStaff, postsForUnit, unitLabel, unitOptions } from '@/lib/dutyUnits'
import {
  DialogRoot,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { pickEmployeeName } from '@/lib/employeeName'
import { EMPLOYEE_SITES, type EmployeeSite } from '@/lib/employeeSite'

export interface AssignPopoverProps {
  open: boolean
  employee: EmployeeLookupItem
  /** All roster employees — used to derive unit/post suggestions. */
  allEmployees: readonly EmployeeLookupItem[]
  onOpenChange: (open: boolean) => void
}

export function AssignPopover({
  open,
  employee,
  allEmployees,
  onOpenChange,
}: AssignPopoverProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const unitListId = useId()
  const postListId = useId()

  const [site, setSite] = useState(employee.site)
  const [unit, setUnit] = useState(employee.duty_unit ?? '')
  const [post, setPost] = useState(employee.duty_post ?? '')
  // Someone from a company goes on working its shifts unless another is chosen.
  const [worksWith, setWorksWith] = useState(
    employee.works_with ?? SCHEDULE_UNITS.find((name) => name === employee.duty_unit?.trim()),
  )

  const units = unitOptions(allEmployees)
  // Both sites hold the same units, so posts are suggested from the chosen site only.
  const posts = postsForUnit(
    allEmployees.filter((e) => isFemaleStaff(unit) || e.site === site),
    unit.trim(),
  )

  const mutation = useMutation({
    mutationFn: () =>
      api.updateEmployee(employee.id, {
        duty_unit: unit.trim() || null,
        duty_post: post.trim() || null,
        ...(isFemaleStaff(unit) && { works_with: worksWith ?? null }),
        ...(site !== employee.site && { site }),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['employees'] })
      toast.success(t('dutyLocations.assign.saved'))
      onOpenChange(false)
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{t('dutyLocations.assign.title')}</DialogTitle>
          <DialogDescription>
            <span className="font-mono">{employee.id}</span>
            {' · '}
            <span dir="auto">{pickEmployeeName(employee, i18n.language)}</span>
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 px-4 py-4 text-sm">
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${unitListId}-site`} className="text-xs font-semibold text-muted-foreground">
              {t('employees.fields.site')}
            </label>
            <select
              id={`${unitListId}-site`}
              value={site}
              onChange={(e) => setSite(e.target.value as EmployeeSite)}
              className={NATIVE_SELECT}
            >
              {EMPLOYEE_SITES.map((name) => <option key={name} value={name}>{t(`employees.site.${name}`)}</option>)}
            </select>
          </div>

          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${unitListId}-input`} className="text-xs font-semibold text-muted-foreground">
              {t('dutyLocations.field.unit')}
            </label>
            <input
              id={`${unitListId}-input`}
              list={unitListId}
              value={unit}
              dir="auto"
              autoComplete="off"
              placeholder={t('dutyLocations.field.unitPlaceholder')}
              onChange={(e) => setUnit(e.target.value)}
              className="h-9 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <datalist id={unitListId}>
              {units.map((u) => (
                <option key={u} value={u} label={unitLabel(u, t)} />
              ))}
            </datalist>
          </div>

          {isFemaleStaff(unit) && (
            <div className="flex flex-col gap-1.5">
              <label htmlFor={`${unitListId}-works-with`} className="text-xs font-semibold text-muted-foreground">
                {t('employees.fields.works_with')}
              </label>
              <WorksWithSelect id={`${unitListId}-works-with`} value={worksWith} onChange={setWorksWith} />
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <label htmlFor={`${postListId}-input`} className="text-xs font-semibold text-muted-foreground">
              {t('dutyLocations.field.post')}
            </label>
            <input
              id={`${postListId}-input`}
              list={postListId}
              value={post}
              dir="auto"
              autoComplete="off"
              placeholder={t('dutyLocations.field.postPlaceholder')}
              onChange={(e) => setPost(e.target.value)}
              className="h-9 rounded-md border border-input bg-surface px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <datalist id={postListId}>
              {posts.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button type="button" onClick={() => mutation.mutate()} disabled={mutation.isPending}>
            {t('common.save')}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
