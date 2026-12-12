import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

export function LeaveRefreshNotice({ retry }: { retry: () => void }): React.JSX.Element {
  const { t } = useTranslation()
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      <p>{t('leaves.refreshFailed')}</p>
      <Button variant="secondary" className="min-h-11" onClick={retry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}
