import type { DocViewerItem } from '@/components/ui/document-viewer-dialog'
import { api, type VaultEntry } from '@/lib/api'

export interface PreviewDoc {
  id: number
  name: string
}

export function generatedDocViewerItem(doc: PreviewDoc): DocViewerItem {
  const pdfUrl = api.documentDownloadUrl(doc.id, 'pdf')
  return {
    name: doc.name,
    kind: 'pdf',
    pdfBase64Url: `${pdfUrl}&encoding=base64`,
    openUrl: pdfUrl,
    downloadUrl: pdfUrl,
  }
}

export function vaultPdfViewerItem(employeeId: string, entry: VaultEntry): DocViewerItem {
  const downloadUrl = api.vaultDownloadUrl(employeeId, entry.kind, entry.filename)
  return {
    name: entry.filename,
    kind: 'pdf',
    pdfBase64Url: api.vaultBase64Url(employeeId, entry.kind, entry.filename),
    openUrl: downloadUrl,
    downloadUrl,
  }
}
