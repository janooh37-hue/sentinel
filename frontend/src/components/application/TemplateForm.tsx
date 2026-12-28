/**
 * TemplateForm — dispatches field schema → field components.
 *
 * Takes the field list from GET /api/v1/templates/{id}/fields and an RHF
 * UseFormReturn instance from the parent, then renders the right component
 * per field type. Fields are grouped by their `group` attribute when present.
 *
 * The parent (ApplicationPage / chunk H) owns the useForm() call so it can
 * drive submission. This component is purely presentational.
 */

import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { UseFormReturn } from 'react-hook-form'
import { FormProvider } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from '@/lib/toast'

import { api } from '@/lib/api'
import { useLeaveDateMath } from '@/lib/useLeaveDateMath'
import { ExtractionDropzone } from '@/components/extraction/ExtractionDropzone'
import { ExtractionReviewPanel } from '@/components/extraction/ExtractionReviewPanel'
import { CapabilityGate } from '@/components/shell/CapabilityGate'
import { Button } from '@/components/ui/button'
import type { ExtractionResponse } from '@/lib/extraction'
import type { TemplateDetailResponse, TemplateField } from './types'
import { findViolationOthersField } from './templateFieldHelpers'
import { TextField } from './fields/TextField'
import { TextareaField } from './fields/TextareaField'
import { DateField } from './fields/DateField'
import { SelectField } from './fields/SelectField'
import { NumberField } from './fields/NumberField'
import { CheckboxField } from './fields/CheckboxField'
import { ManagerPickerField } from './fields/ManagerPickerField'
import { SubmitterPickerField } from './fields/SubmitterPickerField'
import { RecipientPickerField } from './fields/RecipientPickerField'
import { MultiRecipientPickerField } from './fields/MultiRecipientPickerField'
import { EmbedSignatureCheckbox } from './fields/EmbedSignatureCheckbox'
import { SignerSignaturePreview } from './fields/SignerSignaturePreview'
import { SignatureField } from './fields/SignatureField'
import { EmployeeSignatureCard } from './fields/EmployeeSignatureCard'
import { RichEditor } from '@/components/ui/rich-editor'
import { GENERAL_BOOK_PAGE_VIEW } from '@/components/ui/rich-editor-config'
import { ClearanceTableField } from './fields/ClearanceTableField'
import { ItemsTableField } from './fields/ItemsTableField'
import { EmployeesTableField } from './fields/EmployeesTableField'
import { InmatesTableField } from './fields/InmatesTableField'
import { TimeField } from './fields/TimeField'
import { ViolationCheckboxesField } from './fields/ViolationCheckboxesField'
import { ViolationComboField } from './fields/ViolationComboField'
import { ClassificationField } from './fields/ClassificationField'
import { EmployeePickerField } from './fields/EmployeePickerField'
import { TableGridField } from './TableGridField'
import { WordTemplateManager } from './WordTemplateManager'
import { wordTemplateState } from './wordTemplateState'

export interface TemplateFormProps {
  templateId: string
  schema: TemplateDetailResponse
  // The parent owns useForm(); we accept any shape via the generic.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  form: UseFormReturn<any>
  /** Employee id for the selected employee — used by the save-IBAN feature. */
  employeeId?: string | null
  /** Pre-seed the scan panel from an injected extraction (intake flow). */
  initialExtraction?: ExtractionResponse
  /** Called once after the initialExtraction has been consumed, so the parent
   *  can clear the pending injection and avoid re-seeding on re-renders. */
  onExtractionConsumed?: () => void
  /** General Book: currently selected classification code (or null while
   *  unpicked). REQUIRED before submit — every book's ref comes from the
   *  classified register. Orthogonal to the body mode; it never hides the
   *  editor. Passed down from ApplicationPage which owns the state. */
  classificationCode?: string | null
  /** Called when the user changes the classification picker. */
  onClassificationChange?: (code: string | null) => void
  isClassificationAllowed?: (code: string) => boolean
  /** Body-mode toggle for the General Book.
   *  'editor' = HugeRTE (default); 'word' = body written in Word. */
  bodyMode?: 'editor' | 'word'
  onBodyModeChange?: (mode: 'editor' | 'word') => void
  /** General Book Word mode: selected template name (including .docx), or null for no template. */
  templateName?: string | null
  onTemplateNameChange?: (v: string | null) => void
  /** See `wordTemplateState`: set while the name is a restored one. */
  templateSince?: number
}

