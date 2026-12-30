/** The signer of a Report by someone who signs only as themselves: their own name as
 *  text, never a picker, and their saved signature or a way to add it. */
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { SignatureDrawPanel } from '@/components/signature/SignatureDrawPanel'
import { Button } from '@/components/ui/button'
import { DialogContent, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { api, apiErrorMessage, type SessionUser } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'

export function OwnReportSigner({ user }: { user: SessionUser }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [drawing, setDrawing] = useState(false)
  const signature = useQuery({ queryKey: ['signatures', 'me'], queryFn: () => api.getSavedSignature(), enabled: !!user.employee_id })
  const save = useMutation({
    mutationFn: async (dataUrl: string) => api.uploadMySignature(await (await fetch(dataUrl)).blob()),
    onSuccess: () => {
      setDrawing(false)
      void qc.invalidateQueries({ queryKey: ['signatures', 'me'] })
    },
  })
  if (!user.employee_id) {
    return <p role="alert" className="mb-4 rounded-md border border-warning/30 bg-warning-soft px-4 py-3 text-sm text-warning">{t('errors.fleet.employeeRequired')}</p>
  }
  return (
    <div className="mb-4 rounded-md border border-hairline bg-surface-tinted px-4 py-3">
      <p className="text-xs font-medium text-muted-foreground">{t('application.ownSigner.label')}</p>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <bdi className="font-semibold text-foreground">{pickEmployeeName({ name_en: user.name_en ?? user.email, name_ar: user.name_ar }, i18n.language)}</bdi>
        <span className="font-mono text-sm text-muted-foreground" dir="ltr">{user.employee_id}</span>
        {signature.data && (
          <span className="inline-flex items-center rounded-sm border border-border-strong bg-white px-2 py-1">
            <img src={signature.data} alt={t('application.ownSigner.signatureAlt')} className="max-h-8 max-w-[150px]" />
          </span>
        )}
      </div>
      {signature.data === null && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <p className="text-sm text-warning">{t('errors.signatureRequired')}</p>
          <Button type="button" variant="outline" className="min-h-11" onClick={() => setDrawing(true)}>{t('application.ownSigner.add')}</Button>
        </div>
      )}
      {signature.isError && (
        <p role="alert" className="mt-2 text-sm text-destructive-text">
          {apiErrorMessage(signature.error)}{' '}
          <button type="button" className="min-h-11 underline underline-offset-2" onClick={() => void signature.refetch()}>{t('common.retry')}</button>
        </p>
      )}
      <DialogRoot open={drawing} onOpenChange={(open) => { if (!save.isPending) setDrawing(open) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('application.ownSigner.add')}</DialogTitle></DialogHeader>
          <div className="px-4 pb-4">
            <SignatureDrawPanel showSaveToProfile={false} busy={save.isPending} onUse={(dataUrl) => { save.mutate(dataUrl) }} />
            {save.isError && <p role="alert" className="mt-2 text-sm text-destructive-text">{apiErrorMessage(save.error)}</p>}
          </div>
        </DialogContent>
      </DialogRoot>
    </div>
  )
}
