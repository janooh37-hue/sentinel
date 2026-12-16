import { useContext, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { AppLockContext } from '@/lib/appLockContext'
import { BODY_MAX, SUMMARY_MAX, feedbackApi, type FeedbackSavedReply } from '@/lib/feedback'
import { toast } from '@/lib/toast'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'

import { SAVED_REPLIES_KEY, inboxErrorMessage, isInboxAccessError } from './inboxModel'

type ReplyLanguage = 'en' | 'ar'
const SELECT = `${NATIVE_SELECT} w-full pointer-coarse:min-h-[44px]`
const EMPTY_REPLY = { title: '', body_en: '', body_ar: '' }

export function FeedbackSavedReplies({ defaultLanguage, draftBody, disabled, onInsert }: {
  defaultLanguage: ReplyLanguage
  draftBody: string
  disabled: boolean
  onInsert: (body: string) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const locked = useContext(AppLockContext)
  const client = useQueryClient()
  const replyPicker = useRef<HTMLSelectElement>(null)
  const [open, setOpen] = useState(false)
  const [language, setLanguage] = useState(defaultLanguage)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState(EMPTY_REPLY)
  const [deleting, setDeleting] = useState<FeedbackSavedReply | null>(null)
  const query = useQuery({
    queryKey: SAVED_REPLIES_KEY,
    queryFn: feedbackApi.savedReplies,
    enabled: open && !locked,
  })
  const items = isInboxAccessError(query.error) ? undefined : query.data
  const selected = items?.find((reply) => reply.id === selectedId)
  const response = selected?.[language === 'ar' ? 'body_ar' : 'body_en']
  const inserted = response && (draftBody.trim() ? `${draftBody.trimEnd()}\n\n${response}` : response)
  const tooLong = inserted !== undefined && inserted.length > BODY_MAX
  const canSave = Boolean(draft.title.trim() && draft.body_en.trim() && draft.body_ar.trim())

  const add = useMutation({
    mutationFn: feedbackApi.addSavedReply,
    onSuccess: async (reply) => {
      setSelectedId(reply.id)
      setDraft(EMPTY_REPLY)
      setAdding(false)
      toast.success(t('feedback.queue.savedReplies.created'))
      await client.invalidateQueries({ queryKey: SAVED_REPLIES_KEY })
    },
    onError: (error) => toast.error(inboxErrorMessage(error)),
  })
  const remove = useMutation({
    mutationFn: feedbackApi.deleteSavedReply,
    onSuccess: async (_, id) => {
      setSelectedId((current) => current === id ? null : current)
      toast.success(t('feedback.queue.savedReplies.deleted'))
      await client.invalidateQueries({ queryKey: SAVED_REPLIES_KEY })
    },
    onError: (error) => {
      toast.error(inboxErrorMessage(error))
      void client.invalidateQueries({ queryKey: SAVED_REPLIES_KEY })
    },
  })

  return (
    <details
      className="rounded-lg border border-hairline px-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer rounded-md py-2.5 text-sm font-medium text-foreground pointer-coarse:min-h-[44px]">
        {t('feedback.queue.savedReplies.title')}
      </summary>
      {open && (
        <div className="flex flex-col gap-3 pb-3">
          {query.isPending ? (
            <p role="status" className="text-sm text-muted-foreground">{t('feedback.queue.savedReplies.loading')}</p>
          ) : query.isError && !items ? (
            <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
              {t('feedback.queue.savedReplies.loadError')}
              <Button type="button" variant="link" size="sm" onClick={() => void query.refetch()}>{t('feedback.queue.retry')}</Button>
            </div>
          ) : items?.length ? (
            <>
              <div className="flex flex-wrap gap-2">
                <label className="flex min-w-36 flex-1 flex-col gap-1 text-xs font-medium text-muted-foreground">
                  {t('feedback.queue.savedReplies.choose')}
                  <select ref={replyPicker} className={SELECT} value={selected?.id ?? ''} onChange={(event) => setSelectedId(Number(event.target.value) || null)}>
                    <option value="">{t('feedback.queue.savedReplies.placeholder')}</option>
                    {items.map((reply) => <option key={reply.id} value={reply.id} dir="auto">{reply.title}</option>)}
                  </select>
                </label>
                <label className="flex min-w-28 flex-col gap-1 text-xs font-medium text-muted-foreground">
                  {t('feedback.queue.savedReplies.language')}
                  <select className={SELECT} value={language} onChange={(event) => setLanguage(event.target.value === 'ar' ? 'ar' : 'en')}>
                    <option value="en">{t('feedback.inbox.context.languages.en')}</option>
                    <option value="ar">{t('feedback.inbox.context.languages.ar')}</option>
                  </select>
                </label>
              </div>
              {selected && (
                <>
                  <p lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'} className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-lg bg-surface-tinted p-2.5 text-sm [overflow-wrap:anywhere]">
                    {response}
                  </p>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button type="button" variant="ghost" size="sm" disabled={remove.isPending} onClick={() => setDeleting(selected)}>
                      {t('feedback.queue.savedReplies.remove')}
                    </Button>
                    <Button type="button" variant="secondary" size="sm" disabled={disabled || tooLong || !inserted} onClick={() => { if (inserted) onInsert(inserted) }}>
                      {t('feedback.queue.savedReplies.insert')}
                    </Button>
                  </div>
                  {tooLong && <p role="status" className="text-xs text-warning">{t('feedback.queue.savedReplies.tooLong')}</p>}
                </>
              )}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t('feedback.queue.savedReplies.empty')}</p>
          )}
          {adding ? (
            <form
              className="flex flex-col gap-2 border-t border-hairline pt-3"
              onSubmit={(event) => {
                event.preventDefault()
                if (canSave && !add.isPending) {
                  add.mutate({ title: draft.title.trim(), body_en: draft.body_en.trim(), body_ar: draft.body_ar.trim() })
                }
              }}
            >
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
                {t('feedback.queue.savedReplies.name')}
                <Input dir="auto" value={draft.title} maxLength={SUMMARY_MAX} required disabled={add.isPending} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
                {t('feedback.queue.savedReplies.bodyEn')}
                <Textarea lang="en" dir="ltr" value={draft.body_en} maxLength={BODY_MAX} rows={3} required disabled={add.isPending} onChange={(event) => setDraft({ ...draft, body_en: event.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
                {t('feedback.queue.savedReplies.bodyAr')}
                <Textarea lang="ar" dir="rtl" value={draft.body_ar} maxLength={BODY_MAX} rows={3} required disabled={add.isPending} onChange={(event) => setDraft({ ...draft, body_ar: event.target.value })} />
              </label>
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="ghost" size="sm" disabled={add.isPending} onClick={() => setAdding(false)}>{t('common.cancel')}</Button>
                <Button type="submit" size="sm" disabled={!canSave || add.isPending}>{t('feedback.queue.savedReplies.save')}</Button>
              </div>
            </form>
          ) : (
            <Button type="button" variant="link" size="sm" className="self-start px-0" onClick={() => setAdding(true)}>{t('feedback.queue.savedReplies.add')}</Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(nextOpen) => { if (!nextOpen) setDeleting(null) }}
        title={t('feedback.queue.savedReplies.deleteTitle')}
        description={deleting && <bdi>{deleting.title}</bdi>}
        confirmLabel={t('feedback.queue.savedReplies.confirmDelete')}
        onConfirm={() => { if (deleting) remove.mutate(deleting.id) }}
        returnFocusRef={replyPicker}
        destructive
      />
    </details>
  )
}
