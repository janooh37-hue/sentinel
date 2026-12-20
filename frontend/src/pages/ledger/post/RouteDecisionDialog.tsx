import { useId, useState, type RefObject } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@/components/ui/dialog'
import { NATIVE_SELECT } from '@/components/ui/native-select'
import { Textarea } from '@/components/ui/textarea'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/lib/authContext'
import { postApi, type PostDetail, type PostPermit, type PostPerson } from './postApi'
import { PostComposeAccessDialog } from './PostComposeDialogs'
import { postComposeName } from './PostComposeDraft'
import { POST_REVIEW_REASON_LIMIT, postFlowApi, postFlowError, type PostFlowAction } from './postFlowApi'

export type RouteDecision = PostFlowAction['action'] | 'recall'

interface Props {
  id: number
  revision: number
  currentRevision: number
  action: RouteDecision
  post?: PostDetail
  people?: PostPerson[]
  returnFocusRef?: RefObject<HTMLButtonElement | null>
  onClose: () => void
  onChange: () => void
}

const REQUIRED_REASON: Partial<Record<RouteDecision, true>> = { return: true, reject: true, reassign: true, note: true, emergency_recall: true }
const DESTRUCTIVE: Partial<Record<RouteDecision, true>> = { reject: true, recall: true, emergency_recall: true }

