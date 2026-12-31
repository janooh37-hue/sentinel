import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { bidi } from '@/lib/bidi'
import type { SigningClosing } from './useSigningClosing'

/** Inside the sign confirmation: says when a Word-written paper closes with
 *  somebody else's name, and what the signed copy will print instead. Shows
 *  nothing when the paper stays as written; the server decides again when it is
 *  signed. The status region stays mounted so its text is announced. */
export function SigningClosingNotice({ closing }: { closing: SigningClosing }): React.JSX.Element {
  const { t } = useTranslation()
  const { data, isError, isFetching, refetch } = closing.query
  const written = bidi(data?.written_name ?? '')
  const checking = isFetching
  const replacing = !checking && data?.action === 'replace'
  let warning: string | null = null
  if (checking) warning = null
  else if (data?.action === 'unclear') warning = data.written_name ? t('books.approval.closingUnclear', { name: written }) : t('books.approval.closingMissing')
  else if (data?.action === 'unlisted') warning = t('books.approval.closingUnlisted', { name: written })
  else if (isError) warning = t('books.approval.closingCheckFailed')
  return (
    <>
      <div
        role="status"
        className={replacing
          ? 'space-y-1 rounded-lg border border-hairline bg-surface-tinted px-3 py-2 text-start text-foreground'
          : checking ? 'text-start' : 'sr-only'}
      >
        {checking && t('books.approval.closingChecking')}
        {replacing && (
          <>
            <p>{t('books.approval.closingReplaced', { name: written })}</p>
            <p className="font-semibold"><bdi>{data.name}</bdi></p>
            {data.title && <p><bdi>{data.title}</bdi></p>}
          </>
        )}
      </div>
      {warning && (
        <div role="alert" className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-start text-foreground">
          <p>{warning}</p>
          {isError && <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>{t('common.retry')}</Button>}
        </div>
      )}
    </>
  )
}
