import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { DialogBody, DialogFooter, DialogShell } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { DocumentViewerDialog, type DocViewerItem } from '@/components/ui/document-viewer-dialog'
import { Input } from '@/components/ui/input'
import { api, apiErrorMessage, type ScanInboxItem } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { toast } from '@/lib/toast'
import { useCapabilities } from '@/lib/useCapabilities'
import { ScanPreview } from './ScanPreview'
import { scanTargets } from './scanTargets'

export function ScanMatchDialog({
  item, onClose, returnFocusRef,
}: {
  item: ScanInboxItem
  onClose: () => void
  returnFocusRef?: React.RefObject<HTMLElement | null>
}): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const { has } = useCapabilities()
  const { searchBooks, searchEmployees } = scanTargets(has)
  const [viewer, setViewer] = useState<DocViewerItem | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const [raw, setRaw] = useState('')
  const [q, setQ] = useState('')

  useEffect(() => {
    const id = window.setTimeout(() => setQ(raw.trim()), 200)
    return () => window.clearTimeout(id)
  }, [raw])

  // Never offer a filing destination left over from the previous search.
  const searching = q.length > 0 && q === raw.trim()
  const books = useQuery({
    queryKey: ['scan-match-books', q],
    queryFn: () => api.listBooks({ q, limit: 8 }),
    enabled: searching && searchBooks,
    staleTime: 30_000,
  })
  const employees = useQuery({
    queryKey: ['scan-match-employees', q],
    queryFn: () => api.lookupEmployees({ q, limit: 8 }),
    enabled: searching && searchEmployees,
    staleTime: 30_000,
  })
  const route = useMutation({
    mutationFn: ({ employee_id, book_id }: {
      employee_id?: string; book_id?: number; reference?: string; description?: string
    }) => api.routeScanItem(item.id, { employee_id, book_id }),
    onMutate: () => toast.loading(t('common.saving')),
    onSuccess: (_data, vars, id) => {
      void qc.invalidateQueries({ queryKey: ['scan-inbox'] })
      toast.success(t('scanInbox.toast.filed'), {
        id, reference: vars.reference, description: vars.description,
      })
      onClose()
    },
    onError: (e, vars, id) => toast.error(apiErrorMessage(e), {
      id, reference: vars.reference, description: vars.description,
    }),
  })

  // The full-screen viewer owns its own portal and Escape handler. Suspend
  // the focus trap while reading the paper, retaining the search on return.
  if (viewer) return <DocumentViewerDialog items={[viewer]} onClose={() => setViewer(null)} />

  const bookRows = searchBooks && books.isSuccess ? books.data.items : []
  const empRows = searchEmployees && employees.isSuccess ? employees.data.items : []
  const failed = (searchBooks && books.isError) || (searchEmployees && employees.isError)
  const loading = (searchBooks && books.isFetching) || (searchEmployees && employees.isFetching)
  const placeholder = t(searchBooks && searchEmployees ? 'scanInbox.match.searchPlaceholder'
    : searchBooks ? 'scanInbox.match.searchBooks' : 'scanInbox.match.searchEmployees')
  const rowClass = 'flex min-h-11 w-full items-baseline gap-3 rounded-md px-2 py-2.5 text-start text-sm hover:bg-surface-tinted disabled:opacity-50'

  return (
    <DialogShell open size="xl" busy={route.isPending} returnFocusRef={returnFocusRef}
      title={t('scanInbox.match.title')} description={t('scanInbox.match.description')}
      onOpenChange={open => { if (!open) onClose() }}
      onOpenAutoFocus={event => { event.preventDefault(); input.current?.focus() }}>
      <DialogBody className="md:flex-row md:gap-5">
        <div className="flex shrink-0 items-center gap-3 md:w-2/5 md:flex-col md:border-e md:pe-5">
          <div className="w-16 shrink-0 md:w-full md:max-w-[300px]">
            <ScanPreview itemId={item.id} filename={item.filename} variant="dialog" onZoom={setViewer} disabled={route.isPending} />
          </div>
          <bdi className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{item.filename}</bdi>
        </div>
        <div className="min-w-0 md:flex-1">
          <Input ref={input} dir="auto" className="min-h-11" value={raw} disabled={route.isPending}
            onChange={e => setRaw(e.target.value)} placeholder={placeholder} aria-label={placeholder} />
          {searching && <div className="mt-2 md:max-h-[min(50dvh,24rem)] md:overflow-y-auto md:p-1">
            {failed && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 text-sm text-destructive-text">
              {t('scanInbox.match.searchError')}
              <Button variant="secondary" disabled={loading || route.isPending} onClick={() => {
                if (searchEmployees && employees.isError) void employees.refetch()
                if (searchBooks && books.isError) void books.refetch()
              }}>{t('common.retry')}</Button>
            </div>}
            {empRows.length > 0 && <section>
              <h3 className="border-b py-2 text-xs font-semibold text-muted-foreground">{t('scanInbox.match.employees')}</h3>
              {empRows.map(e => (
                <button key={e.id} type="button" className={rowClass} disabled={route.isPending}
                  onClick={() => route.mutate({ employee_id: e.id, description: pickEmployeeName(e, i18n.language) })}>
                  <bdi dir="ltr" className="font-mono text-xs font-semibold text-primary-text">{e.id}</bdi>
                  <bdi className="[overflow-wrap:anywhere]">{pickEmployeeName(e, i18n.language)}</bdi>
                </button>
              ))}
            </section>}
            {bookRows.length > 0 && <section>
              <h3 className="border-b py-2 text-xs font-semibold text-muted-foreground">{t('scanInbox.match.records')}</h3>
              {bookRows.map(b => (
                <button key={b.id} type="button" className={rowClass} disabled={route.isPending}
                  onClick={() => route.mutate({ book_id: b.id, reference: b.ref_number })}>
                  <bdi dir="ltr" className="font-mono text-xs font-semibold text-primary-text">{b.ref_number}</bdi>
                  <bdi className="[overflow-wrap:anywhere]">{b.subject}</bdi>
                </button>
              ))}
            </section>}
            {loading && <p role="status" className="py-3 text-sm text-muted-foreground">{t('common.loading')}</p>}
            {!loading && !failed && !empRows.length && !bookRows.length && (
              <p role="status" className="py-3 text-sm text-muted-foreground">{t('scanInbox.match.noResults')}</p>
            )}
          </div>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" disabled={route.isPending} onClick={onClose}>{t('scanInbox.match.cancel')}</Button>
      </DialogFooter>
    </DialogShell>
  )
}
