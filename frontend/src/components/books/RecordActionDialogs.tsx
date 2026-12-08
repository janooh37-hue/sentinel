/**
 * Shared dialog host for record menu actions (used by both the row menu and the
 * preview pane so hosting logic lives in one place).
 */
import { useTranslation } from 'react-i18next'

import type { BookRead } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { isDeleteDraft } from '@/pages/books/recordDelete'
import { useRecordDelete } from '@/pages/books/RecordDeleteProvider'
import { ChangeConfidentialityDialog } from './ChangeConfidentialityDialog'
import { FileInFolderDialog } from './FileInFolderDialog'
import { LinkRecordDialog } from './LinkRecordDialog'
import { LinkedRecordsDialog } from './LinkedRecordsDialog'
import { RecordStateOverrideDialog } from './RecordStateOverrideDialog'
import { RevisionAccessPanel } from './RevisionAccessPanel'
import { SendRecordDialog } from './SendRecordDialog'
import { TrackDeliveryDialog } from './TrackDeliveryDialog'

export type RecordDialogKind =
  | 'send'
  | 'level'
  | 'link'
  | 'folder'
  | 'delivery'
  | 'thread'
  | 'override'
  | 'revision-access'
  | 'delete'

function DeleteRecordConfirm({
  book,
  onClose,
  onDeleted,
}: {
  book: BookRead
  onClose: () => void
  onDeleted?: (id: number) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const { scheduleDelete } = useRecordDelete()
  const deleteLabel = isDeleteDraft(book) ? t('books.record.deleteDraft') : t('books.record.delete')
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={t('books.record.deleteTitle', { ref: bidi(book.ref_number) })}
      description={t('books.record.deleteBody')}
      confirmLabel={deleteLabel}
      destructive
      onConfirm={() => {
        onClose()
        scheduleDelete([{ id: book.id, ref: book.ref_number }])
        onDeleted?.(book.id)
      }}
    />
  )
}

export function RecordActionDialogs({
  kind,
  book,
  onClose,
  onDeleted,
}: {
  kind: RecordDialogKind | null
  book: BookRead | null
  onClose: () => void
  onDeleted?: (id: number) => void
}): React.JSX.Element | null {
  if (!kind || !book) return null
  const onOpenChange = (open: boolean): void => {
    if (!open) onClose()
  }

  return (
    <>
      <SendRecordDialog book={book} open={kind === 'send'} onOpenChange={onOpenChange} />
      <ChangeConfidentialityDialog book={book} open={kind === 'level'} onOpenChange={onOpenChange} />
      <LinkRecordDialog book={book} open={kind === 'link'} onOpenChange={onOpenChange} />
      <FileInFolderDialog bookId={book.id} bookRef={book.ref_number} open={kind === 'folder'} onOpenChange={onOpenChange} />
      <TrackDeliveryDialog bookId={book.id} bookRef={book.ref_number} open={kind === 'delivery'} onOpenChange={onOpenChange} />
      <LinkedRecordsDialog book={book} open={kind === 'thread'} onOpenChange={onOpenChange} />
      {kind === 'override' ? <RecordStateOverrideDialog book={book} onClose={onClose} /> : null}
      {kind === 'revision-access' ? <RevisionAccessPanel bookId={book.id} onClose={onClose} /> : null}
      {kind === 'delete' ? (
        <DeleteRecordConfirm book={book} onClose={onClose} onDeleted={onDeleted} />
      ) : null}
    </>
  )
}
