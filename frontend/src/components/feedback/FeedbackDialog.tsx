/**
 * The Feedback form: a modal on desktop, a bottom sheet on phones
 * (`DialogShell`). Only confirmed image previews are attached. The technical
 * context is limited to the route pattern (no query string, hash or record
 * ids), language, viewport and crash details shown in the preview.
 *
 * It depends on no router, query client or auth context, so the crash screen
 * can open it outside the shell. The caller decides what success looks like.
 * An unconfirmed send keeps the draft in memory, with the same ID for retry.
 */
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ChevronDown } from 'lucide-react'

import { DialogBody, DialogFooter, DialogShell, Field } from '@/components/forms/DialogShell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { ApiError, apiErrorMessage } from '@/lib/api'
import {
  BODY_MAX,
  FEEDBACK_CATEGORIES,
  FEEDBACK_KINDS,
  SUMMARY_MAX,
  feedbackApi,
  newFeedbackId,
  routePattern,
  type FeedbackCategory,
  type FeedbackCreate,
  type FeedbackKind,
  type FeedbackMineDetail,
} from '@/lib/feedback'
import { cn } from '@/lib/utils'

import { FeedbackFaq } from './FeedbackFaq'
import { FeedbackImagePicker } from './FeedbackImages'

interface FeedbackDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialKind: FeedbackKind
  /** The standalone FAQ and the crash screen don't need another FAQ panel. */
  allowFaq?: boolean
  /** The current location's pathname; only its route pattern is sent. */
  pathname: string
  crashReportId?: string | null
  errorMessage?: string | null
  onSent: (detail: FeedbackMineDetail) => void
}

const choiceClass =
  'flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm text-foreground transition-colors hover:bg-surface-tinted has-[:checked]:border-primary has-[:checked]:bg-primary-soft has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring'
/** Matches the `Field` labels: a fieldset of choices reads as one more field. */
const legendClass =
  'mb-1.5 text-xs font-medium uppercase tracking-[0.08em] text-muted-foreground rtl:normal-case rtl:tracking-normal'

