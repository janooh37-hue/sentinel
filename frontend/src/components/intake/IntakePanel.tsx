/**
 * IntakePanel — the shared core for the global Scan intake surface.
 *
 * Flow:
 *   1. Dropzone → api.postIntake(file)
 *   2a. returned_form → confirm card with Attach / Dismiss
 *   2b. external → recognition card (detected type chip, matched-employee
 *       banner, read-only field list) + a single route CTA
 *
 * This is a RECOGNITION + ROUTING surface only — no editable form.
 * The ExtractionReviewPanel (editable) lives at the destination and is
 * pre-loaded via location.state.injectedExtraction (Task 5).
 *
 * A11y: RTL logical props, semantic tokens, never color-only signals.
 */

import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Loader2, ScanLine, UserCheck } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { toast } from '@/lib/toast'

import { ApiError, api, apiErrorMessage, type ExternalOut, type IntakeResponse, type ReturnedFormOut, type StagedAttachmentRead } from '@/lib/api'
import { SICK_ONLY_SLOT_KEY } from '@/components/application/attachmentsState'
import type { ExtractionResponse } from '@/lib/extraction'
import { pickEmployeeName } from '@/lib/employeeName'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { serviceHref } from '@/lib/quickActions'
import { isQuickActionAllowed } from '@/lib/dashboardLayout'
import { EMAIL_CAP, canOpenPapers } from '@/lib/paperAccess'
import { useCapabilities } from '@/lib/useCapabilities'

// ─── types ────────────────────────────────────────────────────────────────────

/** Reconstruct a full ExtractionResponse from an ExternalOut so consumers
 *  (TemplateForm, EmployeeForm) receive the exact shape they already handle.
 *  Synthetic id=0 since this wasn't persisted by the intake endpoint. */
function externalToInjection(ext: ExternalOut): ExtractionResponse {
  return {
    id: 0,
    document_type: ext.document_type,
    document_type_confidence: ext.document_type_confidence,
    alternatives: ext.alternatives,
    fields: ext.extraction,
    matched_employee_id: ext.matched_employee_id,
    match_score: ext.match_score,
    matched_employee_name_en: ext.matched_employee_name_en,
    matched_employee_name_ar: ext.matched_employee_name_ar,
  }
}

// ─── dropzone ─────────────────────────────────────────────────────────────────

const ACCEPT = 'image/*,application/pdf'

/** Max accepted file size on drop/pick (10 MB). */
const MAX_INTAKE_BYTES = 10 * 1024 * 1024

function isAcceptedType(file: File): boolean {
  return file.type === 'application/pdf' || file.type.startsWith('image/')
}

interface DropzoneProps {
  onResult: (file: File, result: IntakeResponse) => void
}

