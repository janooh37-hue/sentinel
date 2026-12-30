import { useTranslation } from 'react-i18next'

import { ConfidentialityMark } from '@/components/books/ConfidentialityChip'
import type { BookRead } from '@/lib/api'
import { bidi } from '@/lib/bidi'
import { pickEmployeeName } from '@/lib/employeeName'
import { formatDmy } from '@/lib/formatDmy'
import { cn } from '@/lib/utils'
import { startBookDrag } from './bookDrag'

/** A Record in a folder, laid out like the correspondence rows beside it. */
export function RecordRow({ book, selected, onOpen }: { book: BookRead; selected: boolean; onOpen: () => void }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const name = (en?: string | null, ar?: string | null) => pickEmployeeName({ name_en: en ?? '', name_ar: ar ?? null }, i18n.language)
  const subject = book.subject || t('ledger.booksDesk.untitled')
  const filedBy = name(book.filed_by_name, book.filed_by_name_ar)
  return <button type="button" data-book-id={book.id} aria-current={selected ? 'true' : undefined} onClick={onOpen}
    draggable onDragStart={(event) => startBookDrag(event, book.id, book.ref_number, subject, i18n.dir())}
    className={cn('grid min-w-0 flex-1 cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-s-[3px] py-3 pe-3 ps-7 text-start text-sm hover:bg-surface-tinted focus-visible:-outline-offset-2',
      selected ? 'border-primary! bg-primary/[0.08]' : 'border-transparent!')}>
    <span dir="auto" className={cn('truncate font-semibold', i18n.dir() === 'rtl' ? 'text-right' : 'text-left')}>{subject}</span>
    <time dateTime={book.created_at} dir="ltr" className="text-xs tabular-nums text-muted-foreground">{formatDmy(book.created_at.slice(0, 10))}</time>
    <span className="col-span-2 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <bdi dir="ltr" className="shrink-0 font-mono">{book.ref_number}</bdi>
      {book.priority === 'High' && <span className="shrink-0 font-semibold text-destructive-text">{t('ledger.desk.high')}</span>}
      <ConfidentialityMark level={book.confidentiality} />
      {filedBy && <span className="truncate">{t('ledger.booksDesk.folders.filedBy', { name: bidi(filedBy) })}
        {book.filed_at && <> · <time dateTime={book.filed_at} dir="ltr">{formatDmy(book.filed_at.slice(0, 10))}</time></>}</span>}
    </span>
  </button>
}
