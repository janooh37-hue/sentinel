import { lazy, Suspense, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, BookText, Check, FolderPlus, Maximize2, Minimize2, PenLine, Send } from 'lucide-react'
import { CheckboxItem, ItemIndicator } from '@radix-ui/react-dropdown-menu'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'

import { ConfidentialityMark } from '@/components/books/ConfidentialityChip'
import { DocumentState } from '@/components/books/DocumentState'
import { RecordRecipientsPanel } from '@/components/books/RecordRecipientsPanel'
import { RecordThreadSection } from '@/components/books/RecordThreadSection'
import { SendRecordDialog } from '@/components/books/SendRecordDialog'
import { useBookFolderFiling } from '@/components/books/useBookFolderFiling'
import { useReplyActions } from '@/components/books/useReplyActions'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { api, apiErrorMessage } from '@/lib/api'
import type { BookRead } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { formatInstantDmy } from '@/lib/formatDmy'
import { defaultPaperKey, paperKey, papersOf } from '@/pages/books/recordPapers'
import type { PaperKey } from '@/pages/books/recordPapers'

const RecordPaperViewer = lazy(() => import('@/pages/books/RecordPaperViewer'))

function Loading(): React.JSX.Element {
  return <div className="space-y-4 p-5" aria-busy="true"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-5 w-full" /><Skeleton className="h-5 w-1/2" /></div>
}

/** The papers of one Record: the same view in a dossier and in the correspondence that sent it. */
export function RecordPapers({ book }: { book: BookRead }): React.JSX.Element {
  const { t } = useTranslation()
  const [picked, setPicked] = useState<PaperKey | null>(null)
  const papers = useMemo(() => papersOf(book, { isScopedRole: false }), [book])
  const selected = picked && papers.some((paper) => paperKey(paper) === picked) ? picked : defaultPaperKey(book, papers)
  if (!papers.length) return <DocumentState kind="empty" title={t('ledger.booksDesk.noDocument')} body={t('ledger.booksDesk.noDocumentHint')} />
  return <Suspense fallback={<Loading />}><RecordPaperViewer papers={papers} selectedKey={selected} onSelectKey={setPicked} mode="pane" initialFit="width" compact /></Suspense>
}

