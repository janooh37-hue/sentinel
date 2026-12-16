import { useId, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { ApiError } from '@/lib/api'
import { FEEDBACK_SOLUTIONS_KEY, feedbackApi, type FeedbackInboxDetail, type FeedbackSolutionPublish } from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { DialogContent, DialogDescription, DialogHeader, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

import { InboxSection } from './InboxSection'
import { inboxErrorMessage } from './inboxModel'
import { useInboxMutation } from './useInboxMutation'

const QUESTION_MAX = 180
const ANSWER_MAX = 2000
const LANGUAGES = ['en', 'ar'] as const

type SolutionText = Pick<FeedbackSolutionPublish, 'question_en' | 'question_ar' | 'answer_en' | 'answer_ar'>
type Draft = { version: number; text: SolutionText; confirmed: boolean }
type PublicationChange =
  | { action: 'publish'; body: FeedbackSolutionPublish }
  | { action: 'unpublish'; version: number }

export function FeedbackInboxPublication({ id, version, resolved, solution }: {
  id: number
  version: number
  resolved: boolean
  solution: FeedbackInboxDetail['solution']
}): React.JSX.Element {
  const { t } = useTranslation()
  const client = useQueryClient()
  const audienceId = useId()
  const editorButton = useRef<HTMLButtonElement>(null)
  const editorIntro = useRef<HTMLParagraphElement>(null)
  const visibility = useRef<HTMLParagraphElement>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [unpublishVersion, setUnpublishVersion] = useState<number | null>(null)
  const mutation = useInboxMutation(
    id,
    (change: PublicationChange) => change.action === 'publish'
      ? feedbackApi.publishSolution(id, change.body)
      : feedbackApi.unpublishSolution(id, change.version),
    ({ action }) => {
      void client.invalidateQueries({ queryKey: FEEDBACK_SOLUTIONS_KEY })
      if (action === 'publish') setDraft(null)
      toast.success(t(action === 'publish' ? 'feedback.publication.publishSuccess' : 'feedback.publication.unpublishSuccess'))
    },
  )
  const state = solution ? (solution.published ? 'published' : 'unpublished') : 'notPublished'
  const editLabel = t(solution ? 'feedback.publication.edit' : 'feedback.publication.write')
  const stale = draft !== null && (
    draft.version !== version || (mutation.error instanceof ApiError && mutation.error.code === 'FEEDBACK_VERSION_CONFLICT')
  )
  const canPublish = resolved && !stale && !mutation.isPending && draft?.confirmed
    && Object.values(draft.text).every((value) => value.trim() !== '')

  function openEditor(): void {
    mutation.reset()
    // Bind the draft to the version it was opened from, not a later detail refresh.
    // Only the independently authored solution ever seeds these fields.
    setDraft({
      version,
      text: {
        question_en: solution?.question_en ?? '',
        question_ar: solution?.question_ar ?? '',
        answer_en: solution?.answer_en ?? '',
        answer_ar: solution?.answer_ar ?? '',
      },
      confirmed: false,
    })
  }

  function updateField(field: keyof SolutionText, value: string): void {
    setDraft((current) => current && { ...current, text: { ...current.text, [field]: value }, confirmed: false })
  }

  return (
    <InboxSection
      title={t('feedback.publication.title')}
      action={<Badge tone={solution?.published ? 'active' : 'neutral'}>{t(`feedback.publication.status.${state}`)}</Badge>}
    >
      <p ref={visibility} tabIndex={-1} role="status" className="text-sm text-muted-foreground">
        {t(`feedback.publication.visibility.${state}`)}
        {!resolved && <> {t('feedback.publication.resolveFirst')}</>}
      </p>
      {resolved && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button ref={editorButton} type="button" variant="secondary" aria-haspopup="dialog" disabled={mutation.isPending} onClick={openEditor}>
            {editLabel}
          </Button>
          {solution?.published && (
            <Button type="button" variant="ghost" disabled={mutation.isPending} onClick={() => setUnpublishVersion(version)}>
              {t(mutation.isPending && mutation.variables?.action === 'unpublish' ? 'feedback.publication.unpublishing' : 'feedback.publication.unpublish')}
            </Button>
          )}
        </div>
      )}

      <DialogRoot open={draft !== null} onOpenChange={(open) => { if (!open && !mutation.isPending) setDraft(null) }}>
        <DialogContent
          className="max-w-2xl"
          hideClose={mutation.isPending}
          returnFocusRef={editorButton}
          onPointerDownOutside={(event) => event.preventDefault()}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            editorIntro.current?.focus({ preventScroll: true })
          }}
        >
          <DialogHeader className="pe-14">
            <DialogTitle>{editLabel}</DialogTitle>
            <DialogDescription asChild><p ref={editorIntro} tabIndex={-1}>{t('feedback.publication.editorHint')}</p></DialogDescription>
          </DialogHeader>
          {draft && (
            <form
              className="flex min-h-0 flex-col"
              onSubmit={(event) => {
                event.preventDefault()
                if (!canPublish) return
                mutation.mutate({
                  action: 'publish',
                  body: {
                    version: draft.version,
                    question_en: draft.text.question_en.trim(),
                    question_ar: draft.text.question_ar.trim(),
                    answer_en: draft.text.answer_en.trim(),
                    answer_ar: draft.text.answer_ar.trim(),
                    confirmed: true,
                  },
                })
              }}
            >
              <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4">
                <p className="text-xs text-muted-foreground">
                  {t('feedback.publication.limits', { question: QUESTION_MAX, answer: ANSWER_MAX })}
                </p>
                <div className="grid gap-4 sm:grid-cols-2">
                  {LANGUAGES.map((language) => {
                    const dir = language === 'ar' ? 'rtl' : 'ltr'
                    const question = `question_${language}` as const
                    const answer = `answer_${language}` as const
                    return (
                      <div key={language} className="grid min-w-0 gap-3">
                        <label className="flex flex-col gap-1 text-sm font-medium text-foreground">
                          {t(`feedback.publication.fields.${question}`)}
                          <Input
                            lang={language}
                            dir={dir}
                            className="text-start pointer-coarse:text-base"
                            value={draft.text[question]}
                            maxLength={QUESTION_MAX}
                            autoComplete="off"
                            required
                            readOnly={stale}
                            disabled={mutation.isPending}
                            onChange={(event) => updateField(question, event.target.value)}
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-sm font-medium text-foreground">
                          {t(`feedback.publication.fields.${answer}`)}
                          <Textarea
                            lang={language}
                            dir={dir}
                            className="text-start pointer-coarse:text-base"
                            value={draft.text[answer]}
                            maxLength={ANSWER_MAX}
                            rows={4}
                            required
                            readOnly={stale}
                            disabled={mutation.isPending}
                            onChange={(event) => updateField(answer, event.target.value)}
                          />
                        </label>
                      </div>
                    )
                  })}
                </div>
                {stale ? (
                  <p role="alert" className="text-sm text-destructive-text">{t('feedback.publication.stale')}</p>
                ) : (
                  <div className="rounded-lg bg-surface-tinted p-3 text-sm">
                    <p id={audienceId} className="font-medium text-foreground">{t('feedback.publication.audience')}</p>
                    <label className="mt-1 flex min-h-[44px] items-start gap-2 py-1.5 text-foreground">
                      <input
                        type="checkbox"
                        aria-describedby={audienceId}
                        className="mt-0.5 size-4 shrink-0 accent-primary"
                        checked={draft.confirmed}
                        required
                        disabled={mutation.isPending}
                        onChange={(event) => setDraft({ ...draft, confirmed: event.target.checked })}
                      />
                      {t('feedback.publication.confirm')}
                    </label>
                  </div>
                )}
                {mutation.isError && !stale && (
                  <p role="alert" className="text-sm text-destructive-text">{inboxErrorMessage(mutation.error)}</p>
                )}
              </div>
              <footer className="flex flex-none flex-wrap justify-end gap-2 border-t border-hairline px-4 py-3">
                <Button type="button" variant="ghost" disabled={mutation.isPending} onClick={() => setDraft(null)}>
                  {t('common.cancel')}
                </Button>
                <Button type="submit" disabled={!canPublish}>
                  {t(mutation.isPending ? 'feedback.publication.publishing' : solution?.published ? 'feedback.publication.save' : 'feedback.publication.publish')}
                </Button>
              </footer>
            </form>
          )}
        </DialogContent>
      </DialogRoot>

      <ConfirmDialog
        open={unpublishVersion !== null}
        onOpenChange={(open) => { if (!open) setUnpublishVersion(null) }}
        title={t('feedback.publication.unpublishTitle')}
        description={t('feedback.publication.unpublishHint')}
        confirmLabel={t('feedback.publication.unpublish')}
        returnFocusRef={visibility}
        onConfirm={() => {
          if (unpublishVersion !== null) mutation.mutate({ action: 'unpublish', version: unpublishVersion })
        }}
      />
    </InboxSection>
  )
}
