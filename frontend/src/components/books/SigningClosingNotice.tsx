import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { bidi } from '@/lib/bidi'
import type { SigningClosing } from './useSigningClosing'

/** Inside the sign confirmation: says when a Word-written paper closes with
 *  somebody else's name, and what the signed copy will print instead. Shows
 *  the original lines for explicit review when the title is unfamiliar. */
export function SigningClosingNotice({ closing }: { closing: SigningClosing }): React.JSX.Element {
  const { t } = useTranslation()
  const { isError, fetchStatus, refetch } = closing.query
  const checking = fetchStatus !== 'idle'
  const data = checking || isError ? undefined : closing.query.data
  const written = bidi(data?.written_name ?? '')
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
          : checking || data?.requires_confirmation ? 'text-start text-foreground' : 'sr-only'}
      >
        {checking && t('books.approval.closingChecking')}
        {replacing && (
          <>
            <p>{t('books.approval.closingReplaced', { name: written })}</p>
            <p className="font-semibold"><bdi>{data.name}</bdi></p>
            {data.title && <p><bdi>{data.title}</bdi></p>}
          </>
        )}
        {data?.requires_confirmation && <p>{t('books.approval.closingReview')}</p>}
      </div>
      {data?.requires_confirmation && (
        <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-start text-foreground">
          <div dir="auto" className="whitespace-pre-wrap rounded-md bg-surface px-3 py-2 font-medium [overflow-wrap:anywhere] [unicode-bidi:plaintext]">
            {data.closing_lines.join('\n')}
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-3">
            <input
              type="checkbox"
              className="size-5 shrink-0 accent-primary"
              checked={!!closing.confirmed}
              onChange={(event) => closing.setConfirmed(event.target.checked)}
            />
            {t(replacing ? 'books.approval.closingConfirmReplacement' : 'books.approval.closingConfirm')}
          </label>
        </div>
      )}
      {warning && (
        <div role="alert" className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-start text-foreground">
          <p>{warning}</p>
          {isError && <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>{t('common.retry')}</Button>}
        </div>
      )}
    </>
  )
}
