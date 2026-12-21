import { useTranslation } from 'react-i18next'

import { DocumentViewer } from '@/components/ui/document-viewer-dialog'
import { api, type LeaveRead } from '@/lib/api'
import { generatedDocViewerItem } from '@/lib/docPreview'
import { fileViewerItem } from '@/lib/fileViewerItem'
import { useServiceLabel } from '@/pages/books/serviceLabels'
import { dateLocale, fmtDayMonthYear } from './report/fmt'

/** Only the selected leave's fresh, authorized detail supplies paper links. */
export function LeavePaperPreview({ leave }: { leave: LeaveRead }): React.JSX.Element | null {
  if (!leave.linked_documents?.length && !leave.certificate_path) return null
  return <LeavePapers leave={leave} />
}

function LeavePapers({ leave }: { leave: LeaveRead }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const label = useServiceLabel(t('leaves.report.paperFallback'))
  const locale = dateLocale(i18n.language)
  const items = (leave.linked_documents ?? []).toReversed().map((doc) => generatedDocViewerItem({
    id: doc.id,
    name: `${label(doc.template_id)} · ${fmtDayMonthYear(doc.created_at, locale)}`,
  }))
  const certificate = leave.certificate_path?.split('/').pop()
  if (certificate) {
    items.push(fileViewerItem({ name: certificate, mediaType: '', url: api.leaveCertificateUrl(leave.id) }))
  }
  return (
    <div className="h-[clamp(25rem,100dvh-19rem,48rem)] min-w-0 shrink-0 lg:h-[clamp(25rem,100dvh-22rem,48rem)]" data-leave-papers data-print-hide>
      <DocumentViewer key={items.map((item) => item.downloadUrl).join(',') + (leave.certificate_path ?? '')} items={items} />
    </div>
  )
}