export function FeedbackDialog({
  open,
  onOpenChange,
  initialKind,
  allowFaq = false,
  pathname,
  crashReportId = null,
  errorMessage = null,
  onSent,
}: FeedbackDialogProps): React.JSX.Element {
  const { t, i18n } = useTranslation()
  const ids = useId()
  const [kind, setKind] = useState<FeedbackKind>(initialKind)
  const [browsing, setBrowsing] = useState(false)
  const [search, setSearch] = useState('')
  const backLink = useRef<HTMLButtonElement>(null)
  const kindPicker = useRef<HTMLFieldSetElement>(null)
  const moving = useRef(false)

  // Switching panels removes the focused button. Return to the top without
  // opening the phone keyboard or interrupting arrow keys on the kind radios.
  function switchPanel(next: boolean): void {
    moving.current = true
    setBrowsing(next)
  }
  useLayoutEffect(() => {
    if (!moving.current) return
    moving.current = false
    const picker = kindPicker.current
    if (picker?.parentElement) picker.parentElement.scrollTop = 0
    const target = browsing ? picker?.querySelector<HTMLInputElement>('input:checked') : backLink.current
    target?.focus({ preventScroll: true })
  }, [browsing])
  const [category, setCategory] = useState<FeedbackCategory>('general')
  const [summary, setSummary] = useState('')
  const [body, setBody] = useState('')
  const [stopsWork, setStopsWork] = useState(false)
  const [images, setImages] = useState<string[]>([])
  const [imagesBusy, setImagesBusy] = useState(false)
  const [sending, setSending] = useState(false)
  const sendInFlight = useRef(false)
  const attempt = useRef<{ id: string; contextKey: string } | null>(null)
  const [showErrors, setShowErrors] = useState(false)
  const [failure, setFailure] = useState<{ message: string; uncertain: boolean } | null>(null)
  // Measured when the form opens: the screen the Submitter was looking at.
  const [viewport] = useState(() => `${window.innerWidth}x${window.innerHeight}`)

  const context = {
    route_pattern: routePattern(pathname),
    ui_language: i18n.language.startsWith('ar') ? 'ar' : 'en',
    viewport,
    ...(crashReportId ? { crash_report_id: crashReportId } : {}),
    ...(errorMessage ? { error_message: errorMessage } : {}),
  } satisfies Pick<FeedbackCreate, 'route_pattern' | 'ui_language' | 'viewport' | 'crash_report_id' | 'error_message'>

  const summaryError = showErrors && !summary.trim() ? t('feedback.form.summaryRequired') : undefined
  const bodyError = showErrors && !body.trim() ? t('feedback.form.bodyRequired') : undefined

  function edit<T>(set: (value: T) => void, value: T): void {
    attempt.current = null
    setFailure(null)
    set(value)
  }

  function changeOpen(next: boolean): void {
    if (!next) {
      attempt.current = null
      setImages([])
    }
    onOpenChange(next)
  }

  async function send(event: React.SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (browsing || sendInFlight.current || imagesBusy) return
    setShowErrors(true)
    if (!summary.trim() || !body.trim()) return

    // The route, language or crash context can change without editing a field.
    // Don't serialize or duplicate the images just to track the send attempt.
    const contextKey = JSON.stringify(context)
    if (attempt.current?.contextKey !== contextKey) attempt.current = { id: newFeedbackId(), contextKey }
    const requestId = attempt.current.id

    sendInFlight.current = true
    setSending(true)
    setFailure(null)
    let detail: FeedbackMineDetail
    try {
      detail = await feedbackApi.create({
        kind,
        category,
        summary: summary.trim(),
        body: body.trim(),
        stops_work: kind === 'problem' && stopsWork,
        request_id: requestId,
        ...(images.length ? { images } : {}),
        ...context,
      })
    } catch (err) {
      setFailure({
        message: apiErrorMessage(err, (code) => {
          if (code === 'FEEDBACK_IMAGE_INVALID') return 'feedback.images.invalid'
          if (code === 'FEEDBACK_REQUEST_CONFLICT') return 'feedback.staff.requestConflict'
        }),
        uncertain: !(err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408),
      })
      return
    } finally {
      sendInFlight.current = false
      setSending(false)
    }
    attempt.current = null
    setImages([])
    onSent(detail)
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
      onOpenChange={changeOpen}
      title={browsing ? t('feedback.faq.title') : t(`feedback.form.title_${kind}`)}
      description={browsing ? t('feedback.faq.hint') : t('feedback.form.description')}
      size="xl"
      busy={sending}
    >
      <form
        noValidate
        onSubmit={(event) => void send(event)}
        className={cn('flex min-h-0 flex-1 flex-col', browsing && 'basis-[92dvh] md:basis-[35rem]')}
      >
        <DialogBody>
          <fieldset ref={kindPicker} className="flex flex-col gap-1.5" disabled={sending}>
            <legend className={legendClass}>{t('feedback.form.kind')}</legend>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,6.25rem),1fr))] gap-1.5 sm:grid-cols-3 sm:gap-2">
              {FEEDBACK_KINDS.map((option) => (
                <label key={option} className={cn(choiceClass, 'min-w-0 justify-center gap-1 px-1 text-center sm:justify-start sm:gap-2 sm:px-3 sm:text-start', kind === option && 'border-primary bg-primary-soft')}>
                  <input
                    type="radio"
                    name={`${ids}-kind`}
                    value={option}
                    checked={kind === option}
                    onChange={() => {
                      edit(setKind, option)
                      setBrowsing(false)
                    }}
                    className="h-4 w-4 shrink-0 accent-primary"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{option === 'improvement' ? t('feedback.form.idea') : t(`feedback.kind.${option}`)}</span>
                </label>
              ))}
            </div>
          </fieldset>

          {browsing && <FeedbackFaq search={search} onSearch={setSearch} />}
          <div className={browsing ? 'hidden' : 'contents'}>
          {allowFaq && kind === 'help_question' && !browsing && (
            <button ref={backLink} type="button" disabled={sending} className="inline-flex min-h-11 items-center gap-2 self-start rounded-md bg-primary-soft px-3 text-sm font-medium text-primary-text" onClick={() => switchPanel(true)}>
              {t('feedback.faq.browse')}
            </button>
          )}
          <div className="grid gap-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <Field id={`${ids}-category`} label={t('feedback.staff.category')}>
              <select
                id={`${ids}-category`}
                className={cn(NATIVE_SELECT, 'h-11 w-full')}
                value={category}
                disabled={sending}
                onChange={(event) => edit(setCategory, event.target.value as FeedbackCategory)}
              >
                {FEEDBACK_CATEGORIES.map((option) => (
                  <option key={option} value={option}>{t(`feedback.category.${option}`)}</option>
                ))}
              </select>
            </Field>

            <Field
              id={`${ids}-summary`}
              label={t('feedback.form.summary')}
              hint={t('feedback.form.summaryHint', { max: SUMMARY_MAX })}
              error={summaryError}
              required
            >
              <Input
                id={`${ids}-summary`}
                className="h-11"
                value={summary}
                placeholder={t(`feedback.form.summaryExample_${kind}`)}
                maxLength={SUMMARY_MAX}
                onChange={(event) => edit(setSummary, event.target.value)}
                readOnly={sending}
                aria-invalid={summaryError ? true : undefined}
                dir={summary ? 'auto' : undefined}
              />
            </Field>
          </div>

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
              placeholder={t(`feedback.form.bodyExample_${kind}`)}
              maxLength={BODY_MAX}
              rows={5}
              onChange={(event) => edit(setBody, event.target.value)}
              readOnly={sending}
              aria-invalid={bodyError ? true : undefined}
              dir={body ? 'auto' : undefined}
              className="min-h-[120px]"
            />
          </Field>

          {kind === 'problem' && (
            <fieldset disabled={sending}>
              <legend className={legendClass}>{t('feedback.form.stopsWork')}</legend>
              <div className="flex flex-wrap gap-2">
                {([true, false] as const).map((value) => (
                  <label key={String(value)} className={cn(choiceClass, 'min-w-24')}>
                    <input
                      type="radio"
                      name={`${ids}-stops`}
                      checked={stopsWork === value}
                      onChange={() => edit(setStopsWork, value)}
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
          <FeedbackImagePicker
            images={images}
            onChange={(next) => edit(setImages, next)}
            disabled={sending}
            onBusyChange={setImagesBusy}
          />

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
                <strong className="font-semibold">
                  {t(failure.uncertain ? 'feedback.staff.sendUnconfirmed' : 'feedback.form.notSent')}
                </strong>
                <span dir="auto">{failure.message}</span>
                <span>{t('feedback.form.kept')}</span>
              </span>
            </div>
          )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" disabled={sending} onClick={() => changeOpen(false)}>
            {t('common.cancel')}
          </Button>
          {browsing ? (
            <Button type="button" key="ask" onClick={() => switchPanel(false)}>{t('feedback.faq.ask')}</Button>
          ) : (
            <Button type="submit" disabled={sending || imagesBusy}>
              {sending ? t('feedback.form.sending') : t('feedback.form.send')}
            </Button>
          )}
        </DialogFooter>
      </form>
    </DialogShell>
  )
}
