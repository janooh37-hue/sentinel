import { BookText } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { ConfidentialityMark } from '@/components/books/ConfidentialityChip'
import { DocumentState } from '@/components/books/DocumentState'
import { documentErrorKind } from '@/components/books/documentError'
import { RecordThreadSection } from '@/components/books/RecordThreadSection'
import { useReplyActions } from '@/components/books/useReplyActions'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { RecordPapers } from '../records/RecordDossier'
import type { useSentRecord } from './useSentRecord'

export function SentRecord({ record: { bookId, book, error, retry } }: { record: ReturnType<typeof useSentRecord> }): React.JSX.Element | null {
  const { t } = useTranslation()
  const reply = useReplyActions(book)
  if (bookId === null) return null
  return <section aria-label={t('ledger.booksDesk.columns.papers')} className="mt-5 space-y-2">
    {book && <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
      <ConfidentialityMark level={book.confidentiality} />
      <span aria-hidden className="me-auto" />
      {reply.actions.map((action) => <Button key={action.key} variant="ghost" size="sm" className="min-h-11" onClick={action.onSelect}>{action.icon}{action.key === 'reply' ? t('ledger.booksDesk.replyWithBook') : action.label}</Button>)}
      <Link to={`/books/${bookId}`} className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'min-h-11' })}><BookText className="size-4" aria-hidden />{t('ledger.booksDesk.openInRecords')}</Link>
    </div>}
    <div className="flex h-[75dvh] min-h-96 flex-col overflow-hidden rounded-md border border-hairline">
      {error ? <DocumentState kind={documentErrorKind(error)} onRetry={retry} /> : book ? <RecordPapers book={book} /> : <DocumentState kind="loading" />}
    </div>
    {book && <RecordThreadSection book={book} />}
    {reply.dialog}
  </section>
}
