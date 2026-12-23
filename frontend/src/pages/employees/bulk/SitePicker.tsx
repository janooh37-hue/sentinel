import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { EMPLOYEE_SITES } from '@/lib/employeeSite'

/** Al Wathba 2 or 1 in one press. `optional` lets a second press clear the choice. */
export function SitePicker({ value, onChange, labelledBy, describedBy, disabled, optional = false }: {
  value: string
  onChange: (site: string) => void
  labelledBy: string
  describedBy?: string
  disabled?: boolean
  optional?: boolean
}): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="group" aria-labelledby={labelledBy} aria-describedby={describedBy} className="grid grid-cols-2 gap-2">
      {EMPLOYEE_SITES.map((site) => (
        <Button key={site} type="button" variant={value === site ? 'default' : 'secondary'} aria-pressed={value === site}
          className="h-11 px-2" disabled={disabled} onClick={() => onChange(optional && value === site ? '' : site)}>
          {t(`employees.site.${site}`)}
        </Button>
      ))}
    </div>
  )
}
