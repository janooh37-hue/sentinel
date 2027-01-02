import { lazy, Suspense, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api, ApiError, apiErrorMessage } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { PageError } from '@/pages/PageError'
import { nothingToShow } from '@/lib/keptRead'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { RECORDS_CAP } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { WordSteps } from './WordSteps'

const DocPdfCanvas = lazy(() => import('@/pages/application/DocPdfCanvas'))

export function WordTemplateSessionPage(): React.JSX.Element {
  const { sessionId } = useParams()
  const id = Number(sessionId)
  const navigate = useNavigate()
  const { t, i18n } = useTranslation()
  const locale = i18n.language.startsWith('ar') ? 'ar-AE' : 'en-GB'
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const recordsHome = has(RECORDS_CAP) ? '/books' : '/ledger'
  const [discardOpen, setDiscardOpen] = useState(false)
  const [opened, setOpened] = useState(false)
  const goBack = () => { if (window.history.state?.idx > 0) navigate(-1); else navigate(recordsHome) }
  const finishMutation = useMutation({
    mutationFn: () => api.finishTemplateSession(id),
    onMutate: () => toast.loading(t('books.word.savingTemplate')),
    onSuccess: (tpl, _vars, toastId) => {
      void qc.invalidateQueries({ queryKey: ['word-templates'] })
      qc.removeQueries({ queryKey: ['word-template-session', id] })
      toast.success(t('books.word.savedAsTemplate'), { id: toastId, description: tpl.name.replace(/\.docx$/i, '') })
      goBack()
    },
    onError: (err, _vars, toastId) => toast.error(apiErrorMessage(err), { id: toastId }),
  })
  const discardMutation = useMutation({
    mutationFn: () => api.discardTemplateSession(id),
    onSuccess: () => {
      qc.removeQueries({ queryKey: ['word-template-session', id] })
      toast.success(t('books.word.templateSessionDiscarded'))
      goBack()
    },
    onError: (err) => toast.error(apiErrorMessage(err)),
  })
  const active = !finishMutation.isSuccess && !discardMutation.isSuccess
  const sessionQuery = useQuery({
    queryKey: ['word-template-session', id],
    queryFn: () => api.getTemplateSession(id),
    enabled: active,
    refetchInterval: ({ state }) =>
      !active || (state.error instanceof ApiError && state.error.code === 'TEMPLATE_SESSION_NOT_FOUND') ? false : 1000,
    retry: false,
  })
  const session = sessionQuery.data
  const lastPutAt = session?.last_put_at ?? null
  // ponytail: history is per visit; refresh retains only the latest save. Upgrade to a server-side log for a durable history.
  const [saveHistory, setSaveHistory] = useState<{ token: string | undefined; times: string[] }>({ token: undefined, times: [] })
  if (saveHistory.token !== session?.token) {
    setSaveHistory({ token: session?.token, times: lastPutAt ? [lastPutAt] : [] })
  } else if (lastPutAt && !saveHistory.times.includes(lastPutAt)) {
    setSaveHistory({ ...saveHistory, times: [...saveHistory.times, lastPutAt] })
  }
  if (nothingToShow(sessionQuery)) return <PageError error={sessionQuery.error} retry={sessionQuery.refetch} />
  if (sessionQuery.error) return (
    <div className="space-y-3 p-3 sm:p-6">
      <p role="alert" className="text-destructive-text">{apiErrorMessage(sessionQuery.error)}</p>
      <Button variant="secondary" className="min-h-11" onClick={() => navigate(recordsHome, { replace: true })}>
        {t(has(RECORDS_CAP) ? 'books.record.back' : 'books.record.backToLedger')}
      </Button>
    </div>
  )
  if (!session) return <p className="p-3 text-muted-foreground sm:p-6">{t('common.loading')}</p>
  const busy = finishMutation.isPending || discardMutation.isPending

  return (
    <div className="flex flex-1 flex-col overflow-auto bg-background lg:overflow-hidden" dir={i18n.language.startsWith('ar') ? 'rtl' : 'ltr'}>
      <div className="h-2 shrink-0 bg-[#0d2845]" aria-hidden />
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-hairline bg-surface px-3 py-2.5 sm:gap-x-6 sm:gap-y-3 sm:px-6 sm:py-3">
        <h1 className="min-w-0 text-base font-semibold sm:text-lg"><bdi dir="auto">{session.name.replace(/\.docx$/i, '')}</bdi></h1>
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap sm:items-center lg:ms-auto">
          {/* Word launches from a REAL anchor (user gesture), never a location.href write: Chrome's protocol prompt can otherwise swallow clicks. */}
          <a href={session.word_url} onClick={() => setOpened(true)} className="inline-flex min-h-[44px] items-center justify-center rounded-lg bg-[#185abd] px-4 text-sm font-semibold text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-10">{t('books.word.openInWord')}</a>
          <Button variant="commit" size="commit" className="pointer-coarse:min-h-[44px]" disabled={!lastPutAt || busy} onClick={() => finishMutation.mutate()}>{t('books.word.finishTemplate')}</Button>
          <Button variant="ghost" disabled={busy} className="col-span-2 border border-accent/50 text-accent hover:bg-accent/10 pointer-coarse:min-h-[44px]" onClick={() => setDiscardOpen(true)}>{t('books.word.discard')}</Button>
        </div>
      </header>
      <div className="grid flex-1 lg:min-h-0 lg:grid-cols-[minmax(300px,360px)_1fr]">
        <section className="space-y-4 border-hairline px-3 py-3 sm:space-y-5 sm:px-6 sm:py-5 lg:overflow-auto lg:border-e" aria-label={t('books.word.details')}>
          <div className="space-y-1">
            <p className="text-sm">{t('books.word.templateSessionHint')}</p>
            <p className="text-xs text-muted-foreground">{t('books.word.createdAt')}: <bdi dir="auto">{new Date(session.created_at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })}</bdi></p>
          </div>
          <WordSteps opened={opened} saveTimes={saveHistory.times} finishLabel={t('books.word.finishTemplate')} />
        </section>
        <section aria-label={t('books.word.preview')} className={`${lastPutAt ? 'h-[65dvh] min-h-[360px] sm:h-[75vh] sm:min-h-[400px]' : 'h-40'} p-3 sm:p-4 lg:h-auto lg:min-h-0`}>
          {lastPutAt ? (
            <Suspense fallback={<p className="p-4">{t('common.loading')}</p>}>
              <DocPdfCanvas key={lastPutAt} pdfUrl={api.templateSessionPreviewUrl(id, lastPutAt)} />
            </Suspense>
          ) : (
            <p className="flex h-full items-center justify-center rounded-md border border-dashed border-hairline p-6 text-center text-sm text-muted-foreground">{t('books.word.previewAfterSave')}</p>
          )}
        </section>
      </div>
      <ConfirmDialog
        open={discardOpen}
        onOpenChange={setDiscardOpen}
        title={t('books.word.discardConfirmLabel')}
        description={t('books.word.discardTemplateConfirm')}
        confirmLabel={t('books.word.discardConfirmLabel')}
        onConfirm={() => discardMutation.mutate()}
        destructive
      />
    </div>
  )
}
