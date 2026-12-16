import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Lock, Reply } from 'lucide-react'

import { BODY_MAX, feedbackApi, newFeedbackId, type FeedbackInboxDetail, type FeedbackOwnerMessageCreate } from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

import { FeedbackSavedReplies } from './FeedbackSavedReplies'
import { PATH_MAX, isInAppPath } from './inboxModel'
import { useInboxMutation } from './useInboxMutation'

type Mode = FeedbackOwnerMessageCreate['kind']
interface Draft {
  body: string
  link: string
  requestId?: string
}
export type InboxDrafts = Readonly<Record<Mode, Draft>>
export type UpdateInboxDraft = (mode: Mode, update: (draft: Draft) => Draft) => void
const EMPTY_DRAFT: Draft = { body: '', link: '' }
export const EMPTY_DRAFTS: InboxDrafts = { reply: EMPTY_DRAFT, owner_note: EMPTY_DRAFT }

export function FeedbackInboxComposer({ detail, drafts, updateDraft }: {
  detail: FeedbackInboxDetail
  drafts: InboxDrafts
  updateDraft: UpdateInboxDraft
}): React.JSX.Element {
  const { t } = useTranslation()
  const [mode, setMode] = useState<Mode>('reply')
  const { id } = detail
  const draft = drafts[mode]
  const body = draft.body.trim()
  const note = mode === 'owner_note'
  const linkPath = draft.link.trim()
  const linkInvalid = !note && linkPath !== '' && !isInAppPath(linkPath)
  const mutation = useInboxMutation(
    id,
    (payload: FeedbackOwnerMessageCreate) => feedbackApi.postInboxMessage(id, payload),
    (payload) => {
      // The owner can leave this record while the write is pending. Never clear a newer draft.
      updateDraft(payload.kind, (current) => current.requestId === payload.request_id ? EMPTY_DRAFT : current)
      toast.success(payload.kind === 'reply' ? t('feedback.inbox.composer.sent') : t('feedback.inbox.composer.saved'))
    },
  )
  const modes = [
    ['reply', t('feedback.inbox.composer.reply'), Reply],
    ['owner_note', t('feedback.inbox.composer.ownerNote'), Lock],
  ] as const

  return (
    <div className="flex flex-col gap-3 border-t border-hairline pt-4">
      <div role="group" aria-label={t('feedback.inbox.composer.mode')} className="inline-flex flex-wrap self-start rounded-full bg-surface-tinted p-1">
        {modes.map(([value, label, Icon]) => (
          <button
            key={value}
            type="button"
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[0.82em] font-medium transition-colors pointer-coarse:min-h-[44px]',
              mode === value ? 'bg-surface text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon className={cn('h-3.5 w-3.5 shrink-0', value === 'reply' && 'rtl:-scale-x-100')} strokeWidth={1.8} aria-hidden />
            {label}
          </button>
        ))}
      </div>
      <p className={cn('text-xs', note ? 'font-medium text-warning' : 'text-muted-foreground')}>
        {note ? t('feedback.inbox.composer.noteHint') : t('feedback.inbox.composer.replyHint')}
      </p>
      <div hidden={note}>
        <FeedbackSavedReplies
          defaultLanguage={detail.context.ui_language}
          draftBody={drafts.reply.body}
          onInsert={(body) => updateDraft('reply', (current) => ({ ...current, body, requestId: undefined }))}
          disabled={mutation.isPending}
        />
      </div>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          if (!body || linkInvalid || mutation.isPending) return
          const requestId = draft.requestId ?? newFeedbackId()
          updateDraft(mode, (current) => ({ ...current, requestId }))
          mutation.mutate({
            kind: mode,
            body,
            request_id: requestId,
            version: detail.version,
            ...(!note && { link_path: linkPath || null }),
          })
        }}
      >
        <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
          {t('feedback.inbox.composer.body')}
          <Textarea
            dir="auto"
            value={draft.body}
            maxLength={BODY_MAX}
            rows={4}
            disabled={mutation.isPending}
            onChange={(event) => {
              const body = event.target.value
              updateDraft(mode, (current) => ({ ...current, body, requestId: undefined }))
            }}
            className={cn(note && 'border-dashed border-warning/60 bg-warning-soft/40')}
          />
        </label>
        {!note && (
          <div className="flex flex-col gap-1 text-xs">
            <label className="flex flex-col gap-1 font-medium text-muted-foreground">
              {t('feedback.inbox.composer.link')}
              <Input
                dir="ltr"
                value={draft.link}
                maxLength={PATH_MAX}
                placeholder="/leaves"
                disabled={mutation.isPending}
                aria-invalid={linkInvalid}
                aria-describedby={`feedback-link-hint-${id}`}
                onChange={(event) => {
                  const link = event.target.value
                  updateDraft('reply', (current) => ({ ...current, link, requestId: undefined }))
                }}
                className="font-mono"
              />
            </label>
            <span id={`feedback-link-hint-${id}`} className={linkInvalid ? 'text-destructive' : 'text-muted-foreground'}>
              {linkInvalid ? t('feedback.inbox.composer.linkInvalid') : (
                <>
                  {t('feedback.inbox.composer.linkHint')}{' '}
                  <bdi dir="ltr" className="font-mono">/leaves</bdi>
                </>
              )}
            </span>
          </div>
        )}
        <Button type="submit" className="self-end" disabled={!body || linkInvalid || mutation.isPending}>
          {note ? t('feedback.inbox.composer.saveNote') : t('feedback.inbox.composer.sendReply')}
        </Button>
      </form>
    </div>
  )
}
