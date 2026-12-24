import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import { useArmoryLocale } from './armoryFormat'
import { armoryErrorMessage } from './armoryQueries'

interface Props {
  query: { isError: boolean; error: unknown; data: unknown; refetch(): unknown }
  className?: string
}

/** A failed read: why nothing loaded or, above data already on screen, that it could not be refreshed. */
export function ArmoryReadFailure({ query, className }: Props): React.JSX.Element | null {
  const { t } = useArmoryLocale()
  if (!query.isError) return null
  return <div className={cn('flex flex-wrap items-center gap-2', className)}>
    <p role="alert" className="text-sm text-destructive-text">{query.data === undefined ? armoryErrorMessage(query.error) : t('assets.armory.refreshFailed')}</p>
    <Button type="button" variant="outline" className="min-h-11" onClick={() => void query.refetch()}>{t('assets.armory.retry')}</Button>
  </div>
}
