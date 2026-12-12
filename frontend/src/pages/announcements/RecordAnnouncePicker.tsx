// frontend/src/pages/announcements/RecordAnnouncePicker.tsx
/**
 * RecordAnnouncePicker — search records and attach one to a group announcement.
 *
 * Left: record search (api.listBooks). Right: a pdf.js preview of the
 * selected record's current PDF (DocPdfCanvas — WebView2-safe base64 canvas,
 * same renderer the doc-generation preview uses). Records with no resolvable
 * PDF can't be confirmed — we fail here instead of after the send, which is
 * where the backend would raise BookPdfError.
 *
 * Bilingual via useTranslation(); logical CSS; dir="auto" on record text.
 */
import { lazy, Suspense, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Check } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DialogRoot, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

import { api } from '@/lib/api'
import { currentBookDocId } from '@/lib/bookDocument'

const DocPdfCanvas = lazy(() => import('@/pages/application/DocPdfCanvas'))

export interface PickedBook {
  id: number
  documentId: number
  ref: string
  subject: string
}

export function RecordAnnouncePicker({
  open,
  onClose,
  onPick,
  returnFocusRef,
}: {
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>
  open: boolean
  onClose: () => void
  onPick: (book: PickedBook) => void
}): React.JSX.Element | null {
  const { t } = useTranslation()
  const [q, setQ] = useState('')
  const [selectedId, setSelectedId] = useState<number | null>(null)

  const booksQuery = useQuery({
    queryKey: ['announce-record-picker', q],
    queryFn: () => api.listBooks({ q, limit: 20 }),
    enabled: open,
    staleTime: 30_000,
  })

  const selected = booksQuery.data?.items.find((book) => book.id === selectedId)
  const docId = selected ? currentBookDocId(selected) : undefined
  const pdfUrl = docId != null ? api.documentDownloadUrl(docId, 'pdf') : null

  if (!open) return null

  return (
    <DialogRoot open={open} onOpenChange={(next) => {
      if (!next) {
        setSelectedId(null)
        onClose()
      }
    }}>
      <DialogContent className="h-[85dvh] max-w-4xl" returnFocusRef={returnFocusRef}>
        <DialogHeader className="pe-16">
          <DialogTitle>{t('sendToGroup.picker.title')}</DialogTitle>
          <DialogDescription>{t('sendToGroup.picker.hint')}</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,2fr)_minmax(0,3fr)] md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] md:grid-rows-1">
          <div className="flex min-h-0 flex-col border-b border-hairline md:border-b-0 md:border-e">
            <div className="p-3">
              <Input
                value={q}
                onChange={(event) => { setQ(event.target.value); setSelectedId(null) }}
                aria-label={t('sendToGroup.picker.searchPlaceholder')}
                placeholder={t('sendToGroup.picker.searchPlaceholder')}
                dir="auto"
              />
            </div>
            <ul className="min-h-0 flex-1 divide-y divide-hairline overflow-y-auto" aria-busy={booksQuery.isFetching}>
              {booksQuery.isPending && <li className="px-4 py-2 text-sm text-muted-foreground">{t('common.loading')}</li>}
              {booksQuery.isError && (
                <li role="alert" className="px-4 py-2 text-sm">
                  {t('common.loadError')}
                  <Button variant="link" type="button" onClick={() => void booksQuery.refetch()}>{t('common.retry')}</Button>
                </li>
              )}
              {(booksQuery.data?.items ?? []).map((b) => (
              <li key={b.id}>
                <button type="button" onClick={() => setSelectedId(b.id)} aria-pressed={selected?.id === b.id}
                  className="flex w-full items-center gap-2 px-4 py-2.5 text-start hover:bg-surface-tinted aria-pressed:bg-primary-soft focus-visible:-outline-offset-2">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <bdi dir="ltr" className="font-mono text-xs text-muted-foreground">{b.ref_number}</bdi>
                    <span className="block text-sm font-medium text-foreground" dir="auto">{b.subject}</span>
                  </span>
                  {selected?.id === b.id && <Check className="h-4 w-4 shrink-0 text-primary" aria-hidden />}
                </button>
              </li>
            ))}
            {booksQuery.data && booksQuery.data.items.length === 0 && (
              <li className="px-3 py-2 text-[0.82em] text-muted-foreground" dir="auto">
                {t('sendToGroup.picker.noResults')}
              </li>
            )}
          </ul>
        </div>

        {/* Right: preview + confirm */}
        <div className="flex min-h-0 min-w-0 flex-col bg-background p-3">
          <div className="min-h-0 flex-1">
            {!selected ? (
              <p className="flex h-full items-center justify-center text-[0.82em] text-muted-foreground" dir="auto">
                {t('sendToGroup.picker.selectHint')}
              </p>
            ) : pdfUrl ? (
              <Suspense fallback={<div className="h-full w-full animate-pulse bg-surface-tinted" />}>
                <DocPdfCanvas pdfUrl={pdfUrl} />
              </Suspense>
            ) : (
              <p className="flex h-full items-center justify-center text-center text-[0.82em] text-muted-foreground" dir="auto">
                {t('sendToGroup.picker.noDocument')}
              </p>
            )}
          </div>
        </div>
        </div>
        <div className="flex items-center justify-end gap-3 border-t border-hairline px-4 py-3">
          {selected && <bdi dir="ltr" className="me-auto truncate font-mono text-sm">{selected.ref_number}</bdi>}
          <Button type="button" disabled={!selected || !pdfUrl || booksQuery.isFetching} onClick={() => {
            if (!selected || docId == null) return
            setSelectedId(null)
            onPick({ id: selected.id, documentId: docId, ref: selected.ref_number, subject: selected.subject ?? '' })
          }}>
            {t('sendToGroup.picker.confirm')}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  )
}