export function RouteDecisionDialog({
  id, revision, currentRevision, action, post, people, returnFocusRef, onClose, onChange,
}: Props): React.JSX.Element {
  const { t, i18n } = useTranslation('translation', { keyPrefix: 'ledger.routingCompose.review' })
  const { user } = useAuth()
  const [reason, setReason] = useState('')
  const noteTargets = post?.routing?.note_targets ?? []
  const [selected, setSelected] = useState(() => action === 'note' && noteTargets[0] ? String(noteTargets[0].id) : '')
  const [reminderIds, setReminderIds] = useState<number[]>([])
  const [allReviewers, setAllReviewers] = useState(false)
  const fieldId = useId()
  const stale = revision !== currentRevision
  const update = useMutation({
    mutationFn: async (permits: PostPermit[]) => {
      if (action === 'recall') await postApi.recall(id, [])
      else await postFlowApi.act(id, {
        revision,
        action,
        reason: reason.trim(),
        reviewer_id: (action === 'note' && !allReviewers) || action === 'reassign' ? Number(selected) : null,
        all_reviewers: action === 'note' && allReviewers,
        user_ids: action === 'remind' ? reminderIds : [],
        permits,
      })
    },
    onSuccess: () => {
      onClose()
      onChange()
    },
  })
  const check = useQuery({
    queryKey: ['book-post', 'approval-check', user?.id, id, revision],
    queryFn: () => postFlowApi.check(id),
    enabled: action === 'approve' && !stale,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  const warnings = check.data ?? []
  const conflict = update.error instanceof ApiError && update.error.status === 409
  const error = stale || conflict
    ? t('stale')
    : update.isError ? postFlowError(update.error) : undefined
  const postRecipients = post?.target_recipients ?? []
  const reminderTargets = post?.routing?.reminder_targets ?? []
  const choices = action === 'reassign' ? (people ?? []) : noteTargets
  const needsSelection = (action === 'reassign' || (action === 'note' && !allReviewers)) && !selected
  const approvalBlocked = action === 'approve' && post?.permissions.approval_blocked
  const reasonRequired = REQUIRED_REASON[action] === true
  const reasonShown = reasonRequired || action === 'remind'
  const blocked = stale || conflict || approvalBlocked || update.isPending || needsSelection || (
    action === 'approve' && (check.isPending || check.isError)
  ) || (reasonRequired && !reason.trim()) || (action === 'remind' && !reminderIds.length)

  if (!stale && !approvalBlocked && action === 'approve' && warnings.length > 0 && returnFocusRef) {
    return (
      <PostComposeAccessDialog
        warnings={warnings}
        books={post?.links ?? []}
        recipients={people ?? postRecipients}
        busy={update.isPending}
        returnFocusRef={returnFocusRef}
        submitLabel={t('approve')}
        error={error}
        onCancel={onClose}
        onSend={(permits) => { if (!blocked) update.mutate(permits) }}
      />
    )
  }

  return (
    <DialogRoot open onOpenChange={(open) => { if (!open && !update.isPending) onClose() }}>
      <DialogContent hideClose returnFocusRef={returnFocusRef} className="max-w-xl" aria-busy={update.isPending}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault()
            event.stopPropagation()
            if (!blocked) update.mutate([])
          }}
        >
          <header className="shrink-0 border-b border-hairline p-4 sm:p-5">
            <DialogTitle>{t(action)}</DialogTitle>
            <DialogDescription className="mt-1.5">{t(`help.${action}`)}</DialogDescription>
          </header>
          <div className="min-h-0 flex-1 space-y-3 overflow-auto overscroll-contain p-4 sm:p-5">
            {approvalBlocked && <p role="alert" className="text-sm text-warning">{t('blocked')}</p>}
            {action === 'approve' && check.isPending && !stale && (
              <p role="status" className="text-sm text-muted-foreground">{t('checking')}</p>
            )}
            {action === 'approve' && check.isError && (
              <div className="flex flex-wrap items-center gap-x-2">
                <p role="alert" className="text-sm text-destructive-text">{postFlowError(check.error)}</p>
                <Button type="button" variant="ghost" onClick={() => { void check.refetch() }}>{t('retry')}</Button>
              </div>
            )}
            {action === 'note' && (
              <label className="flex min-h-11 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={allReviewers}
                  disabled={update.isPending}
                  onChange={(event) => setAllReviewers(event.currentTarget.checked)}
                />
                {t('allReviewers')}
              </label>
            )}
            {(action === 'reassign' || (action === 'note' && !allReviewers)) && (
              <div>
                <label htmlFor={`${fieldId}-person`} className="mb-1.5 block text-sm font-medium">{t('manager')}</label>
                <select
                  id={`${fieldId}-person`}
                  required
                  className={`${NATIVE_SELECT} min-h-11 w-full`}
                  value={selected}
                  disabled={update.isPending}
                  onChange={(event) => setSelected(event.currentTarget.value)}
                >
                  <option value="" disabled>{t('chooseManager')}</option>
                  {choices.map((person) => (
                    <option key={person.id} value={person.id}>{postComposeName(person, i18n.language)}</option>
                  ))}
                </select>
              </div>
            )}
            {action === 'remind' && (
              <fieldset>
                <legend className="text-sm font-medium">{t('reminderAudience')}</legend>
                <div className="max-h-40 overflow-auto">
                  {reminderTargets.map((person) => (
                    <label key={person.id} className="flex min-h-11 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-primary"
                        checked={reminderIds.includes(person.id)}
                        disabled={update.isPending}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked
                          setReminderIds((previous) => checked ? [...previous, person.id] : previous.filter((id) => id !== person.id))
                        }}
                      />
                      <bdi className="wrap-anywhere">{postComposeName(person, i18n.language)}</bdi>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {reasonShown && (
              <div>
                <label htmlFor={fieldId} className="mb-1.5 block text-sm font-medium">
                  {t(action === 'note' ? 'noteBody' : action === 'remind' ? 'reminderBody' : 'reason')}
                </label>
                <Textarea
                  id={fieldId}
                  rows={3}
                  dir="auto"
                  maxLength={POST_REVIEW_REASON_LIMIT}
                  required={reasonRequired}
                  value={reason}
                  disabled={update.isPending}
                  onChange={(event) => setReason(event.currentTarget.value)}
                />
              </div>
            )}
            {error && <p role="alert" className="text-sm text-destructive-text wrap-anywhere">{error}</p>}
          </div>
          <footer className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-hairline px-4 py-3 sm:px-5">
            <Button type="button" variant="ghost" className="min-h-11" onClick={onClose} disabled={update.isPending}>{t('cancel')}</Button>
            <Button type="submit" className="min-h-11 whitespace-normal" disabled={blocked} variant={DESTRUCTIVE[action] ? 'destructive' : 'default'}>
              {update.isPending ? t('saving') : t(action)}
            </Button>
          </footer>
        </form>
      </DialogContent>
    </DialogRoot>
  )
}
