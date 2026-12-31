/**
 * Profile tab — four section cards (personal / identity / work / finance) with
 * actionable missing-field rows → Identity documents (ID + passport tiles)
 * → Signature pad. Photo upload lives on the hero (top), not here.
 */

import { ACTIVITY_STATEMENT_QUERY } from '@/pages/employees/statement/statementModel'
import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { OFFICE_UNIT, isFemaleStaff, unitLabel } from '@/lib/dutyUnits'
import { ArrowLeftRight, Upload } from 'lucide-react'
import { differenceInCalendarDays, parseISO } from 'date-fns'
import { toast } from '@/lib/toast'

import { IdentityDocCard } from '@/components/employees/IdentityDocCard'
import { SignaturePad } from '@/components/employees/SignaturePad'
import { PassportField } from './PassportField'
import { ProfilePdfUploadDialog } from './ProfilePdfUploadDialog'
import { VAULT_MANAGE_CAP } from './profilePdfNaming'
import { pickEmployeeName } from '@/lib/employeeName'
import { api, apiErrorMessage } from '@/lib/api'
import type { EmployeeRead, EmployeeUpdate } from '@/lib/api'
import { canViewDutyCover, DUTY_COVER_RECEIVE_CAP } from '@/lib/dutyCover'
import { pickPosition } from '@/lib/employeePosition'
import { canViewFridayDuty } from '@/lib/fridayDutyAccess'
import { useCapabilities } from '@/lib/useCapabilities'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { TransferEmployeeDialog } from '../TransferEmployeeDialog'
import { EmployeeFridayDuty } from '../EmployeeFridayDuty'
import { isWorkingStatus } from '@/components/employees/schema'
import { EmployeeDutyCover } from '@/pages/dutyLocations/EmployeeDutyCover'

// ── Module-level constants ───────────────────────────────────────────────────

// Fields that should render in a monospace font (dates, IDs, financial codes).
const MONO_FIELDS = new Set([
  'dob',
  'doj',
  'doj_company',
  'uae_id_no',
  'uae_id_expiry',
  'passport_no',
  'passport_expiry',
  'iban',
  'contact',
])

// Feminine field labels (use notSetF instead of notSet).
const FEMININE_FIELDS = new Set(['nationality'])

// Fields edited with a date input in the inline gap editor.
const DATE_FIELDS = new Set(['dob', 'uae_id_expiry', 'passport_expiry', 'doj'])

// Tracked fields per section — these are the fields that may appear in `missing`.
const PERSONAL_TRACKED = ['name_ar', 'name_en', 'nationality', 'dob', 'contact']
const IDENTITY_TRACKED = ['uae_id_no', 'uae_id_expiry', 'passport_no', 'passport_expiry']
const WORK_TRACKED = ['position', 'department', 'duty_unit', 'doj']
const FINANCE_TRACKED = ['iban']

const WORK_LABELS: Readonly<Record<string, string>> = {
  status: 'dutyLocations.cover.employmentStatus',
  site: 'employees.fields.site',
  department: 'dutyLocations.cover.homeDepartment',
  duty_unit: 'dutyLocations.cover.homeUnit',
  duty_post: 'dutyLocations.cover.homePost',
  works_with: 'employees.fields.works_with',
}

// Returns days remaining until expiry if within [0, 90] days, otherwise null.
function nearExpiryDays(dateStr: string | null | undefined): number | null {
  if (!dateStr) return null
  const days = differenceInCalendarDays(parseISO(dateStr), new Date())
  return days >= 0 && days <= 90 ? days : null
}