/**
 * Pair a signature field with its sibling hand_sign_checkbox so they render as
 * a single card. Convention: `employee_sig_path` ↔ `hand_sign_employee`.
 * Returns the hand-sign field id
 * (and labels) when a paired control exists in this schema, else null.
 */
function findPairedHandSign(
  field: TemplateField,
  fields: TemplateField[],
): TemplateField | null {
  if (field.type !== 'signature') return null
  // signature key looks like "<entity>_sig_path"; expected pair "hand_sign_<entity>"
  const m = field.id.match(/^(.+)_sig_path$/)
  if (!m) return null
  const entity = m[1]
  return (
    fields.find(
      (f) => f.type === 'hand_sign_checkbox' && f.id === `hand_sign_${entity}`,
    ) ?? null
  )
}

function renderField(
  field: TemplateField,
  fields: TemplateField[],
  employeeId?: string | null,
  templateId?: string,
): React.ReactNode {
  const common = {
    name: field.id,
    label_en: field.label_en,
    label_ar: field.label_ar,
    required: field.required,
  }

  // Don't render the Violation Form's `explanation` textarea standalone — the
  // violation grid hosts it inside the "Others" reveal.
  const othersField = findViolationOthersField(fields)
  if (
    othersField &&
    field.id === othersField.id &&
    field.type !== 'violation_checkboxes'
  ) {
    return null
  }

  // Don't render a hand_sign_checkbox standalone if there's a paired signature
  // — SignatureField will host it inside the card instead.
  if (field.type === 'hand_sign_checkbox') {
    const entity = field.id.replace(/^hand_sign_/, '')
    const pairedSig = fields.find(
      (f) => f.type === 'signature' && f.id === `${entity}_sig_path`,
    )
    if (pairedSig) return null
  }

  switch (field.type) {
    case 'text':
      return <TextField key={field.id} {...common} />

    case 'textarea':
      return <TextareaField key={field.id} {...common} />

    case 'date':
      return <DateField key={field.id} {...common} />

    case 'time':
      return <TimeField key={field.id} {...common} />

    case 'select':
      return (
        <SelectField
          key={field.id}
          {...common}
          options={field.options ?? []}
        />
      )

    case 'number':
      return <NumberField key={field.id} {...common} />

    case 'checkbox':
      if (field.id === 'sign') {
        return (
          <div key={field.id}>
            <CheckboxField {...common} defaultOn />
            <SignerSignaturePreview />
          </div>
        )
      }
      return <CheckboxField key={field.id} {...common} />

    case 'manager_picker':
      return <ManagerPickerField key={field.id} {...common} branchManagersOnly={field.branch_managers_only} />

    case 'submitter_picker':
      return <SubmitterPickerField key={field.id} {...common} />

    case 'interviewer_picker':
      return <SubmitterPickerField key={field.id} {...common} kind="interviewer" />

    case 'recipient_picker':
      return <RecipientPickerField key={field.id} {...common} />

    case 'recipient_multi_picker':
      return <MultiRecipientPickerField key={field.id} {...common} />

    case 'hand_sign_checkbox':
      // Renamed to EmbedSignatureCheckbox in Round 2 — Fix E, but the field
      // type string remains "hand_sign_checkbox" for backwards-compat with
      // the existing _fields.json. The checkbox now binds to
      // `embed_signature.<entity>` and means "embed my saved signature".
      // defaultOn is per-field (field.default === 'true' in _fields.json);
      // fields without a `default` stay unchecked.
      return (
        <EmbedSignatureCheckbox
          key={field.id}
          {...common}
          defaultOn={field.default === 'true'}
        />
      )

    case 'signature': {
      const paired = findPairedHandSign(field, fields)
      // Employee signature with a selected employee → the redesigned card
      // (vault-backed saved signature + printed-cell preview + auto-embed).
      // The key includes the employee id so a switch remounts cleanly.
      if (field.id === 'employee_sig_path' && paired && employeeId) {
        return (
          <EmployeeSignatureCard
            key={`${field.id}:${employeeId}`}
            name={field.id}
            embedName={paired.id}
            employeeId={employeeId}
            hasCompanion={templateId === 'Leave Application Form'}
          />
        )
      }
      // Fallback (admin-category forms with no employee, manager signature).
      return (
        <SignatureField
          key={field.id}
          {...common}
          embedToggleName={paired?.id}
          embedToggleLabelEn={paired?.label_en}
          embedToggleLabelAr={paired?.label_ar}
        />
      )
    }

    case 'arabic_rich':
      return (
        <RichEditor
          key={field.id}
          {...common}
          variant="minimal"
          defaultValue={field.default}
        />
      )

    case 'arabic_rich_full':
      // 600 px body editor for General Book — the A4 page-view canvas
      // (guides + page-break bar) previews the printed layout; the editor
      // frame itself stays 600px and scrolls.
      return (
        <RichEditor
          key={field.id}
          {...common}
          variant="full"
          defaultValue={field.default}
          height={600}
          pageView={GENERAL_BOOK_PAGE_VIEW}
        />
      )

    case 'clearance_table':
      return <ClearanceTableField key={field.id} {...common} />

    case 'items_table':
      return (
        <ItemsTableField
          key={field.id}
          {...common}
          columns={field.columns}
          maxRows={field.max_rows}
          itemCatalog={field.item_catalog}
        />
      )

    case 'employees_table':
      return <EmployeesTableField key={field.id} {...common} columns={field.columns} />

    case 'inmates_table':
      return <InmatesTableField key={field.id} {...common} />

    case 'employee_picker':
      return <EmployeePickerField key={field.id} {...common} />

    case 'violation_checkboxes':
      return (
        <ViolationCheckboxesField
          key={field.id}
          {...common}
          othersName={findViolationOthersField(fields)?.id}
        />
      )

    case 'violation_combo':
      return <ViolationComboField key={field.id} {...common} />

    default: {
      const unknownType = (field as TemplateField).type
      console.warn(`[TemplateForm] Unknown field type "${String(unknownType)}" for "${field.id}"`)
      return null
    }
  }
}

