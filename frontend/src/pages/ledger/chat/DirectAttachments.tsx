import { BookOpen, History, Paperclip } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { isolateBidi } from '@/lib/useCapabilityCatalog'
import { type Chat, directLabel as label } from './directApi'

export function DirectAttachments({ entry, onPreview, onActivity, openRecord, opening }: {
  entry: Chat['ChatMessage']
  onPreview: (files: Chat['PostFile'][], index: number) => void
  onActivity?: (file: Chat['PostFile']) => void
  openRecord: (id: number, bookId: number) => void
  opening: boolean
}) {
  const { t } = useTranslation()
  if (!entry.files.length && !entry.records.length && !entry.hidden_records) return null
  return (
    <ul aria-label={t(label + 'attachments')} className="mt-1.5 flex flex-col divide-y divide-current/10">
      {entry.files.map((file, index) => <li key={`file-${file.id}`} className="flex min-w-0 items-center">
        <button type="button" onClick={() => onPreview(entry.files, index)}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded pe-2 text-start hover:underline">
          <Paperclip className="size-4 shrink-0" aria-hidden />
          <bdi className="min-w-0 wrap-anywhere">{file.name}</bdi>
        </button>
        {onActivity && <button type="button" onClick={() => onActivity(file)} title={t(label + 'fileActivity')}
          className="grid size-11 shrink-0 place-items-center rounded hover:bg-current/10"
          aria-label={t(label + 'fileActivityNamed', { name: isolateBidi(file.name) })}>
          <History className="size-4" aria-hidden />
        </button>}
      </li>)}
      {entry.records.map(record => <li key={`record-${record.book_id}`}>
        <button type="button" disabled={opening} onClick={() => openRecord(entry.id, record.book_id)}
          className="flex min-h-11 min-w-0 items-center gap-2 rounded text-start hover:underline disabled:opacity-60">
          <BookOpen className="size-4 shrink-0" aria-hidden />
          <span className="min-w-0 py-1.5">
            <bdi className="block wrap-anywhere">{record.title || record.reference}</bdi>
            <span className="text-xs"><bdi dir="ltr">{record.reference}</bdi>
              {record.version_no !== null && <> · {t(label + 'version', { version: record.version_no })}</>}
            </span>
          </span>
        </button>
      </li>)}
      {entry.hidden_records > 0 && <li className="py-2 text-xs">{t(label + 'restrictedRecord')}</li>}
    </ul>
  )
}
