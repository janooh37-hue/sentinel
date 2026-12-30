/**
 * ScanInboxCard — one triage card for a ScanInboxItem.
 *
 * Expands in place to show the scanned document + what the OCR read, so the
 * operator can verify before acting. Actions scale to state:
 *  - awaiting_confirmation → File-to-proposal chip + Match… + Dismiss
 *  - unrouted              → candidate chips (if any) + Match… + Dismiss
 *  - error                 → inspect + Dismiss (the API refuses routing)
 *  - auto_filed            → destination deep-link + confirmed Undo
 */

import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from '@/lib/toast'
import { ChevronDown, ChevronUp, ExternalLink, TriangleAlert } from 'lucide-react'

import { api, apiErrorMessage } from '@/lib/api'
import type { ScanInboxItem } from '@/lib/api'
import { pickEmployeeName } from '@/lib/employeeName'
import { interceptPwaFileClick } from '@/lib/pwaFileTransfer'
import { canOpenPapers } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { scanTargets } from './scanTargets'
import { ScanMatchDialog } from './ScanMatchDialog'
import { ScanPreview } from './ScanPreview'

function formatIsoDate(iso: string, locale: string): string {
  const date = new Date(`${iso}T00:00:00`)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', numberingSystem: 'latn' })
    .format(date)
    .replace(/[\u200e\u200f]/g, '')
}