function Dropzone({ onResult }: DropzoneProps): React.JSX.Element {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [rejected, setRejected] = useState<string | null>(null)

  async function runIntake(file: File): Promise<void> {
    setScanning(true)
    const id = toast.loading(t('books.pane.scanReading'))
    try {
      const result = await api.postIntake(file)
      onResult(file, result)
      toast.dismiss(id)
    } catch (err) {
      const is503 = err instanceof ApiError && err.status === 503
      const message = is503
        ? t('intake.error.unavailable')
        : err instanceof ApiError ? apiErrorMessage(err) : t('intake.error.generic')
      setRejected(message)
      toast.error(message, { id })
    } finally {
      setScanning(false)
    }
  }

  function handleFiles(files: FileList | null): void {
    const file = files?.[0]
    if (!file || scanning) return
    if (!isAcceptedType(file)) {
      setRejected(t('intake.error.unsupportedType'))
      return
    }
    if (file.size > MAX_INTAKE_BYTES) {
      setRejected(t('intake.error.tooLarge', { max: '10 MB' }))
      return
    }
    setRejected(null)
    void runIntake(file)
  }

  return (
    <div className="space-y-1.5">
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPT}
        hidden
        onChange={(event) => {
          handleFiles(event.target.files)
          event.target.value = ''
        }}
      />
      <button
        type="button"
        disabled={scanning}
        aria-busy={scanning}
        onClick={() => inputRef.current?.click()}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          handleFiles(event.dataTransfer.files)
        }}
        className={[
          'flex min-h-48 w-full cursor-pointer flex-col items-center justify-center gap-2',
          'rounded-lg border border-dashed px-4 py-8 text-center transition-colors disabled:opacity-70',
          dragging ? 'bg-primary-soft' : 'bg-surface hover:bg-surface-tinted',
        ].join(' ')}
      >
        {scanning ? (
          <>
            <Loader2 aria-hidden className="size-5 text-primary motion-safe:animate-spin" />
            <span role="status" className="text-sm text-muted-foreground">{t('extraction.dropzone.scanning')}</span>
          </>
        ) : (
          <>
            <ScanLine aria-hidden strokeWidth={1.75} className="size-6 text-primary-text" />
            <span className="text-sm font-semibold">{t('extraction.dropzone.cta')}</span>
            <span className="text-xs text-muted-foreground">{t('intake.fileHint')}</span>
          </>
        )}
      </button>
      {rejected && (
        <p role="alert" className="text-xs text-destructive">
          {rejected}
        </p>
      )}
    </div>
  )
}

// ─── returned_form card ───────────────────────────────────────────────────────

export interface ReturnedFormCardProps {
  result: ReturnedFormOut
  file: File
  onDismiss: () => void
}