function BookFolderMenu({ bookId, disabled }: { bookId: number; disabled: boolean }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const { folders, filing } = useBookFolderFiling(bookId, open && !disabled)
  return (
    <DropdownMenu open={open} onOpenChange={setOpen} dir={i18n.dir()}>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm" disabled={disabled}><FolderPlus className="h-4 w-4" aria-hidden />{t('ledger.booksDesk.folders.file')}</Button></DropdownMenuTrigger>
      <DropdownMenuContent className="max-h-80 max-w-xs overflow-y-auto" align="start">
        <p className="border-b border-hairline px-2.5 py-2 text-xs leading-relaxed text-muted-foreground">
          {t('ledger.booksDesk.folders.filingHint')}
        </p>
        {folders.isPending ? <DropdownMenuItem disabled>{t('common.loading')}</DropdownMenuItem> : folders.isError ? (
          <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void folders.refetch() }}>{t('ledger.booksDesk.folders.loadError')} {t('ledger.booksDesk.retry')}</DropdownMenuItem>
        ) : !folders.data?.length ? <DropdownMenuItem disabled>{t('ledger.booksDesk.folders.createFirst')}</DropdownMenuItem> : (
          [false, true].map((team) => {
            const group = folders.data.filter((folder) => folder.team === team)
            return group.length > 0 && <div key={String(team)}>
              <p className="px-2.5 py-2 text-xs font-medium text-muted-foreground">{t(team ? 'ledger.booksDesk.folders.team' : 'ledger.booksDesk.folders.personal')}</p>
              {group.map((folder) => (
                <CheckboxItem key={folder.id} checked={!!folder.has_book} disabled={filing.isPending} onSelect={(event) => event.preventDefault()} onCheckedChange={() => filing.mutate({ id: folder.id, hasBook: !!folder.has_book })}
                  className="relative flex cursor-pointer items-center gap-2 rounded-lg py-2 pe-3 ps-8 text-sm outline-none focus:bg-surface-tinted data-[disabled]:pointer-events-none data-[disabled]:opacity-50">
                  <ItemIndicator className="absolute start-2"><Check className="h-4 w-4" aria-hidden /></ItemIndicator>
                  <bdi className="break-words">{folder.name}</bdi>
                </CheckboxItem>
              ))}
            </div>
          })
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface DossierProps {
  bookId: number
  expanded: boolean
  onExpand: () => void
  onClose: () => void
  onWrite: () => void
}

/** A Record nobody has sent to or from this reader: filed in a folder, or just created here. */
export function RecordDossier({ bookId, ...props }: DossierProps): React.JSX.Element {
  const { t } = useTranslation()
  // Opening a Record is recorded only on its own delivery, never here.
  const detail = useQuery({
    queryKey: ['books', 'detail', bookId, null],
    queryFn: () => api.getBook(bookId, undefined, { markRead: false }),
    meta: { dropOnRefusal: true },
  })
  if (detail.data) return <Dossier key={bookId} book={detail.data} {...props} />
  return <div className="flex min-h-0 flex-1 flex-col">
    <div className="flex shrink-0 items-center border-b border-border bg-surface-raised px-3 py-2">
      <Button variant="ghost" size="sm" className="min-h-11" onClick={props.onClose}><ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />{t('ledger.booksDesk.backToList')}</Button>
    </div>
    {detail.isError
      ? <div role="alert" className="px-4 py-8 text-destructive"><p>{apiErrorMessage(detail.error)}</p><Button variant="outline" className="mt-3" onClick={() => void detail.refetch()}>{t('ledger.booksDesk.retry')}</Button></div>
      : <Loading />}
  </div>
}

function Dossier({ book, expanded, onExpand, onClose, onWrite }: Omit<DossierProps, 'bookId'> & { book: BookRead }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const [sendOpen, setSendOpen] = useState(false)
  const reply = useReplyActions(book)
  const facts: { label: string; value: ReactNode }[] = [
    { label: t('ledger.booksDesk.columns.createdBy'), value: <bdi>{pickEmployeeName({ name_en: book.created_by_name ?? '', name_ar: book.created_by_name_ar }, i18n.language)}</bdi> },
    { label: t('ledger.booksDesk.created'), value: <time dateTime={book.created_at} dir="ltr" className="font-mono tabular-nums">{formatInstantDmy(book.created_at)}</time> },
  ]
  const titleId = `book-title-${book.id}`
  const Expand = expanded ? Minimize2 : Maximize2
  const action = 'min-h-11 shrink-0'
  return (
    <article aria-labelledby={titleId} className="flex min-h-0 min-w-0 flex-1 flex-col bg-surface">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-hairline bg-surface-raised px-3 py-2 sm:px-5">
        <Button variant="ghost" size="sm" className={action} onClick={onClose}><ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden />{t('ledger.booksDesk.backToList')}</Button>
        <Button variant="ghost" className="hidden size-11 xl:inline-flex" aria-label={t(`ledger.booksDesk.${expanded ? 'collapse' : 'expand'}`)} onClick={onExpand}><Expand aria-hidden className="size-4" /></Button>
        <BookFolderMenu bookId={book.id} disabled={false} />
        <span aria-hidden className="me-auto" />
        {reply.actions.map((item) => <Button key={item.key} className={action} variant="outline" size="sm" onClick={item.onSelect}>{item.icon}{item.label}</Button>)}
        {book.access_scope === 'full' && <Button variant="outline" size="sm" className={action} onClick={onWrite}><PenLine className="size-4" aria-hidden />{t('ledger.post.writeWithBook')}</Button>}
        {book.can_send && <Button className={action} size="sm" onClick={() => setSendOpen(true)}><Send className="h-4 w-4 rtl:-scale-x-100" aria-hidden />{t('ledger.booksDesk.forward')}</Button>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[54rem] px-4 pt-5 pb-10 sm:px-6">
          <h2 id={titleId} className="max-w-[75ch] text-xl leading-snug font-semibold [overflow-wrap:anywhere]"><bdi>{book.subject || t('ledger.booksDesk.untitled')}</bdi></h2>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <bdi dir="ltr" className="font-mono tabular-nums">{book.ref_number}</bdi>
            <ConfidentialityMark level={book.confidentiality} />
            <Link to={`/books/${book.id}`} className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'ms-auto min-h-11' })}><BookText className="h-4 w-4" aria-hidden />{t('ledger.booksDesk.openInRecords')}</Link>
          </div>
          <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
            {facts.map(({ label, value }) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 break-words font-medium">{value}</dd></div>)}
          </dl>
          <div className="mt-5 flex h-[75dvh] min-h-96 flex-col overflow-hidden rounded-md border border-hairline"><RecordPapers book={book} /></div>
          <div className="mt-6 space-y-6"><RecordRecipientsPanel bookId={book.id} bookRef={book.ref_number} /><RecordThreadSection book={book} /></div>
        </div>
      </div>
      {book.can_send && <SendRecordDialog book={book} open={sendOpen} onOpenChange={setSendOpen} />}
      {reply.dialog}
    </article>
  )
}