// Pure helper — computes display value for a field (no missing-row logic).
function getFieldValue(
  field: string,
  employee: EmployeeRead,
  uaeExpiryDays: number | null,
  t: (k: string, options?: Record<string, unknown>) => string,
  language: string,
): React.ReactNode {
  switch (field) {
    case 'name_ar':
      return employee.name_ar
    case 'name_en':
      return employee.name_en
    case 'nationality':
      return employee.nationality
    case 'dob':
      return employee.dob
    case 'contact':
      return employee.contact
    case 'msg_language': {
      const lang = employee.msg_language
      if (!lang) return null
      return lang === 'ar'
        ? t('employees.fields.msgLanguageAr')
        : t('employees.fields.msgLanguageEn')
    }
    case 'uae_id_no':
      return employee.uae_id_no
    case 'uae_id_expiry': {
      const val = employee.uae_id_expiry
      if (!val) return null
      return (
        <>
          {val}
          {uaeExpiryDays !== null && (
            <bdi dir="auto" className="ms-2 inline-flex rounded-md bg-warning-soft px-2 py-0.5 font-sans text-xs font-semibold text-warning">
              {t('employees.lookup.daysLeft', { count: uaeExpiryDays })}
            </bdi>
          )}
        </>
      )
    }
    case 'passport_no':
      return employee.passport_no
    case 'passport_expiry':
      return employee.passport_expiry
    case 'position':
      return pickPosition(employee, language)
    case 'status':
      return t(`employees.status.${employee.status}`, { defaultValue: employee.status })
    case 'site':
      return t(`employees.site.${employee.site}`)
    case 'department':
      return employee.department
    case 'duty_unit':
      return unitLabel(employee.duty_unit, t)
    case 'works_with':
      return employee.works_with ?? OFFICE_UNIT
    case 'duty_post':
      return employee.duty_post
    case 'doj':
      return employee.doj
    case 'doj_company':
      return employee.doj_company
    case 'iban':
      return employee.iban
    default:
      return null
  }
}

// ── Sub-components (module level — avoids react-hooks/static-components) ────

interface InlineFieldEditorProps {
  employeeId: string
  field: string
  onDone: () => void
}

/** In-place editor for a single missing field — type-aware input (date fields
 *  get a date picker), single-field PATCH, Escape/cancel to close. */
function InlineFieldEditor({ employeeId, field, onDone }: InlineFieldEditorProps): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [value, setValue] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const isDate = DATE_FIELDS.has(field)
  const isMono = MONO_FIELDS.has(field)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const save = useMutation({
    mutationFn: () =>
      api.updateEmployee(employeeId, { [field]: value.trim() } as EmployeeUpdate),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['employee-detail', employeeId] })
      void qc.invalidateQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] })
      void qc.invalidateQueries({ queryKey: ['employees'] })
      toast.success(t('employees.toast.updated'))
      onDone()
    },
    onError: (err) => {
      toast.error(apiErrorMessage(err))
    },
  })

  const canSave = value.trim().length > 0 && !save.isPending

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        if (canSave) save.mutate()
      }}
    >
      <input
        ref={inputRef}
        type={isDate ? 'date' : 'text'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onDone()
        }}
        dir={isDate || isMono ? 'ltr' : undefined}
        className="h-9 min-w-0 flex-1 basis-36 rounded-md border bg-surface px-2 text-start text-sm text-foreground pointer-coarse:min-h-11 pointer-coarse:px-3 pointer-coarse:text-base max-md:w-full max-md:basis-full"
        aria-label={t(`employee.field.${field}`)}
      />
      <button
        type="submit"
        disabled={!canSave}
        className="rounded-md bg-primary px-2.5 py-1 text-[0.78em] font-semibold text-primary-foreground transition-colors hover:bg-primary-hover disabled:opacity-50 pointer-coarse:min-h-[44px] pointer-coarse:px-4"
      >
        {t('common.save')}
      </button>
      <button
        type="button"
        onClick={onDone}
        className="rounded-md px-2 py-1 text-[0.78em] font-medium text-muted-foreground transition-colors hover:text-foreground pointer-coarse:min-h-[44px] pointer-coarse:px-3"
      >
        {t('common.cancel')}
      </button>
    </form>
  )
}

interface FieldRowProps {
  field: string
  employee: EmployeeRead
  missingSet: Set<string>
  uaeExpiryDays: number | null
  canEdit: boolean
  fixingField: string | null
  onStartFix: (field: string) => void
  onDoneFix: () => void
}

