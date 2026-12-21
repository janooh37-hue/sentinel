import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { DocumentViewerDialog } from '@/components/ui/document-viewer-dialog'
import { api } from '@/lib/api'
import { generatedDocViewerItem } from '@/lib/docPreview'
import { useServiceLabel } from '@/pages/books/serviceLabels'
import { dateLocale, fmtDayMonthYear } from './report/fmt'
import { useLeaveSnapshot } from './useLeaveSnapshot'

interface Props {
  leaveId: number
  onDetails: () => void
  onClose: () => void
}

export function LeavePaperPreview({ leaveId, onDetails, onClose }: Props): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const label = useServiceLabel(t('leaves.report.paperFallback'))
  // A cached decision response may have no links. Ask for the viewer's current
  // readable papers on each intentional open, never for the entire register.
  const detail = useLeaveSnapshot(['leave', leaveId], () => api.getLeave(leaveId), 'fresh')
  const documents = detail.data?.linked_documents
  const ready = detail.data !== undefined
  useEffect(() => {
    if (ready && !documents?.length) onDetails()
  }, [ready, documents, onDetails])

  if (!ready) {
    return (
      <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
        <DialogContent>
          <DialogTitle>{t('viewer.title')}</DialogTitle>
          {detail.unavailable ? (
            <div role="alert">{t('leaves.report.leaveUnavailable')}</div>
          ) : detail.isError ? (
            <div role="alert" className="flex items-center justify-between gap-3">
              {t('common.loadError')}
              <Button onClick={() => void detail.refetch()}>{t('common.retry')}</Button>
            </div>
          ) : <div role="status">{t('common.loading')}</div>}
        </DialogContent>
      </DialogRoot>
    )
  }
  if (!documents?.length) return null

  const locale = dateLocale(i18n.language)
  return (
    <DocumentViewerDialog
      key={documents.map((doc) => doc.id).join(',')}
      items={documents.toReversed().map((doc) => generatedDocViewerItem({
        id: doc.id,
        name: `${label(doc.template_id)} · ${fmtDayMonthYear(doc.created_at, locale)}`,
      }))}
      footerAction={
        <button
          autoFocus
          type="button"
          className="inline-flex min-h-11 items-center rounded-full bg-white/10 px-3 text-sm font-medium hover:bg-white/20"
          onClick={onDetails}
        >
          {t('leaves.report.expandRow')}
        </button>
      }
      onClose={onClose}
    />
  )
}