export function TemplateForm({
  templateId,
  schema,
  form,
  employeeId,
  initialExtraction,
  onExtractionConsumed,
  classificationCode,
  onClassificationChange,
  isClassificationAllowed,
  bodyMode = 'word',
  // M5-1: onBodyModeChange is intentionally NOT destructured — the editor/word
  // toggle is hidden for General Books. It stays in TemplateFormProps so callers
  // are unchanged; re-destructure it when the toggle block is restored.
  templateName,
  onTemplateNameChange,
  templateSince = 0,
}: TemplateFormProps): React.JSX.Element {
  const { t } = useTranslation()

  // --- Scan-to-fill state ---
  // Seed from initialExtraction (intake injection) on mount; the parent clears
  // its copy via onExtractionConsumed so re-renders don't re-seed.
  const [extractionResult, setExtractionResult] = useState<ExtractionResponse | null>(
    () => initialExtraction ?? null,
  )
  // For salary-transfer: whether to also save IBAN to the employee record on apply.
  const [saveIbanToEmployee, setSaveIbanToEmployee] = useState(false)
  // Word-mode template library manager (list + rename) dialog.
  const [tplManagerOpen, setTplManagerOpen] = useState(false)

  // When a sick-leave extraction is injected, auto-set leave_type so the scan
  // panel becomes visible (isSickLeave gate requires leave_type === 'Sick Leave').
  //
  // Render-order dependency (don't break this): on first render leave_type is
  // empty, so `isSickLeave` is false, `scanConfig` is null, and the seeded scan
  // panel is hidden. This mount effect sets leave_type = 'Sick Leave', which
  // flips `isSickLeave` true on the next render so `scanConfig` becomes non-null
  // and the panel — pre-seeded with `initialExtraction` — finally renders. The
  // panel is therefore intentionally absent on the very first paint.
  useEffect(() => {
    if (!initialExtraction) return
    onExtractionConsumed?.()
    if (initialExtraction.document_type === 'sick_leave') {
      const hasLeaveType = schema.fields.some((f) => f.id === 'leave_type')
      if (hasLeaveType) {
        const current = form.getValues('leave_type') as string | undefined
        if (!current) {
          form.setValue('leave_type', 'Sick Leave', { shouldDirty: false })
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Determine whether this template supports scan-to-fill and which fieldMap to use.
  // Salary Transfer Request: IBAN field id is 'iban'.
  const isSalaryTransfer = templateId === 'Salary Transfer Request'

  // Sick leave: Leave Application Form with leave_type === 'Sick Leave'.
  const hasLeaveTypeField = schema.fields.some((f) => f.id === 'leave_type')
  const watchedLeaveType: string | undefined = hasLeaveTypeField
    ? (form.watch('leave_type') as string | undefined)
    : undefined
  const isSickLeave =
    hasLeaveTypeField &&
    typeof watchedLeaveType === 'string' &&
    watchedLeaveType.toLowerCase().includes('sick')

  type ScanConfig = { expectedType: string; fieldMap: Record<string, string> } | null
  const scanConfig: ScanConfig = isSalaryTransfer
    ? {
        expectedType: 'bank_iban',
        fieldMap: {
          iban: 'iban',
          account_number: 'account_number',
          bank_name: 'bank_name',
          branch: 'branch',
        },
      }
    : isSickLeave
      ? {
          expectedType: 'sick_leave',
          fieldMap: {
            leave_from: 'start_date',
            leave_to: 'end_date',
            leave_days: 'total_days',
          },
        }
      : null

  function handleAccept(accepted: Record<string, string>): void {
    for (const [field, value] of Object.entries(accepted)) {
      form.setValue(field, value, { shouldDirty: true, shouldValidate: true })
    }
    // Salary transfer: optionally persist IBAN to the employee record.
    if (isSalaryTransfer && saveIbanToEmployee && employeeId && accepted['iban']) {
      ;(async () => {
        try {
          await api.updateEmployee(employeeId, { iban: accepted['iban'] })
          toast.success(t('extraction.salaryTransfer.ibanSaved'))
        } catch {
          toast.error(t('extraction.salaryTransfer.ibanSaveError'))
        }
      })()
    }
    setExtractionResult(null)
    setSaveIbanToEmployee(false)
  }

  // General Book Word-mode: detect the arabic_rich_full field.
  const isGeneralBook = schema.fields.some((f) => f.type === 'arabic_rich_full') && templateId !== 'Report'
  // Word mode is purely the body-mode toggle — classification is orthogonal
  // (required for BOTH modes; it only drives the ref, never the editor).
  const wordMode = isGeneralBook && bodyMode === 'word'
  // M5-1: showBodyModeToggle unused while toggle is commented out; kept for revert.
  // const showBodyModeToggle = isGeneralBook && !!onBodyModeChange

  const wordTemplatesQuery = useQuery({
    queryKey: ['word-templates'],
    queryFn: api.listWordTemplates,
    enabled: !!wordMode,
    // A restored template is only sent on a list read during this visit.
    refetchOnMount: 'always',
  })

  // A restored draft can name a template that has since left the library, or
  // arrive while the library cannot be read. The picker names it either way.
  const templateUnlisted =
    !!templateName && !wordTemplatesQuery.data?.some((tpl) => tpl.name === templateName)
  const templateState = templateName
    ? wordTemplateState(wordTemplatesQuery, templateName, templateSince)
    : null
  const libraryMissing = templateState === 'failed'
  const templateGone = templateState === 'gone'

  const tableSchemaQuery = useQuery({
    queryKey: ['word-template-table', templateName],
    queryFn: () => api.getWordTemplateTable(templateName!),
    enabled: wordMode && !!templateName,
  })

  // Group fields by their `group` attribute.
  // In Word mode, skip the arabic_rich_full body field — it's in Word.
  // Recipient/CC pickers stay even with a template selected: save-as-template
  // re-injects {{ recipient_name }} / {{ cc }}, so the template is a shell and
  // these fields fill it (they were hidden while templates froze the source
  // book's addressee — that freeze is gone).
  // Ungrouped fields land in a synthetic "_default" bucket, rendered first.
  const groups = new Map<string, TemplateField[]>()
  for (const field of schema.fields) {
    if (wordMode && field.type === 'arabic_rich_full') continue
    const groupKey = field.group ?? '_default'
    const existing = groups.get(groupKey)
    if (existing) {
      existing.push(field)
    } else {
      groups.set(groupKey, [field])
    }
  }

  return (
    <FormProvider {...form}>
      <LeaveDateMathBridge fields={schema.fields} />

      {/* Scan-to-fill — only rendered for salary-transfer and sick-leave templates */}
      {scanConfig && (
        <div className="mb-3 space-y-2.5 sm:mb-4 sm:space-y-3">
          <ExtractionDropzone
            expectedType={scanConfig.expectedType}
            onExtracted={setExtractionResult}
          />
          {extractionResult && (
            <>
              <ExtractionReviewPanel
                result={extractionResult}
                fieldMap={scanConfig.fieldMap}
                onAccept={handleAccept}
                onDismiss={() => {
                  setExtractionResult(null)
                  setSaveIbanToEmployee(false)
                }}
              />
              {/* Save IBAN to employee record — salary transfer only, employees.edit gated */}
              {isSalaryTransfer && employeeId && (
                <CapabilityGate cap="employees.edit">
                  <label className="flex cursor-pointer items-center gap-2 text-[0.82em] text-muted-foreground pointer-coarse:min-h-[44px]">
                    <input
                      type="checkbox"
                      checked={saveIbanToEmployee}
                      onChange={(e) => setSaveIbanToEmployee(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-border accent-primary"
                    />
                    {t('extraction.salaryTransfer.saveIbanToEmployee')}
                  </label>
                </CapabilityGate>
              )}
            </>
          )}
        </div>
      )}

      {/* M5-1: body-mode pill toggle hidden (General Books are word-only). Restore by uncommenting. */}
      {/* {showBodyModeToggle && (
        <div className="mb-3 flex gap-1" role="group" aria-label={t('books.word.writingMode')}>
          {(['editor', 'word'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => onBodyModeChange!(mode)}
              className={[
                'rounded-full px-3.5 py-1.5 text-[0.78em] font-medium transition-colors',
                bodyMode === mode
                  ? 'bg-primary-soft text-primary'
                  : 'text-muted-foreground hover:bg-surface-tinted hover:text-foreground',
              ].join(' ')}
              aria-pressed={bodyMode === mode}
            >
              {mode === 'editor' ? t('books.word.writeHere') : t('books.word.writeInWord')}
            </button>
          ))}
        </div>
      )} */}

      {/* General Book: template picker + manage button — only in word mode */}
      {wordMode && onTemplateNameChange && (
        <div className="mb-2.5 sm:mb-3">
          <label className="mb-1 block text-[0.78em] font-medium text-muted-foreground">
            {t('books.word.templatePicker')}
          </label>
          <div className="flex items-center gap-1.5">
            <select
              value={templateName ?? ''}
              onChange={(e) => onTemplateNameChange(e.target.value || null)}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[0.85em] pointer-coarse:min-h-[44px]"
              aria-label={t('books.word.templatePicker')}
            >
              <option value="">{t('books.word.templateNone')}</option>
              {templateUnlisted && (
                <option value={templateName} disabled>
                  {templateName.replace(/\.docx$/i, '')}
                </option>
              )}
              {(['base', 'custom'] as const).map((kind) => {
                const group = (wordTemplatesQuery.data ?? []).filter((tpl) => tpl.kind === kind)
                if (group.length === 0) return null
                return (
                  <optgroup
                    key={kind}
                    label={t(
                      kind === 'base'
                        ? 'books.word.baseTemplate.group'
                        : 'books.word.customTemplate.group',
                    )}
                  >
                    {group.map((tpl) => (
                      <option key={tpl.name} value={tpl.name}>
                        {tpl.kind === 'base'
                          ? t('books.word.baseTemplate.table')
                          : tpl.name.replace(/\.docx$/i, '')}
                      </option>
                    ))}
                  </optgroup>
                )
              })}
            </select>
            <button
              type="button"
              onClick={() => setTplManagerOpen(true)}
              aria-label={t('books.word.manageTemplates')}
              title={t('books.word.manageTemplates')}
              className="shrink-0 rounded-lg border border-border px-2.5 py-2 text-[0.85em] text-muted-foreground hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              ⚙
            </button>
          </div>
          {libraryMissing ? (
            <div role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-sm text-destructive-text">
              {t('common.loadError')}
              <Button type="button" variant="outline" size="sm" className="pointer-coarse:min-h-[44px]" onClick={() => void wordTemplatesQuery.refetch()}>
                {t('common.retry')}
              </Button>
            </div>
          ) : templateGone ? (
            <p role="alert" className="mt-1 text-sm text-destructive-text">
              {t('books.word.templateUnavailable')}
            </p>
          ) : templateName && (
            <p className="mt-1 text-[0.72em] text-muted-foreground">
              {t('books.word.managerWithTemplate')}
            </p>
          )}
          <WordTemplateManager
            open={tplManagerOpen}
            onOpenChange={setTplManagerOpen}
            selectedTemplateName={templateName}
            onSelectedTemplateNameChange={onTemplateNameChange}
          />
          {/* Table grid — only when template has a table */}
          {templateName && !templateGone && tableSchemaQuery.isPending && (
            <p className="mt-2 text-[0.75em] text-muted-foreground">
              {t('books.word.tableGrid.loading')}
            </p>
          )}
          {templateName && !templateGone && tableSchemaQuery.isError && (
            <p className="mt-2 text-[0.75em] text-destructive">
              {t('books.word.tableGrid.error')}
            </p>
          )}
          {templateName && !templateGone && tableSchemaQuery.data?.has_table && (
            <div className="mt-3">
              <TableGridField
                name="table_rows"
                columns={tableSchemaQuery.data.columns}
              />
            </div>
          )}
        </div>
      )}

      {/* General Book: classification picker + Word-mode body panel */}
      {isGeneralBook && onClassificationChange && (
        <div className="mb-3 sm:mb-4">
          <ClassificationField
            name="classification_code"
            label_en={t('books.word.classification')}
            label_ar={t('books.word.classification')}
            required
            value={classificationCode}
            onChange={onClassificationChange}
            isAllowed={isClassificationAllowed}
          />
          {/* The "body is written in Word" note lives on the submit row only —
              it used to render here TOO, saying the same thing twice. */}
        </div>
      )}

      <div className="space-y-4 sm:space-y-6">
        {Array.from(groups.entries()).map(([groupKey, groupFields]) => {
          if (groupKey === '_default') {
            return (
              <div key="_default" className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 max-md:[&>*]:min-w-0">
                {groupFields.map((f) => renderField(f, schema.fields, employeeId, templateId))}
              </div>
            )
          }

          const groupLabel = t(`application.groups.${groupKey}`, { defaultValue: groupKey })

          return (
            <fieldset key={groupKey} className="min-w-0">
              <legend className="w-full border-b pb-2 text-base font-semibold text-foreground">
                {groupLabel}
              </legend>
              <div className="mt-3 grid grid-cols-1 gap-4 sm:mt-4 sm:grid-cols-2 sm:gap-x-6 max-md:[&>*]:min-w-0">
                {groupFields.map((f) => renderField(f, schema.fields, employeeId, templateId))}
              </div>
            </fieldset>
          )
        })}
      </div>
    </FormProvider>
  )
}

/**
 * Tiny inner component so `useLeaveDateMath` can call `useFormContext()`
 * from inside the FormProvider tree. Renders nothing.
 */
function LeaveDateMathBridge({ fields }: { fields: TemplateField[] }): null {
  useLeaveDateMath(fields)
  return null
}
