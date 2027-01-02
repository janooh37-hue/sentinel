import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

/** Above an employee already on screen; `PageError` covers the case with nothing to show. */
export function EmployeeLoadError({ retry }: { retry: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="alert" className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center gap-3 px-4 py-4 text-sm text-destructive-text md:px-8">
      {t('employees.activity.employeeLoadError')}
      <Button type="button" variant="secondary" onClick={retry}>{t('common.retry')}</Button>
    </div>
  )
}
