import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { api } from '@/lib/api'
import { bidi } from '@/lib/bidi'

/** Inside the sign confirmation: says when a Word-written paper closes with
 *  somebody else's name, and what the signed copy will print instead. Shows
 *  nothing when the paper stays as written; the server decides again when it is
 *  signed. The status region stays mounted so its text is announced. */
export function SigningClosingNotice({ bookId, versionId }: { bookId: number; versionId: number }): React.JSX.Element {
  const { t } = useTranslation()
  const { data, isError } = useQuery({
    queryKey: ['books', 'signing-closing', bookId, versionId],
    queryFn: () => api.getSigningClosing(bookId, versionId),
    staleTime: 0,
    gcTime: 0,
  })
  const written = bidi(data?.written_name ?? '')
  const checking = !data && !isError
  const replacing = data?.action === 'replace'
  let warning: string | null = null
  if (data?.action === 'unclear') warning = t('books.approval.closingUnclear', { name: written })
  else if (data?.action === 'unlisted') warning = t('books.approval.closingUnlisted', { name: written })
  else if (!data && isError) warning = t('books.approval.closingCheckFailed')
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
        <p role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-start text-foreground">
          {warning}
        </p>
      )}
    </>
  )
}