export function ReturnedFormCard({ result, file, onDismiss }: ReturnedFormCardProps): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [attaching, setAttaching] = useState(false)
  const [outcome, setOutcome] = useState<'approved' | 'attached' | null>(null)
  const { has } = useCapabilities()
  const awaitingScan = result.approval_state === 'awaiting_scan'

  /** true for states where the document is a draft/pending approval and the
   *  scanned copy could be the signed version that should approve it. */
  const isDraft =
    result.approval_state === 'none' || result.approval_state === 'pending'

  const stateLabel =
    result.approval_state === 'none'
      ? t('intake.returnedForm.stateDraft')
      : result.approval_state === 'pending'
        ? t('intake.returnedForm.statePending')
        : result.approval_state === 'awaiting_scan'
          ? t('intake.returnedForm.stateAwaitingScan')
          : null

  async function run(asSigned: boolean): Promise<void> {
    setAttaching(true)
    const id = toast.loading(t(asSigned ? 'scanBack.filing' : 'common.saving'))
    try {
      const saved = await api.addBookAttachment(result.book_id, file, asSigned)
      const approved = (asSigned || awaitingScan) && saved.approval_state === 'approved'
      setOutcome(approved ? 'approved' : 'attached')
      toast.success(
        approved
          ? t('intake.returnedForm.approved')
          : t('intake.returnedForm.attachedToast'),
        { id, reference: result.ref_number },
      )
      void qc.invalidateQueries({ queryKey: ['books'] })
    } catch (err) {
      toast.error(err instanceof ApiError ? apiErrorMessage(err) : t('intake.error.generic'), {
        id, reference: result.ref_number,
      })
    } finally {
      setAttaching(false)
    }
  }

  return (
    <Card className="rounded-lg border-border bg-surface">
      <CardHeader className="flex-col items-start gap-1.5 border-0 pb-0">
        <h2 className="text-sm font-medium text-muted-foreground">{t('intake.returnedForm.title')}</h2>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <bdi dir="ltr" className="font-mono text-lg font-semibold">{result.ref_number}</bdi>
          {!outcome && stateLabel && <span className="text-sm text-muted-foreground">{stateLabel}</span>}
        </div>
        {result.subject && <p dir="auto" className="font-medium [overflow-wrap:anywhere]">{result.subject}</p>}
        <div className="flex flex-wrap gap-x-3 text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {result.category && <bdi>{result.category}</bdi>}
          {result.employee_name && <bdi>{result.employee_name}</bdi>}
          <bdi>{file.name}</bdi>
        </div>
      </CardHeader>
      <CardContent>
        {outcome ? (
          <div role="status" className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <span className="text-sm font-medium text-success">
              {outcome === 'approved' ? t('intake.returnedForm.approved') : t('intake.returnedForm.attached', { ref: result.ref_number })}
            </span>
            {canOpenPapers(has) && <Link to={`/books/${result.book_id}`} className="inline-flex min-h-11 items-center text-sm font-medium text-primary-text hover:underline">
              {t('intake.returnedForm.viewRecord')}
            </Link>}
          </div>
        ) : has('books.edit') && (
          <div className="space-y-3 border-t pt-3">
            {(isDraft || awaitingScan) && (
              <p className="text-sm font-medium">{t(isDraft ? 'intake.returnedForm.isSignedCopy' : 'intake.returnedForm.signedHint')}</p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="ghost" className="me-auto" disabled={attaching} onClick={onDismiss}>
                {t('intake.scanAnother')}
              </Button>
              {isDraft && <Button type="button" variant="outline" disabled={attaching} onClick={() => void run(false)}>
                {t('intake.returnedForm.justAttach')}
              </Button>}
              <Button type="button" className="h-auto min-h-11 whitespace-normal py-2 leading-snug"
                disabled={attaching} onClick={() => void run(isDraft)}>
                {attaching && <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />}
                {t(isDraft || awaitingScan ? 'intake.returnedForm.approve' : 'intake.returnedForm.attach')}
              </Button>
            </div>
          </div>
        )}
        {(outcome || !has('books.edit')) && (
          <Button type="button" variant="ghost" className="mt-2 min-h-11" disabled={attaching} onClick={onDismiss}>
            {t('intake.scanAnother')}
          </Button>
        )}
      </CardContent>
    </Card>
  )
}

// ─── external recognition card ────────────────────────────────────────────────

interface ExternalCardProps {
  result: ExternalOut
  file: File
  onDismiss: () => void
}

function ExternalCard({ result, file, onDismiss }: ExternalCardProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { has } = useCapabilities()

  const docTypeLabel = t(`extraction.doctype.${result.document_type}`, {
    defaultValue: result.document_type,
  })

  const injection = externalToInjection(result)
  const matched = !!result.matched_employee_id
  const matchedName = matched
    ? pickEmployeeName(
        {
          name_en: result.matched_employee_name_en ?? result.matched_employee_id ?? '',
          name_ar: result.matched_employee_name_ar,
        },
        i18n.language,
      )
    : null

  async function handleRoute(): Promise<void> {
    const { route_kind } = result
    const id = result.matched_employee_id

    if (route_kind === 'employee') {
      if (matched && id) {
        navigate(`/employees/${encodeURIComponent(id)}/edit`, { state: { injectedExtraction: injection } })
      } else {
        navigate('/employees?create=1', { state: { injectedExtraction: injection } })
      }
    } else if (route_kind === 'salary_transfer') {
      const q = matched && id ? `?employee_id=${id}` : ''
      navigate(`${serviceHref(result.route_form_slug ?? 'salary_transfer_request')}${q}`, {
        state: { injectedExtraction: injection },
      })
    } else if (route_kind === 'leave') {
      const q = matched && id ? `?employee_id=${id}` : ''
      let injectedAttachment:
        | { slotKey: string; staged: StagedAttachmentRead }
        | undefined
      try {
        const stagedRes = await api.stageAttachment(file)
        injectedAttachment = { slotKey: SICK_ONLY_SLOT_KEY, staged: stagedRes }
      } catch {
        // Non-fatal: fall back to manual attach on the form.
      }
      navigate(
        `${serviceHref(result.route_form_slug ?? 'leave_application')}${q}`,
        { state: { injectedExtraction: injection, injectedAttachment } },
      )
    }
    // manual handled separately (two buttons)
  }

  const isManual = result.route_kind === 'manual'
  const canRoute = result.route_kind === 'employee'
    ? matched ? has('employees.edit') : has('employees.view') && has('employees.create')
    : isQuickActionAllowed(result.route_kind === 'salary_transfer' ? 'Salary Transfer Request' : 'Leave Application Form', has)

  return (
    <Card className="rounded-lg border-border bg-surface">
      <CardHeader className="flex-col items-start gap-1 border-0 pb-0">
        <h2 className="text-sm font-medium text-muted-foreground">{t('intake.external.detected')}</h2>
        <p className="text-lg font-semibold">{docTypeLabel}</p>
        <bdi className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{file.name}</bdi>
      </CardHeader>

      <CardContent className="space-y-3">
        {/* Matched-employee banner */}
        {matched && matchedName && (
          <div className="flex items-center gap-2 border-y py-3 [overflow-wrap:anywhere]">
            <UserCheck aria-hidden strokeWidth={1.75} className="h-4 w-4 shrink-0 text-primary" />
            <span className="text-xs text-foreground">
              {Number.isFinite(result.match_score)
                ? t('intake.external.matched', {
                    name: matchedName,
                    id: result.matched_employee_id,
                    pct: Math.round(result.match_score * 100),
                  })
                : t('intake.external.matchedNoPct', {
                    name: matchedName,
                    id: result.matched_employee_id,
                  })}
            </span>
          </div>
        )}

        {/* Read-only field list */}
        {result.extraction.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-sm font-semibold">
              {t('intake.external.fields')}
            </p>
            {result.extraction.map((f) => (
              <div key={f.key} className="grid grid-cols-[2fr_3fr] items-baseline gap-3 py-1 text-sm [overflow-wrap:anywhere]">
                <span className="text-muted-foreground">
                  {t(`extraction.fields.${f.key}`, { defaultValue: f.key })}
                </span>
                <span
                  className="font-medium text-foreground"
                  dir="auto"
                >
                  {f.value}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Route CTAs */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-3">
          <Button type="button" variant="ghost" className="me-auto" onClick={onDismiss}>
            {t('intake.scanAnother')}
          </Button>
          {isManual ? (
            <>
              {has('documents.generate') && <Button type="button" variant="outline" onClick={() => navigate('/services')}>
                {t('intake.external.openForm')}
              </Button>}
              {has(EMAIL_CAP) && <Button type="button" variant="outline" onClick={() => navigate('/ledger/email')}>
                {t('intake.external.logLedger')}
              </Button>}
            </>
          ) : canRoute && (
              <Button type="button" className="h-auto min-h-11 whitespace-normal py-2 leading-snug [overflow-wrap:anywhere]" onClick={() => void handleRoute()}>
                {result.route_kind === 'employee' && matched
                  ? t('intake.external.openRecord', { name: matchedName })
                  : result.route_kind === 'employee'
                    ? t('intake.external.createEmployee')
                    : result.route_kind === 'salary_transfer'
                      ? t('intake.external.newSalaryTransfer')
                      : t('intake.external.newLeave')}
              </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

// ─── IntakePanel (exported) ───────────────────────────────────────────────────

interface ResultState {
  file: File
  result: IntakeResponse
}

export function IntakePanel(): React.JSX.Element {
  const [resultState, setResultState] = useState<ResultState | null>(null)

  function handleResult(file: File, result: IntakeResponse): void {
    setResultState({ file, result })
  }

  function handleDismiss(): void {
    setResultState(null)
  }

  return (
    <div className="space-y-4">
      {!resultState && (
        <Dropzone onResult={handleResult} />
      )}

      {resultState && resultState.result.mode === 'returned_form' && (
        <ReturnedFormCard
          result={resultState.result}
          file={resultState.file}
          onDismiss={handleDismiss}
        />
      )}

      {resultState && resultState.result.mode === 'external' && (
        <ExternalCard result={resultState.result} file={resultState.file} onDismiss={handleDismiss} />
      )}
    </div>
  )
}
