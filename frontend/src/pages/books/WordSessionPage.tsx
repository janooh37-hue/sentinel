import { lazy, Suspense, useContext, useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api, ApiError, apiErrorMessage } from '@/lib/api'
import { AuthContext } from '@/lib/authContext'
import { RECORDS_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { useIsMobile } from '@/lib/useIsMobile'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DialogRoot, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { SavedRecordActions } from '@/components/books/SavedRecordActions'
import { pickEmployeeName } from '@/lib/employeeName'
import { booksLedgerHref, createdRecordState, readLedgerReturn } from '@/pages/ledger/booksLedgerReturn'
import { WordSteps } from './WordSteps'

const DocPdfCanvas = lazy(() => import('@/pages/application/DocPdfCanvas'))

export function WordSessionPage(): React.JSX.Element {
  const { id } = useParams()
  const bookId = Number(id)
  const navigate = useNavigate()
  const { t, i18n } = useTranslation()
  const locale = i18n.language.startsWith('ar') ? 'ar-AE' : 'en-GB'
  const { has } = useCapabilities()
  const isMobile = useIsMobile()
  const qc = useQueryClient()
  // Set only when this session was started by New book on the Ledger Books desk.
  const ledgerReturn = readLedgerReturn(useLocation().state, has, useContext(AuthContext)?.user)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [opened, setOpened] = useState(false)
  const [templateAction, setTemplateAction] = useState<'save' | 'new' | null>(null)
  const [templateName, setTemplateName] = useState('')
  const bookQuery = useQuery({ queryKey: ['books', bookId], queryFn: () => api.getBook(bookId) })
  const sessionQuery = useQuery({
    queryKey: ['word-session', bookId],
    queryFn: () => api.getWordSession(bookId),
    retry: false,
  })
  const session = sessionQuery.data
  const finishMutation = useMutation({
    mutationFn: () => api.finishWordSession(bookId),
    onMutate: () => toast.loading(t('books.word.finishing')),
    onSuccess: (book, _vars, toastId) => {
      qc.setQueryData(['books', bookId], book)
      void qc.invalidateQueries({ queryKey: ['books'] })
      void qc.invalidateQueries({ queryKey: ['word-session', bookId] })
      toast.success(t('books.word.finished'), { id: toastId, reference: book.ref_number })
    },
    onError: (err, _vars, toastId) => toast.error(apiErrorMessage(err), { id: toastId, reference: bookQuery.data?.ref_number }),
  })
  // Per-call callbacks stop observing when the user leaves this page. A slow
  // conversion still updates the cache and toast without replacing a new task.
  const finish = () => finishMutation.mutate(undefined, {
    onSuccess: (book) => {
      if (ledgerReturn) navigate(booksLedgerHref(ledgerReturn, book.id), {
        replace: true, state: createdRecordState(ledgerReturn, book.id),
      })
    },
  })
  const noActiveSession = sessionQuery.error instanceof ApiError && sessionQuery.error.status === 409 && sessionQuery.error.code === 'NO_ACTIVE_SESSION'
  const finishedBook = finishMutation.data ?? (noActiveSession ? bookQuery.data : undefined)
  const active = Boolean(session) && !finishedBook && !noActiveSession
  const saveStatusQuery = useQuery({
    queryKey: ['word-save-status', session?.token],
    queryFn: () => api.getWordSaveStatus(bookId),
    enabled: active,
    refetchInterval: active ? 1000 : false,
  })
  const lastPutAt = saveStatusQuery.data?.last_put_at ?? session?.last_put_at ?? null
  const hasSave = lastPutAt != null
  // ponytail: history is per visit; refresh retains only the latest save. Upgrade to a server-side log for a durable history.
  const [saveHistory, setSaveHistory] = useState<{ token: string | undefined; times: string[] }>({ token: undefined, times: [] })
  if (saveHistory.token !== session?.token) {
    setSaveHistory({ token: session?.token, times: lastPutAt ? [lastPutAt] : [] })
  } else if (lastPutAt && !saveHistory.times.includes(lastPutAt)) {
    setSaveHistory({ ...saveHistory, times: [...saveHistory.times, lastPutAt] })
  }
  useEffect(() => {
    if (active && lastPutAt && lastPutAt !== session?.last_put_at) {
      void qc.invalidateQueries({ queryKey: ['word-session', bookId] })
    }
  }, [active, bookId, lastPutAt, qc, session?.last_put_at])
  const classificationsQuery = useQuery({
    queryKey: ['books', 'classifications'], queryFn: () => api.listBookClassifications(), staleTime: Infinity,
  })
  const classification = classificationsQuery.data?.items.find((c) => c.code === bookQuery.data?.classification_code)
  const isAr = i18n.language.startsWith('ar')
  const preparerG = bookQuery.data?.submitted_by_g
  // The book carries only the English display name; the lookup supplies the Arabic name and position.
  const preparerQuery = useQuery({
    queryKey: ['employee-lookup', preparerG],
    queryFn: () => api.getEmployeeLookup(preparerG!),
    enabled: !!preparerG,
    retry: false,
    staleTime: 60_000,
  })
  const preparer = preparerQuery.data
  const preparerPosition = preparer && (isAr ? preparer.position_ar || preparer.position : preparer.position)
  // From the desk the Word page replaced the form, so the entry under it is the desk place itself.
  const goBack = () => {
    if (ledgerReturn && 'draftId' in ledgerReturn) navigate(booksLedgerHref(ledgerReturn), { replace: true })
    else if (window.history.state?.idx > 0) navigate(-1)
    else if (ledgerReturn) navigate(booksLedgerHref(ledgerReturn), { replace: true })
    else navigate(has(RECORDS_CAP) ? '/books' : '/ledger')
  }
  const discardMutation = useMutation({
    mutationFn: () => api.discardWordSession(bookId),
    onSuccess: (book) => {
      void qc.invalidateQueries({ queryKey: ['books'] })
      toast.success(t(book.voided_at ? 'books.toast.voided' : 'books.toast.wordSessionDiscarded'), { reference: book.ref_number })
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })
  const saveTemplateMutation = useMutation({
    mutationFn: () => api.saveBookAsTemplate(bookId, templateName.trim()),
    onMutate: () => toast.loading(t('books.word.savingTemplate')),
    onSuccess: (tpl, _vars, toastId) => {
      setTemplateAction(null)
      void qc.invalidateQueries({ queryKey: ['word-templates'] })
      toast.success(t('books.word.savedAsTemplate'), {
        id: toastId, reference: bookQuery.data?.ref_number, description: tpl.name.replace(/\.docx$/i, ''),
      })
    },
    onError: (err, _vars, toastId) => toast.error(apiErrorMessage(err), { id: toastId, reference: bookQuery.data?.ref_number }),
  })
  const newTemplateMutation = useMutation({
    mutationFn: () => api.createTemplateSession(templateName.trim()),
    onSuccess: (s) => navigate(`/books/word-templates/${s.id}`),
    onError: (err) => toast.error(apiErrorMessage(err)),
  })
  const book = finishedBook ?? bookQuery.data
  const latest = finishedBook?.versions?.at(-1)
  const signedPdf = latest?.signed_pdf_url
  const pdfUrl = signedPdf ? `${signedPdf}${signedPdf.includes('?') ? '&' : '?'}rev=signed` : latest?.pdf_url
  const canSaveTemplate = has('books.templates') && (finishedBook
    ? latest?.template_id === 'General Book' || latest?.template_id === 'Security Permit'
    : book?.service_id === 'General Book')
  const openTemplateDialog = (action: 'save' | 'new') => {
    setTemplateName(action === 'save' ? (session?.subject ?? book?.subject ?? '') : '')
    setTemplateAction(action)
  }
  const error = bookQuery.error ?? (!noActiveSession ? sessionQuery.error : null)
  if (error) return (
    <div role="alert" className="flex flex-wrap items-center gap-3 p-3 sm:p-6">
      <span className="text-sm text-destructive">{apiErrorMessage(error)}</span>
      <Button type="button" variant="outline" disabled={bookQuery.isFetching || sessionQuery.isFetching} onClick={() => {
        if (bookQuery.isError) void bookQuery.refetch()
        if (sessionQuery.isError && !noActiveSession) void sessionQuery.refetch()
      }}>{t('common.retry')}</Button>
    </div>
  )
  if (!book || (!session && !finishedBook)) return <p className="p-3 text-muted-foreground sm:p-6">{t('common.loading')}</p>

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background lg:overflow-hidden" dir={i18n.language.startsWith('ar') ? 'rtl' : 'ltr'}>
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline bg-surface px-3 py-2.5 sm:gap-x-6 sm:gap-y-3 sm:px-6 sm:py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-4">
          <h1 className="text-base font-semibold sm:text-lg">{t(finishedBook ? 'books.word.finishedPageTitle' : 'books.word.sessionTitle')}</h1>
          <bdi dir="ltr" className="break-all font-mono text-sm font-semibold tabular-nums text-primary">{session?.ref_number ?? book.ref_number}</bdi>
        </div>
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center lg:ms-auto">
          {!finishedBook && <>
            {/* Word launches from a REAL anchor (user gesture), never a location.href write: Chrome's protocol prompt can otherwise swallow clicks. */}
            {isMobile ? (
              <p className="col-span-2 text-sm text-muted-foreground">{t('books.word.needsPc')}</p>
            ) : (
              <a href={session!.word_url} onClick={() => setOpened(true)} className="inline-flex min-h-10 items-center justify-center rounded-md border border-border bg-surface px-4 text-sm font-semibold text-foreground hover:bg-surface-tinted focus-visible:ring-2 focus-visible:ring-ring">{t('books.word.openInWord')}</a>
            )}
            <Button variant="commit" size="commit" className="pointer-coarse:min-h-[44px]" disabled={!hasSave || finishMutation.isPending || discardMutation.isPending} onClick={finish}>{t('books.word.finish')}</Button>
            <Button variant="ghost" disabled={finishMutation.isPending || discardMutation.isPending} className="text-destructive hover:text-destructive" onClick={() => setDiscardOpen(true)}>{t('books.word.discard')}</Button>
            {has('books.templates') && <span className="mx-1 hidden h-6 w-px bg-hairline sm:block" aria-hidden />}
          </>}
          {/* Templates are desk work: hidden on phones to keep the bar to the session's own actions. */}
          {canSaveTemplate && <Button variant="outline" className="hidden sm:inline-flex" disabled={(!finishedBook && !hasSave) || saveTemplateMutation.isPending} onClick={() => openTemplateDialog('save')}>{t(finishedBook ? 'books.word.saveAsTemplate' : 'books.word.saveDraftAsTemplate')}</Button>}
          {has('books.templates') && <Button variant="outline" className="hidden sm:inline-flex" onClick={() => openTemplateDialog('new')}>{t('books.word.newTemplateInWord')}</Button>}
        </div>
      </header>
      {/* DOM order is the phone order (status → paper → details); lg places status and details in one side column. */}
      <div className="grid flex-1 lg:min-h-0 lg:grid-cols-[minmax(300px,360px)_1fr] lg:grid-rows-[auto_1fr]">
        <section aria-label={t(finishedBook ? 'books.word.finishedPageTitle' : 'books.word.sessionTitle')} className="border-hairline px-3 pb-2 pt-3 sm:px-6 sm:pt-5 lg:col-start-1 lg:row-start-1 lg:border-e lg:pb-5">
          {finishedBook
            ? <SavedRecordActions bookId={bookId} refNumber={book.ref_number} detail={book.subject ?? undefined} />
            : !isMobile && <WordSteps opened={opened} saveTimes={saveHistory.times} finishLabel={t('books.word.finish')} />}
        </section>
        <section aria-label={t('books.word.preview')} className={`${(finishedBook ? pdfUrl : lastPutAt) ? 'h-[65dvh] min-h-[360px] sm:h-[75vh] sm:min-h-[400px]' : 'h-40'} p-3 sm:p-4 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:h-auto lg:min-h-0`}>
          {finishedBook ? (
            pdfUrl ? (
              <Suspense fallback={<p className="p-4">{t('common.loading')}</p>}>
                <DocPdfCanvas key={pdfUrl} pdfUrl={pdfUrl} docxUrl={latest?.docx_url ?? undefined} />
              </Suspense>
            ) : (
              <p className="flex h-full items-center justify-center gap-1 rounded-md border border-dashed border-hairline p-6 text-sm text-muted-foreground">
                {t('books.word.pdfPending')}{' '}
                {latest?.docx_url && <a href={latest.docx_url} className="text-primary underline">DOCX</a>}
              </p>
            )
          ) : lastPutAt ? (
            <Suspense fallback={<p className="p-4">{t('common.loading')}</p>}>
              <DocPdfCanvas key={lastPutAt} pdfUrl={api.wordSessionPreviewUrl(bookId, lastPutAt)} />
            </Suspense>
          ) : (
            <p className="flex h-full items-center justify-center rounded-md border border-dashed border-hairline p-6 text-center text-sm text-muted-foreground">{t('books.word.previewAfterSave')}</p>
          )}
        </section>
        <section aria-labelledby="word-details-heading" className="border-t border-hairline px-3 pb-8 pt-4 sm:px-6 sm:pt-5 lg:col-start-1 lg:row-start-2 lg:overflow-auto lg:border-e">
          <h2 id="word-details-heading" className="mb-3 text-xs font-semibold text-muted-foreground">{t('books.word.details')}</h2>
          <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm [&_dt]:text-muted-foreground">
            <div className="contents"><dt>{t('books.word.subject')}</dt><dd className="font-semibold"><bdi dir="auto">{(finishedBook ? book.subject : session?.subject) || '—'}</bdi></dd></div>
            {book.classification_code && <div className="contents"><dt>{t('books.word.classification')}</dt><dd>
              <span className="font-medium"><bdi dir="ltr">{book.classification_code}</bdi>{classification && <> · <bdi dir="auto">{isAr ? classification.name_ar : classification.name_en}</bdi></>}</span>
              {classification && isAr && <span className="block text-xs text-muted-foreground">{classification.unit_ar}</span>}
            </dd></div>}
            {!finishedBook && <>
              <div className="contents"><dt>{t('books.word.recipient')}</dt><dd><bdi dir="auto">{session?.recipient_name || '—'}</bdi></dd></div>
              {session?.cc.length ? <div className="contents"><dt>{t('books.word.cc')}</dt><dd><ul>{session.cc.map((name, index) => <li key={index}><bdi dir="auto">{name}</bdi></li>)}</ul></dd></div> : null}
              <div className="contents"><dt>{t('books.word.templateUsed')}</dt><dd><bdi dir="auto">{session?.template_name?.replace(/\.docx$/i, '') ?? t('books.word.templateNone')}</bdi></dd></div>
            </>}
            <div className="contents"><dt>{t('books.word.preparedBy')}</dt><dd>
              <bdi dir="auto" className="font-medium">{preparer ? pickEmployeeName(preparer, i18n.language) : pickEmployeeName({ name_en: book.submitted_by_name ?? '', name_ar: book.submitted_by_name_ar }, i18n.language) || '—'}</bdi>
              {(preparerG || preparerPosition) && <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                {preparerG && <bdi dir="ltr" className="font-mono tabular-nums text-primary">{preparerG}</bdi>}
                {preparerG && preparerPosition && <span aria-hidden>·</span>}
                {preparerPosition && <bdi dir="auto">{preparerPosition}</bdi>}
              </span>}
            </dd></div>
            <div className="contents"><dt>{t('books.word.createdAt')}</dt><dd><bdi dir="auto">{new Date(book.created_at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}</bdi></dd></div>
          </dl>
        </section>
      </div>
      <ConfirmDialog open={discardOpen} onOpenChange={setDiscardOpen} title={t('books.word.discardConfirmLabel')} description={t(book.versions?.length ? 'books.word.discardReopenConfirm' : 'books.word.discardConfirm')} confirmLabel={t('books.word.discardConfirmLabel')} onConfirm={() => discardMutation.mutate(undefined, { onSuccess: goBack })} destructive />
      <DialogRoot open={templateAction != null} onOpenChange={(open) => { if (!open) setTemplateAction(null) }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t(templateAction === 'new' ? 'books.word.newTemplateInWord' : 'books.word.saveAsTemplate')}</DialogTitle>
            <DialogDescription>{t(templateAction === 'new' ? 'books.word.templateSessionHint' : 'books.word.saveAsTemplateHint')}</DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-3 px-4 py-3"
            onSubmit={(event) => {
              event.preventDefault()
              if (!templateName.trim()) return
              if (templateAction === 'new') newTemplateMutation.mutate()
              else saveTemplateMutation.mutate()
            }}
          >
            <input
              autoFocus dir="auto"
              aria-label={t('books.word.saveAsTemplateName')}
              value={templateName}
              onChange={(event) => setTemplateName(event.target.value)}
              className="rounded-lg border border-hairline bg-transparent px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setTemplateAction(null)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={!templateName.trim() || saveTemplateMutation.isPending || newTemplateMutation.isPending}>
                {t(templateAction === 'new' ? 'books.word.createTemplateSession' : 'common.save')}
              </Button>
            </div>
          </form>
        </DialogContent>
      </DialogRoot>
    </div>
  )
}
