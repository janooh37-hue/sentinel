import { api } from '@/lib/api'
import type { LedgerAttachmentMeta } from '@/lib/api'

import { UnifiedPreview, type PreviewFile } from './UnifiedPreview'
import { previewExtension } from './previewFormats'
import { loadPreviewOriginal } from './previewTransport'

interface AttachmentPreviewDialogProps {
  entryId: number
  scope?: 'mine' | 'all'
  attachments: LedgerAttachmentMeta[]
  startIndex: number
  request: object
  onClose: () => void
}

/** Authorized Email reader adapter. No Books or internal activity grant is
 * implied by being able to read a mailbox or use the viewer. */
export function AttachmentPreviewDialog({ entryId, scope, attachments, startIndex, request, onClose }: AttachmentPreviewDialogProps): React.JSX.Element | null {
  const files: PreviewFile[] = attachments.map((attachment) => ({
    id: attachment.index,
    name: attachment.name,
    size: attachment.size,
    previewPath: `/book-post/files/email/${entryId}/${attachment.index}/preview?scope=${scope ?? 'mine'}`,
    load: (signal) => loadPreviewOriginal(
      api.ledgerAttachmentUrl(entryId, attachment.index, { scope }),
      signal,
      previewExtension(attachment.name) === 'pdf' ? api.ledgerAttachmentUrl(entryId, attachment.index, { scope, base64: true }) : undefined,
    ),
  }))
  return <UnifiedPreview key={`${entryId}:${scope ?? 'mine'}`} files={files} startIndex={startIndex} request={request} onClose={onClose} inline />
}
