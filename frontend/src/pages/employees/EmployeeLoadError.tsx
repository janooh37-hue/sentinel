import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { ApiError, apiErrorMessage } from '@/lib/api'

export function EmployeeLoadError({ error, retry }: {
  error: Error
  retry: () => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const denied = error instanceof ApiError && (error.status === 401 || error.status === 403)
  return (
    <div role="alert" className="mx-auto flex w-full max-w-[1240px] flex-wrap items-center gap-3 px-4 py-4 text-sm text-destructive-text md:px-8">
      {denied ? apiErrorMessage(error) : t('employees.activity.employeeLoadError')}
      <Button type="button" variant="secondary" onClick={retry}>{t('common.retry')}</Button>
    </div>
  )
}
