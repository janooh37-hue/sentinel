/**
 * EmployeeSignatureCard — the on-form employee signature card.
 *
 * Locked design: docs/prototypes/employee-signature-form-final.html (combined
 * variant 4 + 2). Replaces SignatureField for the `employee_sig_path` field
 * whenever an employee is selected; SignatureField stays as the fallback for
 * admin-category forms with no employee.
 *
 * Behavior:
 *  - On mount / employee switch the card checks the vault for the employee's
 *    saved signature and renders the matching state instantly:
 *      • Loaded — ✓ green pill, "as it prints" document-cell preview, an
 *        "Embed in this form" checkbox (auto-ticked when a signature exists),
 *        a Replace… affordance and an info line (whose profile + when).
 *      • None — amber pill + the draw/upload panel directly; saving flips the
 *        card to Loaded and (by default) stores the signature on the profile.
 *  - A freshly drawn/uploaded signature is bound to the RHF `name` field as a
 *    PNG data URL; at generate time the backend lets a drawn data-URL win over
 *    the saved vault signature.
 *  - The printed-cell preview is a document facsimile: white paper, serif,
 *    bilingual labels hardcoded in BOTH languages exactly like the DOCX —
 *    it never translates and never mirrors (dir="ltr").
 */

import { useContext, useEffect, useRef, useState } from 'react'
import { Controller, useFormContext, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from '@/lib/toast'

import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { SignatureDrawPanel } from '@/components/signature/SignatureDrawPanel'
import { FieldDefaultContext } from '../fieldDefaults'
import { api, type SubmitterRead, apiErrorMessage } from '@/lib/api'
import { invalidateSignatures } from '@/lib/globalRefresh'

export interface EmployeeSignatureCardProps {
  /** RHF field carrying a drawn/uploaded PNG data URL (`employee_sig_path`). */
  name: string
  /** RHF boolean mapping to `embed_signature.employee` (`hand_sign_employee`). */
  embedName: string
  employeeId: string
  /** True for forms with a companion page that keeps the applicant's own
   *  signature (Leave Application Form → page-2 undertaking). Drives the
   *  "applicant still signs page 2" note in the submitter-swap notice. */
  hasCompanion?: boolean
}

export function EmployeeSignatureCard({
  name,
  embedName,
  employeeId,
  hasCompanion = false,
}: EmployeeSignatureCardProps): React.JSX.Element {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { control, setValue, getValues } = useFormContext()
  const noteDefault = useContext(FieldDefaultContext)
  const [replaceMode, setReplaceMode] = useState(false)

  const query = useQuery({
    queryKey: ['employee-signature', employeeId],
    queryFn: () => api.getEmployeeSignature(employeeId),
    staleTime: 5 * 60 * 1000,
    retry: false,
  })

  const drawn = useWatch({ control, name }) as string | undefined
  const embedOn = !!(useWatch({ control, name: embedName }) as
    | boolean
    | undefined)

  // Submitter swap (every form with a Submitter box): when a submitter is
  // picked, their signature (their linked employee's saved signature, or a
  // standalone submitter's upload) fills the employee cell instead of the
  // applicant's, with no applicant signature or embed tick needed. This card
  // keeps managing the APPLICANT's signature only where it still prints: the
  // no-submitter case and a companion page (Leave Application → page-2
  // undertaking).
  const submitterId = useWatch({ control, name: 'submitter_id' }) as
    | string
    | undefined
  const { data: submitters = [] } = useQuery<SubmitterRead[]>({
    queryKey: ['submitters'],
    queryFn: () => api.listSubmitters(),
    enabled: !!submitterId,
    staleTime: 5 * 60 * 1000,
  })
  const chosenSubmitter = submitterId
    ? submitters.find((s) => String(s.id) === submitterId)
    : undefined
  const submitterEmpId = chosenSubmitter?.employee_id ?? null
  const submitterActive = !!chosenSubmitter
  const showEmployeeControls = !submitterActive || hasCompanion

  const submitterSigQuery = useQuery({
    queryKey: ['employee-signature', submitterEmpId],
    queryFn: () => api.getEmployeeSignature(submitterEmpId as string),
    enabled: submitterActive && !!submitterEmpId,
    staleTime: 5 * 60 * 1000,
    retry: false,
  })
  const submitterSig = submitterSigQuery.data?.dataUrl ?? null

  // Bumped on every employee switch and every save. A profile upload binds the
  // form only after it resolves; if anything newer happened meanwhile (another
  // save, or a different employee), its late result must not overwrite it.
  const bindingRef = useRef(0)
  useEffect(() => {
    bindingRef.current += 1
  }, [employeeId])

  // Embed default: saved signature on file → embed pre-ticked; none → unticked.
  // A choice already on the form (a restored draft, or one made before this card
  // was shown again) wins over it. A drawn sig never survives an employee switch.
  const hasSaved = query.data !== undefined ? query.data !== null : undefined
  const defaultedFor = useRef(employeeId)
  useEffect(() => {
    if (hasSaved === undefined) return // still loading
    if (defaultedFor.current === employeeId && getValues(embedName) !== undefined) return
    defaultedFor.current = employeeId
    noteDefault(embedName, hasSaved)
    setValue(embedName, hasSaved, { shouldDirty: false })
    noteDefault(name, undefined)
    setValue(name, undefined)
    // Spec'd reset: the draw pad never stays open across an employee switch.
    setReplaceMode(false)
  }, [employeeId, hasSaved]) // eslint-disable-line react-hooks/exhaustive-deps

  const onUse = (
    dataUrl: string,
    saveToProfile: boolean,
  ): void | Promise<void> => {
    const binding = ++bindingRef.current
    if (!saveToProfile) {
      setValue(name, dataUrl, { shouldDirty: true })
      setValue(embedName, true, { shouldDirty: true })
      setReplaceMode(false)
      return
    }
    const toastId = toast.loading(t('application.attachments.uploading'))
    return (async () => {
      try {
        const blob = await (await fetch(dataUrl)).blob()
        await api.uploadSignature(employeeId, blob)
        toast.success(t('empSig.saved'), { id: toastId })
        invalidateSignatures(qc)
      } catch (err) {
        toast.error(apiErrorMessage(err), { id: toastId })
        throw err
      }
      if (binding !== bindingRef.current) return
      setValue(name, dataUrl, { shouldDirty: true })
      setValue(embedName, true, { shouldDirty: true })
      setReplaceMode(false)
    })()
  }

  const shownSig = drawn ?? query.data?.dataUrl ?? null
  const isLoaded = query.data != null || !!drawn
  const updatedAt = query.data?.updatedAt ?? null

  return (
    <Card className="col-span-1 sm:col-span-2 max-md:min-w-0">
      <CardHeader className="max-md:flex-wrap">
        <CardTitle>{t('empSig.title')}</CardTitle>
        {showEmployeeControls &&
          !query.isLoading &&
          (isLoaded ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2.5 py-0.5 text-xs font-semibold text-success">
              ✓ {t('empSig.loaded')}
            </span>
          ) : (
            <span className="inline-flex items-center rounded-full bg-warning-soft px-2.5 py-0.5 text-xs font-semibold text-warning">
              {t('empSig.none')}
            </span>
          ))}
      </CardHeader>
      <CardContent>
        {submitterActive && (
          <div
            className="mb-3 space-y-1.5 rounded-md border border-info/30 bg-info-soft px-3 py-2.5 text-xs text-foreground"
            role="note"
          >
            <p className="font-semibold text-info">
              {t('empSig.submitterTitle')}
            </p>
            {submitterEmpId === null ? (
              <p className="text-warning">
                {t('empSig.submitterNotLinked', {
                  name: chosenSubmitter?.name ?? '',
                })}
              </p>
            ) : submitterSigQuery.isLoading ? (
              <div
                className="h-6 w-24 animate-pulse rounded bg-surface-tinted"
                aria-hidden
              />
            ) : submitterSig ? (
              <div className="space-y-1.5">
                <p>
                  {t('empSig.submitterSigns', {
                    name: chosenSubmitter?.name ?? '',
                  })}
                </p>
                <span className="inline-flex items-center rounded-sm border border-border-strong bg-white px-2 py-1">
                  <img
                    src={submitterSig}
                    alt={t('empSig.submitterTitle')}
                    className="max-h-8 max-w-[150px]"
                    dir="ltr"
                  />
                </span>
              </div>
            ) : (
              <p className="text-warning">
                {t('empSig.submitterNoSig', {
                  name: chosenSubmitter?.name ?? '',
                })}
              </p>
            )}
            {hasCompanion && (
              <p className="text-muted-foreground">
                {t('empSig.submitterAppliesP2')}
              </p>
            )}
          </div>
        )}
        {showEmployeeControls &&
          (query.isLoading ? (
          <div
            className="h-16 animate-pulse rounded-md bg-surface-tinted"
            data-testid="emp-sig-loading"
            role="status"
            aria-label={t('common.loading')}
          />
        ) : isLoaded ? (
          <div className="space-y-3">
            {/* Printed-cell preview — document facsimile. Intentionally white
                paper with hardcoded bilingual labels (like the DOCX itself);
                never translates, never mirrors. */}
            <div className="rounded-sm border border-border-strong bg-white shadow-sm">
              <table
                className="w-full border-collapse font-serif text-xs max-md:table-fixed max-md:[overflow-wrap:anywhere]"
                dir="ltr"
              >
                <tbody>
                  <tr>
                    <td className="w-[46%] border border-border-strong bg-surface-tinted px-2.5 py-1.5 font-semibold text-foreground">
                      Employee signature
                      <br />
                      <span dir="rtl">توقيع الموظف</span>
                    </td>
                    <td className="border border-border-strong px-2.5 py-1.5">
                      {embedOn && shownSig ? (
                        <div
                          className="flex h-11 items-center justify-center"
                          data-testid="printed-cell-sig"
                        >
                          <img
                            src={shownSig}
                            alt={t('empSig.title')}
                            className="max-h-10 max-w-[170px] max-md:max-w-full max-md:object-contain"
                          />
                        </div>
                      ) : (
                        <div
                          className="mx-3 h-8 border-b border-dotted border-border-strong"
                          data-testid="printed-cell-blank"
                        />
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td className="border border-border-strong bg-surface-tinted px-2.5 py-1.5 font-semibold text-foreground">
                      Date
                      <br />
                      <span dir="rtl">التاريخ</span>
                    </td>
                    <td className="border border-border-strong px-2.5 py-1.5 text-center text-foreground">
                      {new Date().toLocaleDateString('en-GB')}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Controller
                  control={control}
                  name={embedName}
                  render={({ field }) => (
                    <input
                      type="checkbox"
                      checked={!!field.value}
                      onChange={(e) => field.onChange(e.target.checked)}
                      className="h-3.5 w-3.5 accent-primary"
                    />
                  )}
                />
                {t('empSig.embed')}
              </label>
              {!replaceMode && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ms-auto"
                  onClick={() => setReplaceMode(true)}
                >
                  {t('empSig.replace')}
                </Button>
              )}
            </div>

            <p className="text-xs text-muted-foreground">
              {embedOn
                ? query.data != null
                  ? `${t('empSig.savedOn', { id: employeeId })} · ${
                      updatedAt
                        ? t('empSig.updatedAt', {
                            date: new Date(updatedAt).toLocaleDateString(),
                          })
                        : t('empSig.justNow')
                    }`
                  : t('empSig.thisFormOnly')
                : t('empSig.blankHint')}
            </p>

            {replaceMode && (
              <SignatureDrawPanel
                onUse={onUse}
                onCancel={() => setReplaceMode(false)}
              />
            )}
          </div>
        ) : (
          <SignatureDrawPanel onUse={onUse} />
          ))}
      </CardContent>
    </Card>
  )
}
