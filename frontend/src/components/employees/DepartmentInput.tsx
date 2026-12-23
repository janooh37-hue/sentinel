import { forwardRef, useId } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Input, type InputProps } from '@/components/ui/input'
import { api } from '@/lib/api'

/** Free text that suggests the departments in use: the department decides Al Wathba 1 or 2. */
export const DepartmentInput = forwardRef<HTMLInputElement, Omit<InputProps, 'list'> & { action?: React.ReactNode }>(
  function DepartmentInput({ action, ...props }, ref) {
    const { t } = useTranslation()
    const listId = useId()
    const hintId = useId()
    const { data } = useQuery({
      queryKey: ['employees', 'departments'],
      queryFn: api.listEmployeeDepartments,
      staleTime: 60_000,
    })
    return (
      <>
        <div className="flex gap-2">
          <Input ref={ref} dir="auto" autoComplete="off" {...props} aria-describedby={[props['aria-describedby'], hintId].filter(Boolean).join(' ')} list={listId} />
          {action}
        </div>
        <datalist id={listId}>
          {data?.map(({ name, site }) => <option key={name} value={name}>{t(`employees.site.${site}`)}</option>)}
        </datalist>
        <p id={hintId} className="text-xs text-muted-foreground">{t('employees.site.hint')}</p>
      </>
    )
  },
)
