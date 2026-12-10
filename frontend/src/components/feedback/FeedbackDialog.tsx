/**
 * The Feedback form: a modal on desktop, a bottom sheet on phones
 * (`DialogShell`). It sends a Feedback submission with exactly the context its
 * "Technical details" preview lists, and nothing else: the route pattern (no
 * query string, hash or record ids), the UI language, the viewport and, from
 * the crash screen, the crash report id and error message.
 *
 * It depends on no router, query client or auth context, so the crash screen
 * can open it outside the shell. The caller decides what success looks like.
 * A failed send keeps every field and says "Not sent"; nothing is written to
 * browser storage.
 */
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ChevronDown } from 'lucide-react'

import { DialogBody, DialogFooter, DialogShell, Field } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { apiErrorMessage } from '@/lib/api'
import {
  BODY_MAX,
  FEEDBACK_KINDS,
  SUMMARY_MAX,
  feedbackApi,
  routePattern,
  type FeedbackCreate,
  type FeedbackKind,
  type FeedbackMineDetail,
} from '@/lib/feedback'
import { cn } from '@/lib/utils'

interface FeedbackDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialKind: FeedbackKind
  /** The current location's pathname; only its route pattern is sent. */
  pathname: string
  crashReportId?: string | null
  errorMessage?: string | null
  onSent: (detail: FeedbackMineDetail) => void
}

const choiceClass =
  'flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-surface-tinted has-[:checked]:border-primary has-[:checked]:bg-primary-soft has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring'
/** Matches the `Field` labels: a fieldset of choices reads as one more field. */
const legendClass = 'mb-1.5 text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground'

export function FeedbackDialog({
  open,
  onOpenChange,
  initialKind,
  pathname,
  crashReportId = null,
  errorMessage = null,
  onSent,
}: FeedbackDialogProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ids = useId()
  const [kind, setKind] = useState<FeedbackKind>(initialKind)
  const [summary, setSummary] = useState('')
  const [body, setBody] = useState('')
  const [stopsWork, setStopsWork] = useState(false)
  const [sending, setSending] = useState(false)
  const [showErrors, setShowErrors] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // Measured when the form opens: the screen the Submitter was looking at.
  const [viewport] = useState(() => `${window.innerWidth}x${window.innerHeight}`)

  const context = {
    route_pattern: routePattern(pathname),
    ui_language: i18n.language.startsWith('ar') ? 'ar' : 'en',
    viewport,
    ...(crashReportId ? { crash_report_id: crashReportId } : {}),
    ...(errorMessage ? { error_message: errorMessage } : {}),
  } satisfies Omit<FeedbackCreate, 'kind' | 'summary' | 'body' | 'stops_work'>

  const summaryError = showErrors && !summary.trim() ? t('feedback.form.summaryRequired') : undefined
  const bodyError = showErrors && !body.trim() ? t('feedback.form.bodyRequired') : undefined

  async function send(event: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setShowErrors(true)
    if (!summary.trim() || !body.trim()) return
    setSending(true)
    setFailure(null)
    try {
      const detail = await feedbackApi.create({
        kind,
        summary: summary.trim(),
        body: body.trim(),
        stops_work: kind === 'problem' && stopsWork,
        ...context,
      })
      onSent(detail)
    } catch (err) {
      setFailure(apiErrorMessage(err))
    } finally {
      setSending(false)
    }
  }

  const details: [string, string][] = [
    [t('feedback.form.route'), context.route_pattern],
    [t('feedback.form.language'), t(`feedback.inbox.context.languages.${context.ui_language}`)],
    [t('feedback.form.viewport'), context.viewport],
    ...(context.crash_report_id ? [[t('feedback.form.crashReport'), context.crash_report_id] as [string, string]] : []),
    ...(context.error_message ? [[t('feedback.form.errorMessage'), context.error_message] as [string, string]] : []),
  ]

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={t(`feedback.form.title_${kind}`)}
      description={t('feedback.form.description')}
      size="md"
      busy={sending}
    >
      <form noValidate onSubmit={(event) => void send(event)} className="flex min-h-0 flex-1 flex-col">
        <DialogBody>
          <fieldset className="flex flex-col gap-1.5">
            <legend className={legendClass}>{t('feedback.form.kind')}</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {FEEDBACK_KINDS.map((option) => (
                <label key={option} className={choiceClass}>
                  <input
                    type="radio"
                    name={`${ids}-kind`}
                    value={option}
                    checked={kind === option}
                    onChange={() => setKind(option)}
                    className="h-4 w-4 shrink-0 accent-primary"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{t(`feedback.kind.${option}`)}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <Field
            id={`${ids}-summary`}
            label={t('feedback.form.summary')}
            hint={t('feedback.form.summaryHint', { max: SUMMARY_MAX })}
            error={summaryError}
            required
          >
            <Input
              id={`${ids}-summary`}
              value={summary}
              maxLength={SUMMARY_MAX}
              onChange={(event) => setSummary(event.target.value)}
              aria-invalid={summaryError ? true : undefined}
              dir="auto"
            />
          </Field>

          <Field
            id={`${ids}-body`}
            label={t('feedback.form.body')}
            hint={t(`feedback.form.prompt_${kind}`)}
            error={bodyError}
            required
          >
            <Textarea
              id={`${ids}-body`}
              value={body}
              maxLength={BODY_MAX}
              rows={5}
              onChange={(event) => setBody(event.target.value)}
              aria-invalid={bodyError ? true : undefined}
              dir="auto"
              className="min-h-[120px]"
            />
          </Field>

          {kind === 'problem' && (
            <fieldset>
              <legend className={legendClass}>{t('feedback.form.stopsWork')}</legend>
              <div className="flex flex-wrap gap-2">
                {([true, false] as const).map((value) => (
                  <label key={String(value)} className={cn(choiceClass, 'min-w-24')}>
                    <input
                      type="radio"
                      name={`${ids}-stops`}
                      checked={stopsWork === value}
                      onChange={() => setStopsWork(value)}
                      className="h-4 w-4 shrink-0 accent-primary"
                    />
                    {t(value ? 'feedback.form.yes' : 'feedback.form.no')}
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <p className="rounded-md bg-surface-tinted px-3 py-2 text-xs leading-snug text-muted-foreground">
            {t('feedback.form.privacy')}
          </p>

          <details className="group rounded-md border border-border">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-xs font-medium text-foreground [&::-webkit-details-marker]:hidden">
              {t('feedback.form.technical')}
              <ChevronDown
                className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none"
                strokeWidth={1.7}
                aria-hidden
              />
            </summary>
            <div className="flex flex-col gap-2 border-t border-border px-3 py-2.5 text-xs">
              <p className="text-muted-foreground">{t('feedback.form.technicalLead')}</p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                {details.map(([label, value]) => (
                  <div key={label} className="contents">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd className="min-w-0 font-mono text-foreground [overflow-wrap:anywhere]">
                      <bdi dir="ltr">{value}</bdi>
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="text-muted-foreground">{t('feedback.form.serverAdds')}</p>
            </div>
          </details>

          {failure && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-text"
            >
              <AlertTriangle aria-hidden strokeWidth={1.75} className="mt-px h-3.5 w-3.5 shrink-0" />
              <span className="flex min-w-0 flex-col gap-0.5">
                <strong className="font-semibold">{t('feedback.form.notSent')}</strong>
                <span dir="auto">{failure}</span>
                <span>{t('feedback.form.kept')}</span>
              </span>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={sending} onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={sending}>
            {sending ? t('feedback.form.sending') : t('feedback.form.send')}
          </Button>
        </DialogFooter>
      </form>
    </DialogShell>
  )
}