function FieldRow({
  field,
  employee,
  missingSet,
  uaeExpiryDays,
  canEdit,
  fixingField,
  onStartFix,
  onDoneFix,
}: FieldRowProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const isMiss = missingSet.has(field)
  const isMono = MONO_FIELDS.has(field)
  const isFeminine = FEMININE_FIELDS.has(field)
  const isFixing = canEdit && isMiss && fixingField === field
  const val = getFieldValue(field, employee, uaeExpiryDays, t, i18n.language)

  return (
    <div
      data-field-row={field}
      className={cn(
        'grid items-baseline gap-x-3 gap-y-1 border-b border-hairline py-2.5 last:border-b-0',
        isFixing ? 'grid-cols-1' : 'grid-cols-[minmax(0,36%)_minmax(0,1fr)] max-md:grid-cols-1',
      )}
    >
      <div className="text-[0.82em] font-medium text-muted-foreground [overflow-wrap:anywhere]">
        {t(WORK_LABELS[field] ?? `employee.field.${field}`)}
      </div>
      <div
        className={cn(
          'min-w-0 text-[0.94em] text-foreground [overflow-wrap:anywhere]',
          isMono && !isMiss && 'font-mono text-[0.88em] tabular-nums',
        )}
        dir={isMono && !isMiss ? 'ltr' : undefined}
      >
        {isFixing ? (
          <InlineFieldEditor employeeId={employee.id} field={field} onDone={onDoneFix} />
        ) : isMiss ? (
          <span className="flex flex-wrap items-center gap-2.5">
            <span className="text-sm font-medium text-warning">
              {isFeminine ? t('employee.gaps.notSetF') : t('employee.gaps.notSet')}
            </span>
            {canEdit && (
              <button
                type="button"
                className="rounded-md bg-warning-soft px-2.5 py-1 text-sm font-semibold text-warning underline-offset-4 hover:underline pointer-coarse:min-h-11"
                onClick={() => onStartFix(field)}
              >
                {t('employee.gaps.addNow')}
              </button>
            )}
          </span>
        ) : (
          val ?? <span className="text-faint">—</span>
        )}
      </div>
    </div>
  )
}

interface SectionCardProps {
  sectionKey: string
  trackedFields: string[]
  fields: string[]
  employee: EmployeeRead
  missingSet: Set<string>
  uaeExpiryDays: number | null
  canEdit: boolean
  fixingField: string | null
  onStartFix: (field: string) => void
  onDoneFix: () => void
  footer?: React.ReactNode
}

function SectionCard({
  sectionKey,
  trackedFields,
  fields,
  employee,
  missingSet,
  uaeExpiryDays,
  canEdit,
  fixingField,
  onStartFix,
  onDoneFix,
  footer,
}: SectionCardProps): React.JSX.Element {
  const { t } = useTranslation()
  const missingCount = trackedFields.filter((f) => missingSet.has(f)).length

  return (
    <section className="min-w-0 rounded-lg border border-hairline bg-surface p-4">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-base font-semibold text-foreground">
          {t(`employee.section.${sectionKey}`)}
        </h3>
        {missingCount > 0 ? (
          <span className="rounded-md bg-warning-soft px-2 py-0.5 text-xs font-semibold text-warning">
            {t('employee.gaps.sectionMissing', { count: missingCount })}
          </span>
        ) : (
          <span className="text-xs font-medium text-success">
            {t('employee.gaps.sectionComplete')}
          </span>
        )}
      </div>
      {fields.map((field) => (
        <FieldRow
          key={field}
          field={field}
          employee={employee}
          missingSet={missingSet}
          uaeExpiryDays={uaeExpiryDays}
          canEdit={canEdit}
          fixingField={fixingField}
          onStartFix={onStartFix}
          onDoneFix={onDoneFix}
        />
      ))}
      {footer}
    </section>
  )
}

// ── Main component ───────────────────────────────────────────────────────────

