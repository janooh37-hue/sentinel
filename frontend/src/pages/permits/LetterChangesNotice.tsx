/**
 * LetterChangesNotice — says that the letter, edited in Word, lists other people or
 * vehicles than the permit, and takes them over. A Word save normally does this by itself;
 * this is for letters edited before that, and for rows that could not be read.
 */
import { Trans, useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileSymlink } from 'lucide-react'

import { api, ApiError, apiErrorMessage, type PermitLetterChanges } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { toast } from '@/lib/toast'
import { isGone, lostAccess, readWhileAllowed } from './lostAccess'

const CHANGES = [
  'people_added', 'people_changed', 'people_removed',
  'vehicles_added', 'vehicles_changed', 'vehicles_removed',
] as const satisfies readonly (keyof PermitLetterChanges)[]

export function LetterChangesNotice({
  permitId,
  reference,
  onUpdated,
}: {
  permitId: number
  reference?: string
  onUpdated: () => void
}): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const queryKey = ['permit', permitId, 'letter-changes'] as const
  const { data } = useQuery({
    queryKey,
    queryFn: () => readWhileAllowed(qc, () => api.getPermitLetterChanges(permitId)),
  })
  const update = useMutation({
    mutationFn: (token: string) => api.applyPermitLetterChanges(permitId, token),
    onSuccess: () => {
      onUpdated()
      toast.success(t('permits.letterChanges.done'), { reference })
    },
    onError: (err) => {
      if (lostAccess(qc, err)) qc.setQueryData(queryKey, null)
      // The permit under this closes once it is read again.
      else if (isGone(err)) void qc.invalidateQueries({ queryKey: ['permit', permitId] })
      // Refused because the list is no longer what was agreed to: show the present one.
      else if (err instanceof ApiError && err.status === 409) void qc.invalidateQueries({ queryKey })
      toast.error(apiErrorMessage(err))
    },
  })
  if (!data) return null
  const lines = CHANGES.filter((change) => data[change]?.length)
  const replaced = data.replaced ?? []
  const applies = lines.length > 0 || replaced.length > 0
  if (!applies && !data.unread?.length) return null
  const comma = i18n.language === 'ar' ? '، ' : ', '

  return (
    <section aria-label={t('permits.letterChanges.title')} className="flex flex-col gap-2 rounded-lg bg-warning-soft px-3 py-2.5 text-warning">
      <h3 className="font-semibold">{t('permits.letterChanges.title')}</h3>
      <ul className="list-disc ps-4">
        {lines.map((change) => (
          <li key={change}>
            {t(`permits.letterChanges.${change}`)}: <bdi>{data[change].join(comma)}</bdi>
          </li>
        ))}
        {replaced.map(({ old, new: next }) => (
          <li key={`${old} ${next}`}>
            <Trans
              i18nKey="permits.letterChanges.replaced"
              values={{ old, new: next }}
              components={{ old: <bdi />, new: <bdi /> }}
            />
          </li>
        ))}
        {data.unread?.map((row) => (
          <li key={row}>
            {t('permits.letterChanges.unread')}: <bdi>{row}</bdi>
          </li>
        ))}
      </ul>
      {applies && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="button" size="sm" className="h-11 md:h-9" disabled={update.isPending} onClick={() => update.mutate(data.token)}>
            <FileSymlink className="me-1.5 h-4 w-4" aria-hidden />
            {t('permits.letterChanges.update')}
          </Button>
          <span className="text-xs">{t('permits.letterChanges.keepsLetter')}</span>
        </div>
      )}
    </section>
  )
}