export function ScanInboxCard({ item }: { item: ScanInboxItem }): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const qc = useQueryClient()
  const [expanded, setExpanded] = useState(item.state === 'awaiting_confirmation')
  const [matchOpen, setMatchOpen] = useState(false)
  const [undoOpen, setUndoOpen] = useState(false)
  const undoTrigger = useRef<HTMLButtonElement>(null)
  const matchTrigger = useRef<HTMLButtonElement>(null)
  const { has } = useCapabilities()
  const { fileBook, fileEmployee, searchBooks, searchEmployees } = scanTargets(has)

  const empName =
    item.proposed_employee_name_en !== null
      ? pickEmployeeName(
          { name_en: item.proposed_employee_name_en, name_ar: item.proposed_employee_name_ar },
          i18n.language,
        )
      : ''

  const invalidate = () => void qc.invalidateQueries({ queryKey: ['scan-inbox'] })
  const destination = item.proposed_route === 'book_attach'
    ? { reference: item.proposed_ref ?? undefined }
    : { description: empName }
  const onErr = (e: unknown, id?: string | number) =>
    toast.error(apiErrorMessage(e), { id, ...destination })

  const confirm = useMutation({
    mutationFn: () => api.confirmScanItem(item.id),
    onMutate: () => toast.loading(t('common.saving')),
    onSuccess: (_data, _vars, id) => {
      invalidate()
      toast.success(t('scanInbox.toast.filed'), { id, ...destination })
    },
    onError: (e, _vars, id) => onErr(e, id),
  })
  const dismiss = useMutation({
    mutationFn: () => api.dismissScanItem(item.id),
    onMutate: () => toast.loading(t('common.saving')),
    onSuccess: (_data, _vars, id) => {
      invalidate()
      toast.success(t('scanInbox.toast.dismissed'), { id })
    },
    onError: (e, _vars, id) => onErr(e, id),
  })
  const undo = useMutation({
    mutationFn: () => api.undoScanItem(item.id),
    onMutate: () => toast.loading(t('common.saving')),
    onSuccess: (_data, _vars, id) => {
      invalidate()
      toast.success(t('scanInbox.toast.undone'), { id, ...destination })
    },
    onError: (e, _vars, id) => onErr(e, id),
  })
  const chipRoute = useMutation({
    mutationFn: ({ employeeId }: { employeeId: string; name: string }) =>
      api.routeScanItem(item.id, { employee_id: employeeId }),
    onMutate: () => toast.loading(t('common.saving')),
    onSuccess: (_data, vars, id) => {
      invalidate()
      toast.success(t('scanInbox.toast.filed'), {
        id, description: vars.name,
      })
    },
    onError: (e, vars, id) => toast.error(apiErrorMessage(e), { id, description: vars.name }),
  })

  const destLabel =
    item.proposed_route === 'book_attach' ? item.proposed_ref ?? '' : empName
  const destHref =
    item.proposed_route === 'book_attach' && item.proposed_book_id !== null && canOpenPapers(has)
      ? `/books/${item.proposed_book_id}`
      : item.proposed_route === 'employee_doc' && item.proposed_employee_id !== null && has('employees.view')
        ? `/employees/${encodeURIComponent(item.proposed_employee_id)}`
        : null

  const headline = (() => {
    if (item.state === 'error') return t('scanInbox.errorRead')
    if (item.state === 'auto_filed')
      return item.proposed_route === 'book_attach'
        ? t('scanInbox.autoFiledBook', { ref: item.proposed_ref })
        : t('scanInbox.autoFiledEmployee', { name: empName })
    if (item.proposed_route === 'book_attach' && item.proposed_ref)
      return t('scanInbox.confirmBook', { ref: item.proposed_ref })
    if (item.proposed_route === 'employee_doc' && empName)
      return t('scanInbox.confirmEmployee', { type: item.document_type ?? '', name: empName })
    return t('scanInbox.manual')
  })()

  const routable = item.state === 'awaiting_confirmation' || item.state === 'unrouted'
  const canMatch = routable && (searchBooks || searchEmployees)
  const canFileTarget = (item.proposed_route === 'book_attach' && fileBook) ||
    (item.proposed_route === 'employee_doc' && fileEmployee)
  const canConfirm = routable && item.confidence_tier !== 'manual' && canFileTarget
  const busy = confirm.isPending || dismiss.isPending || chipRoute.isPending || undo.isPending

  const barcodeDateMismatch = item.fields?.barcode_date_mismatch
  const mismatchDate = barcodeDateMismatch
    ? formatIsoDate(barcodeDateMismatch, i18n.language)
    : null
  const fieldEntries = Object.entries(item.fields ?? {})
    .filter(([key, value]) => key !== 'barcode_date_mismatch' && value)

  const url = api.scanDocumentUrl(item.id)

  return (
    <article className="rounded-lg border border-border bg-surface p-3 sm:p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]" dir="auto">{headline}</p>
          <div className="mt-1 text-xs text-muted-foreground [overflow-wrap:anywhere]" dir="auto">
            {item.email_sender ? t('scanInbox.fromEmail', { sender: item.email_sender }) : item.filename}
          </div>
          {item.email_subject && (
            <div className="truncate text-[0.86em] font-medium text-foreground" dir="auto">
              {item.email_subject}
            </div>
          )}
          {((item.confidence_tier === 'auto' || item.confidence_tier === 'confirm') || mismatchDate) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {(item.confidence_tier === 'auto' || item.confidence_tier === 'confirm') && (
                <span className={cn(
                  'inline-block rounded-full px-2 py-0.5 text-[0.7em] font-medium',
                  item.confidence_tier === 'auto'
                    ? 'bg-primary-soft text-primary'
                    : 'bg-surface-tinted text-muted-foreground',
                )}>
                  {t(`scanInbox.confidence.${item.confidence_tier}`)}
                </span>
              )}
              {mismatchDate && (
                <span
                  dir="auto"
                  className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-[0.7em] font-medium text-warning"
                >
                  <TriangleAlert className="h-3 w-3 shrink-0" aria-hidden />
                  {t('scanInbox.barcodeDateMismatch', { date: mismatchDate })}
                </span>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-label={t(expanded ? 'scanInbox.hideDetails' : 'scanInbox.showDetails')}
          aria-expanded={expanded}
          className="grid size-11 flex-none place-items-center rounded-md text-muted-foreground hover:bg-surface-tinted"
        >
          {expanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>
      </div>

      {expanded && (
        <div className="mt-3 grid gap-4 border-t border-hairline pt-3 sm:grid-cols-[minmax(0,240px)_minmax(0,1fr)]">
          <div className="mx-auto w-full max-w-[240px]">
            <ScanPreview itemId={item.id} filename={item.filename} variant="card" />
          </div>
          <div className="min-w-0 text-sm">
            {item.state !== 'error' && fieldEntries.length > 0 && (
              <>
                <div className="mb-2 text-sm font-medium">
                  {t('scanInbox.ocrRead')}
                </div>
                <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-2 [overflow-wrap:anywhere]">
                  {fieldEntries.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="text-muted-foreground">
                        {t(`scanInbox.ocrField.${k}`, { defaultValue: k })}
                      </dt>
                      <dd className="font-medium text-foreground" dir="auto">{v}</dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                interceptPwaFileClick(e, url, item.filename || `scan-${item.id}.pdf`)
              }}
              className="mt-2 inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary-text hover:underline"
            >
              {t('scanInbox.openFullDoc')}
              <ExternalLink className="h-3 w-3" aria-hidden />
            </a>
          </div>
        </div>
      )}

      {routable && fileEmployee && item.candidates.length > 0 && (
        <div className="mt-3">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            {t('scanInbox.bestGuesses')}
          </div>
          <div className="flex flex-wrap gap-2">
            {item.candidates.map((c) => (
              <button
                key={c.employee_id}
                type="button"
                dir="auto"
                disabled={busy}
                onClick={() => chipRoute.mutate({
                  employeeId: c.employee_id,
                  name: pickEmployeeName({ name_en: c.name_en, name_ar: c.name_ar }, i18n.language),
                })}
                className="min-h-11 rounded-md bg-primary-soft px-3 py-1 text-sm font-medium text-primary-text hover:underline"
              >
                {t('scanInbox.fileTo', { dest: pickEmployeeName({ name_en: c.name_en, name_ar: c.name_ar }, i18n.language) })}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Action row */}
      <div className="mt-3 flex flex-wrap gap-2">
        {item.state === 'auto_filed' ? (
          <>
            {destHref && (
              <a
                href={destHref}
                className="inline-flex min-h-9 items-center gap-1 rounded-md border border-border px-3 text-sm font-medium text-primary-text hover:bg-surface-tinted pointer-coarse:min-h-11"
              >
                {t('scanInbox.openInFile')}
                <ExternalLink className="h-3 w-3" aria-hidden />
              </a>
            )}
            {canFileTarget && <>
              <Button ref={undoTrigger} variant="ghost" onClick={() => setUndoOpen(true)} disabled={busy}>
                {t('scanInbox.actions.undo')}
              </Button>
              <ConfirmDialog
                open={undoOpen}
                onOpenChange={setUndoOpen}
                returnFocusRef={undoTrigger}
                title={t('scanInbox.undoTitle')}
                description={<>
                  <p className="font-medium text-foreground [overflow-wrap:anywhere]"><bdi>{item.filename}</bdi> · <bdi>{destLabel}</bdi></p>
                  <p>{t('scanInbox.undoDescription')}</p>
                </>}
                confirmLabel={t('scanInbox.undoConfirm')}
                destructive
                onConfirm={() => undo.mutate()}
              />
            </>}
          </>
        ) : (
          <>
            {canConfirm && (
              <Button className="h-auto min-h-9 whitespace-normal py-2 leading-snug" onClick={() => confirm.mutate()} disabled={busy}>
                {t('scanInbox.fileTo', { dest: destLabel })}
              </Button>
            )}
            {canMatch && <Button ref={matchTrigger} variant={canConfirm ? 'outline' : 'default'} disabled={busy} onClick={() => setMatchOpen(true)}>
              {t('scanInbox.actions.match')}
            </Button>}
            <Button variant="ghost" onClick={() => dismiss.mutate()} disabled={busy}>
              {t('scanInbox.actions.dismiss')}
            </Button>
          </>
        )}
      </div>

      {canMatch && matchOpen && <ScanMatchDialog item={item} returnFocusRef={matchTrigger} onClose={() => setMatchOpen(false)} />}
    </article>
  )
}
