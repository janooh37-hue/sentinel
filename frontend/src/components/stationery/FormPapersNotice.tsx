/** Shown where a paper waits for the choice of company form and it did not load. */
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { useFormPapers } from '@/lib/useStationery'

export function FormPapersNotice(): React.JSX.Element | null {
  const { t } = useTranslation()
  const papers = useFormPapers()
  if (papers.data || !papers.isError) return null
  return (
    <div role="alert" data-print-hide className="flex flex-wrap items-center gap-3 rounded-xl border border-hairline bg-surface p-3 text-sm">
      {t('stationery.loadFailed')}
      <Button type="button" variant="secondary" size="xs" onClick={() => void papers.refetch()}>{t('common.retry')}</Button>
    </div>
  )
}
