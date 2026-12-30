import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import type { SignerList } from './useSigner'

/** Says that the list of signers did not load, which is not the same as nobody being on it. */
export function SignerListError({ list }: { list: SignerList<unknown> }): React.JSX.Element | null {
  const { t } = useTranslation()
  if (!list.failed) return null
  return (
    <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-destructive">
      {t('application.pickerLoadError')}
      <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" disabled={list.retrying} onClick={list.retry}>
        {t('common.retry')}
      </Button>
    </div>
  )
}
