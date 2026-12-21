import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { DocumentViewerDialog } from '@/components/ui/document-viewer-dialog'
import { api } from '@/lib/api'
import { generatedDocViewerItem } from '@/lib/docPreview'
import { fileViewerItem } from '@/lib/fileViewerItem'
import { leaveEmployeeName } from './leaveEmployeeName'
import { useServiceLabel } from '@/pages/books/serviceLabels'
import { dateLocale, fmtDayMonthYear } from './report/fmt'
import { useLeaveSnapshot } from './useLeaveSnapshot'

interface Props {
  leaveId: number
  /** Omitted when opened from the record's View certificate action. */
  onDetails?: () => void
  onClose: () => void
}

export function LeavePaperPreview({ leaveId, onDetails, onClose }: Props): React.JSX.Element | null {
  const { t, i18n } = useTranslation()
  const label = useServiceLabel(t('leaves.report.paperFallback'))
  // A cached decision response may have no links. Ask for the viewer's current
  // readable papers on each intentional open, never for the entire register.
  const detail = useLeaveSnapshot(['leave', leaveId], () => api.getLeave(leaveId), 'fresh')
  const leave = detail.data
  const documents = onDetails ? leave?.linked_documents : undefined
  const certificate = leave?.certificate_path?.split('/').pop()
  const hasPapers = !!documents?.length || !!certificate
  useEffect(() => {
    if (leave && !hasPapers) (onDetails ?? onClose)()
  }, [leave, hasPapers, onDetails, onClose])

  if (!leave) {
    return (
      <DialogRoot open onOpenChange={(open) => { if (!open) onClose() }}>
        <DialogContent aria-describedby={undefined} onCloseAutoFocus={(event) => event.preventDefault()}>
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
  if (!hasPapers) return null

  const locale = dateLocale(i18n.language)
  const employee = leaveEmployeeName(leave, i18n.language)
  const items = (documents ?? []).toReversed().map((doc) => generatedDocViewerItem({
    id: doc.id,
    name: `${label(doc.template_id)} · ${fmtDayMonthYear(doc.created_at, locale)}`,
  }))
  if (certificate) {
    items.push(fileViewerItem({ name: certificate, mediaType: '', url: api.leaveCertificateUrl(leaveId) }))
  }
  return (
    <DocumentViewerDialog
      key={items.map((item) => item.downloadUrl).join(',')}
      items={items}
      subtitle={employee === leave.employee_id ? employee : `${employee} · ${leave.employee_id}`}
      footerAction={onDetails && (
        <Button type="button" variant="secondary" className="min-h-11" onClick={onDetails}>
          {t('leaves.report.expandRow')}
        </Button>
      )}
      onClose={onClose}
    />
  )
}