interface Props {
  employee: EmployeeRead
  missing: string[]
  /** Field the sidebar gaps card asked us to open an inline editor for. */
  requestedFixField?: string | null
  /** Called once the requested field's editor has been opened. */
  onFixHandled?: () => void
}

export function ProfileTab({
  employee,
  missing,
  requestedFixField,
  onFixHandled,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const { has } = useCapabilities()
  const qc = useQueryClient()
  const canEdit = has('employees.edit')
  // Vault uploads/replace/delete are their own atomic capability — profile
  // edits don't cover vault contents (mirrors the backend route gate).
  const canManageVault = has(VAULT_MANAGE_CAP)
  const [uploadOpen, setUploadOpen] = useState(false)
  const uploadButton = useRef<HTMLButtonElement>(null)
  const employeeName = pickEmployeeName(employee, i18n.language)

  const [transferOpen, setTransferOpen] = useState(false)
  const [fixingField, setFixingField] = useState<string | null>(null)

  // Sidebar gaps-card handoff: open the inline editor for the requested field.
  // Render-time state adjustment (not an effect) per React's derived-state
  // guidance — reacts to each null→field transition of requestedFixField.
  const requested = requestedFixField ?? null
  const [lastRequested, setLastRequested] = useState<string | null>(null)
  if (requested !== lastRequested) {
    setLastRequested(requested)
    if (requested) setFixingField(requested)
  }

  // External-system half of the handoff: scroll the row into view, then tell
  // the parent the request was consumed.
  useEffect(() => {
    if (!requestedFixField) return
    document
      .querySelector(`[data-field-row="${requestedFixField}"]`)
      ?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    onFixHandled?.()
  }, [requestedFixField, onFixHandled])

  const handleDoneFix = (): void => setFixingField(null)

  const { data: tree, isError: vaultError, refetch: retryVault } = useQuery({
    queryKey: ['vault', employee.id],
    queryFn: () => api.getVault(employee.id),
  })

  const invalidateVault = (): void => {
    void qc.invalidateQueries({ queryKey: ['vault', employee.id] })
  }

  const invalidateEmployee = (): void => {
    void qc.invalidateQueries({ queryKey: ['employee-detail', employee.id] })
    void qc.invalidateQueries({ queryKey: [ACTIVITY_STATEMENT_QUERY] })
  }

  const missingSet = new Set(missing)
  const uaeExpiryDays = nearExpiryDays(employee.uae_id_expiry)

  // A departed (Resigned, Terminated, Transferred) employee cannot be posted.
  const transferFooter = canEdit && has('documents.duty_transfer') && isWorkingStatus(employee.status) ? (
    <div className="mt-3 flex justify-end">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => setTransferOpen(true)}
      >
        <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden />
        {t('employee.profile.transfer')}
      </Button>
      {transferOpen && (
        <TransferEmployeeDialog open employee={employee} onOpenChange={setTransferOpen} />
      )}
    </div>
  ) : null

  return (
    <div className="space-y-4">
      {canViewDutyCover(has) && <EmployeeDutyCover employeeId={employee.id} canViewIncoming={has(DUTY_COVER_RECEIVE_CAP)} />}
      {canManageVault && employee.id && (
        <section className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
          <div className="min-w-0 flex-1 basis-64">
            <h2 className="text-base font-semibold">{t('employee.docs.upload.profileTitle')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('employee.docs.upload.destinationNote')}</p>
          </div>
          <Button ref={uploadButton} type="button" className="min-h-11 max-md:h-auto max-md:max-w-full max-md:py-2 max-md:leading-snug max-md:whitespace-normal" onClick={() => setUploadOpen(true)}>
            <Upload className="size-4" aria-hidden />
            {t('employee.docs.upload.button')}
          </Button>
          <ProfilePdfUploadDialog
            open={uploadOpen}
            onOpenChange={setUploadOpen}
            employeeId={employee.id}
            employeeName={employeeName}
            returnFocusRef={uploadButton}
            onUploaded={(count) => toast.success(t('employee.docs.upload.filedFeedback', { count, name: employeeName }))}
          />
        </section>
      )}
      <div className="grid items-start gap-4 max-md:grid-cols-1 md:grid-cols-2">
        {/* Personal */}
        <SectionCard
          sectionKey="personal"
          trackedFields={PERSONAL_TRACKED}
          fields={['name_ar', 'name_en', 'nationality', 'dob', 'contact', 'msg_language']}
          employee={employee}
          missingSet={missingSet}
          uaeExpiryDays={uaeExpiryDays}
          canEdit={canEdit}
          fixingField={fixingField}
          onStartFix={setFixingField}
          onDoneFix={handleDoneFix}
        />

        {/* Identity data */}
        <SectionCard
          sectionKey="identity"
          trackedFields={IDENTITY_TRACKED}
          fields={['uae_id_no', 'uae_id_expiry', 'passport_no', 'passport_expiry']}
          employee={employee}
          missingSet={missingSet}
          uaeExpiryDays={uaeExpiryDays}
          canEdit={canEdit}
          fixingField={fixingField}
          onStartFix={setFixingField}
          onDoneFix={handleDoneFix}
        />

        {/* Work */}
        <SectionCard
          sectionKey="work"
          trackedFields={WORK_TRACKED}
          // Loaned people work at neither site; their status says so.
          fields={['position', 'status', ...(employee.status === 'Loaned' ? [] : ['site']), 'department', 'duty_unit', ...(isFemaleStaff(employee.duty_unit) ? ['works_with'] : []), 'duty_post', 'doj', 'doj_company']}
          employee={employee}
          missingSet={missingSet}
          uaeExpiryDays={uaeExpiryDays}
          canEdit={canEdit}
          fixingField={fixingField}
          onStartFix={setFixingField}
          onDoneFix={handleDoneFix}
          footer={transferFooter}
        />

        {/* Finance */}
        <SectionCard
          sectionKey="finance"
          trackedFields={FINANCE_TRACKED}
          fields={['iban']}
          employee={employee}
          missingSet={missingSet}
          uaeExpiryDays={uaeExpiryDays}
          canEdit={canEdit}
          fixingField={fixingField}
          onStartFix={setFixingField}
          onDoneFix={handleDoneFix}
        />
      </div>

      {canViewFridayDuty(has) && <EmployeeFridayDuty employeeId={employee.id} />}

      {/* ── Identity documents (scan tiles + PassportField) ────────────────── */}
      <section className="space-y-3">
        <h3 className="text-[0.92em] font-semibold">{t('employee.identity.title')}</h3>
        {vaultError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive-text">
            {t('common.loadError')}
            <Button type="button" variant="secondary" onClick={() => void retryVault()}>{t('common.retry')}</Button>
          </div>
        ) : (
          tree && (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <IdentityDocCard
                  employeeId={employee.id}
                  kind="uae_id"
                  docNumber={employee.uae_id_no ?? null}
                  entry={tree.folders.uae_id?.[0] ?? null}
                  canManageVault={canManageVault}
                  onChanged={invalidateVault}
                />
                <IdentityDocCard
                  employeeId={employee.id}
                  kind="passport"
                  docNumber={employee.passport_no ?? null}
                  entry={tree.folders.passport?.[0] ?? null}
                  canManageVault={canManageVault}
                  onChanged={invalidateVault}
                />
              </div>
              {/* Passport OCR field — badge + editable number + Read from scan */}
              <PassportField
                employeeId={employee.id}
                passportNo={employee.passport_no ?? null}
                source={employee.passport_no_source ?? null}
                hasScan={employee.has_passport_scan}
                canEdit={canEdit}
                onSaved={invalidateEmployee}
              />
            </>
          )
        )}
      </section>

      {/* ── Signature (bottom) ─────────────────────────────────────────────── */}
      <SignaturePad employeeId={employee.id} canEdit={canEdit} />
    </div>
  )
}
